import { describe, expect, it } from 'vitest';
import { formatTraceparent } from '@agentix-e/nl2charts-spec';
import type { Dimensions, ObservabilityEvent, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { createRunner } from '../src/runner.js';
import type { Engine, EngineResult } from '../src/engine.js';

function engineOf(stream = false): Engine {
  const base: Engine = {
    id: 'fake',
    dialect: 'fake-sql',
    streaming: stream,
    async run(): Promise<EngineResult> {
      return { columns: ['a'], rows: [{ a: 1 }, { a: 2 }] };
    },
    async close() {},
    ...(stream
      ? {
          async *stream(): AsyncIterable<EngineResult> {
            yield { columns: ['a'], rows: [{ a: 1 }] };
          },
        }
      : {}),
  };
  return base;
}

interface NodeRecord {
  readonly node: string;
  readonly phase: 'start' | 'end';
  readonly traceId: string;
  readonly spanId: string;
  readonly payload: Record<string, unknown>;
  readonly dimensions: Dimensions;
  readonly status?: string;
}

function recorder(): { callbacks: PipelineCallbacks; nodes: NodeRecord[]; traces: Record<string, unknown>[] } {
  const nodes: NodeRecord[] = [];
  const traces: Record<string, unknown>[] = [];
  const hooks: Record<string, readonly ((ctx: never, phase: 'start' | 'end') => void)[]> = {};
  for (const node of ['request', 'guard', 'execute', 'render']) {
    const hook = (ctx: never, phase: 'start' | 'end') => {
      const typed = ctx as { node: string; traceId: string; spanId: string; payload: Record<string, unknown>; status?: string; dimensions: Dimensions };
      nodes.push({
        node: typed.node,
        phase,
        traceId: typed.traceId,
        spanId: typed.spanId,
        payload: typed.payload,
        dimensions: typed.dimensions,
        ...(typed.status === undefined ? {} : { status: typed.status }),
      });
    };
    hooks[node] = [hook];
  }
  const callbacks: PipelineCallbacks = {
    trace: {
      start: (ctx) => traces.push({ phase: 'start', traceId: ctx.traceId, surface: ctx.surface, dimensions: ctx.dimensions }),
      end: (ctx) => traces.push({ phase: 'end', traceId: ctx.traceId, status: ctx.status }),
    },
    observe: {
      node: hooks as PipelineCallbacks['observe'] extends { node?: infer N } ? N : never,
      result: (ctx) => traces.push({ phase: 'result', traceId: ctx.traceId, sql: ctx.sql, rowCount: ctx.rowCount }),
      error: (ctx) => traces.push({ phase: 'error', traceId: ctx.traceId, status: ctx.status, errorCode: ctx.errorCode }),
    },
  };
  return { callbacks, nodes, traces };
}

describe('runner callbacks and trace context', () => {
  it('runs request/guard/execute nodes with paired start and end and a W3C trace', async () => {
    const { callbacks, nodes, traces } = recorder();
    const runner = createRunner({ engine: engineOf() });
    const configured = createRunner({ engine: engineOf(), callbacks });
    await configured.sql('select a from t');
    const request = nodes.filter((entry) => entry.node === 'request');
    expect(request.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(request[0]?.payload).toMatchObject({ surface: 'sql' });
    expect(request[1]?.payload).toMatchObject({ status: 'ok' });
    expect(request[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    const guard = nodes.filter((entry) => entry.node === 'guard');
    expect(guard.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(guard[1]?.payload).toMatchObject({ ok: true });
    const execute = nodes.filter((entry) => entry.node === 'execute');
    expect(execute.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(execute[1]?.payload).toMatchObject({ ok: true, rowCount: 2, truncated: false });
    expect(traces.map((entry) => entry.phase)).toEqual(['start', 'end', 'result']);
    expect(traces[2]).toMatchObject({ sql: 'select a from t LIMIT 10001', rowCount: 2 });
    // An unconfigured runner emits nothing.
    expect((await runner.sql('select a from t')).rowCount).toBe(2);
  });

  it('emits trace, validation and stage events when only observability is configured', async () => {
    const events: ObservabilityEvent[] = [];
    const runner = createRunner({
      engine: engineOf(),
      observability: { onEvent: (event) => events.push(event) },
    });
    await runner.sql('select a from t');
    const kinds = events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === 'trace')).toHaveLength(2);
    expect(kinds.filter((kind) => kind === 'validation')).toHaveLength(1);
    const validation = events.find((event) => event.kind === 'validation');
    expect(validation).toMatchObject({ validator: 'sql.guard', target: 'sql', ok: true });
    const traceId = events[0]?.traceId;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(events.every((event) => event.traceId === traceId)).toBe(true);
  });

  it('inherits an inbound traceparent and rejects invalid ones', async () => {
    const { callbacks, traces } = recorder();
    const runner = createRunner({ engine: engineOf(), callbacks });
    const traceparent = formatTraceparent('a'.repeat(32), 'b'.repeat(16));
    await runner.sql('select a from t', { traceparent });
    expect(traces[0]).toMatchObject({ traceId: 'a'.repeat(32), phase: 'start' });
    // Invalid header is ignored and a fresh trace id is allocated.
    const fresh: string[] = [];
    const second = createRunner({
      engine: engineOf(),
      callbacks: { trace: { start: (ctx) => fresh.push(ctx.traceId) } },
    });
    await second.sql('select a from t', { traceparent: 'not-a-traceparent' });
    expect(fresh[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(fresh[0]).not.toBe('a'.repeat(32));
  });

  it('merges pipeline and request dimensions and sanitises them for node hooks', async () => {
    const { callbacks, nodes } = recorder();
    const runner = createRunner({
      engine: engineOf(),
      callbacks,
      dimensions: { 'app.tenant': 'acme' } as Dimensions,
    });
    await runner.sql('select a from t', { dimensions: { 'app.route': '/sql' } as Dimensions });
    expect(nodes[0]?.dimensions).toEqual({ 'app.route': '/sql', 'app.tenant': 'acme' });
  });

  it('reports a guard refusal through error/result callbacks and node status', async () => {
    const { callbacks, nodes, traces } = recorder();
    const runner = createRunner({ engine: engineOf(), callbacks });
    await expect(runner.sql('drop table t')).rejects.toThrow();
    const guardEnd = nodes.find((entry) => entry.node === 'guard' && entry.phase === 'end');
    expect(guardEnd).toMatchObject({ status: 'error', payload: { ok: false, reason: 'unclassified-statement' } });
    expect(traces.find((entry) => entry.phase === 'end')).toMatchObject({ status: 'refused' });
    expect(traces.find((entry) => entry.phase === 'error')).toMatchObject({
      status: 'refused',
      errorCode: 'NL2C_E_GUARD_REJECTED',
    });
  });

  it('covers the streaming surface with nodes and trace finish', async () => {
    const { callbacks, nodes, traces } = recorder();
    const runner = createRunner({ engine: engineOf(true), callbacks });
    const batches: unknown[] = [];
    for await (const batch of runner.stream('select a from t')) batches.push(batch);
    expect(batches).toHaveLength(1);
    expect(nodes.filter((entry) => entry.node === 'execute').map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(traces[0]).toMatchObject({ phase: 'start', surface: 'stream' });
    expect(traces.find((entry) => entry.phase === 'end')).toMatchObject({ status: 'ok' });
  });
});
