import { describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine } from '@agentix-e/nl2charts-core';
import type { NodeHookContext, ObservabilityEvent, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { createMcpServer } from '../src/index.js';

function fakeEngine(): Engine {
  return {
    id: 'fake',
    dialect: 'sqlite',
    streaming: false,
    async run() {
      return { columns: ['word'], rows: [{ word: 'hello' }] };
    },
    async close() {},
  };
}

function recorder(): {
  callbacks: PipelineCallbacks;
  nodes: Record<string, unknown>[];
  traces: Record<string, unknown>[];
  validations: ObservabilityEvent[];
} {
  const nodes: Record<string, unknown>[] = [];
  const traces: Record<string, unknown>[] = [];
  const validations: ObservabilityEvent[] = [];
  const hook = (ctx: NodeHookContext, phase: 'start' | 'end') => {
    const typed = ctx as unknown as { node: string; payload: Record<string, unknown>; status?: string; traceId: string };
    nodes.push({
      node: typed.node,
      phase,
      traceId: typed.traceId,
      payload: typed.payload,
      ...(typed.status === undefined ? {} : { status: typed.status }),
    });
  };
  return {
    nodes,
    traces,
    validations,
    callbacks: {
      trace: {
        start: (ctx) => traces.push({ phase: 'start', traceId: ctx.traceId, surface: ctx.surface }),
        end: (ctx) => traces.push({ phase: 'end', status: ctx.status }),
      },
      observe: {
        node: { 'tool.call': [hook], validate: [hook] },
        validation: (event) => validations.push(event),
      },
    },
  };
}

describe('mcp tool observability', () => {
  it('wraps a tool call in tool.call and validate nodes with trace events', async () => {
    const { callbacks, nodes, traces, validations } = recorder();
    const events: ObservabilityEvent[] = [];
    const server = createMcpServer({
      runner: createRunner({ engine: fakeEngine() }),
      callbacks,
      dimensions: { 'mcp.transport': 'stdio' },
      observability: { onEvent: (event) => events.push(event) },
    });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'run_sql', arguments: { sql: 'select word from t' } },
    });
    if (response === null) throw new Error('unexpected null response');
    expect(response.result).toBeDefined();
    expect(traces[0]).toMatchObject({ phase: 'start', surface: 'mcp_tool' });
    expect(traces[1]).toMatchObject({ phase: 'end', status: 'ok' });
    const call = nodes.filter((entry) => entry.node === 'tool.call');
    expect(call.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(call[0]?.payload).toMatchObject({ tool: 'run_sql' });
    expect(call[1]?.payload).toMatchObject({ ok: true });
    expect(validations).toHaveLength(1);
    expect(validations[0]).toMatchObject({ validator: 'tool.input', target: 'tool_input', ok: true });
    expect(events.some((event) => event.kind === 'trace')).toBe(true);
  });

  it('marks the tool.call node as failed and reports a refused tool error without throwing', async () => {
    const { callbacks, nodes, traces } = recorder();
    const server = createMcpServer({
      runner: createRunner({ engine: fakeEngine() }),
      callbacks,
    });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'no_such_tool', arguments: {} },
    });
    if (response === null) throw new Error('unexpected null response');
    expect(response.error).toBeDefined();
    expect(nodes.find((entry) => entry.node === 'tool.call' && entry.phase === 'end')).toMatchObject({
      status: 'error',
      payload: { ok: false },
    });
    expect(traces.find((entry) => entry.phase === 'end')).toMatchObject({ status: 'error' });
  });

  it('leaves the response unchanged when no callbacks or observability are configured', async () => {
    const server = createMcpServer({ runner: createRunner({ engine: fakeEngine() }) });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'run_sql', arguments: { sql: 'select word from t' } },
    });
    if (response === null) throw new Error('unexpected null response');
    expect(response.error).toBeUndefined();
    expect(JSON.stringify(response.result)).toContain('hello');
  });
});
