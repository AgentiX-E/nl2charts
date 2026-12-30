import { describe, expect, it } from 'vitest';
import { createMetricsCollector, isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { FailureEvent, ObservabilityEvent, ObservabilityOptions, SpanEvent } from '@agentix-e/nl2charts-spec';
import { createRunner } from '../src/runner.js';
import type { Engine, EngineResult, RunOptions } from '../src/engine.js';

interface RecordingEngine {
  readonly engine: Engine;
  readonly calls: string[];
}

function fakeEngine(
  run: (sql: string, options?: RunOptions) => Promise<EngineResult>,
  extra: { readonly stream?: (sql: string, options?: RunOptions) => AsyncIterable<EngineResult> } = {},
): RecordingEngine {
  const calls: string[] = [];
  const engine: Engine = {
    id: 'fake',
    dialect: 'fake-sql',
    streaming: extra.stream !== undefined,
    async run(sql, options) {
      calls.push(sql);
      if (options?.signal?.aborted === true) throw new Error('aborted before dispatch');
      return run(sql, options);
    },
    ...(extra.stream === undefined ? {} : { stream: extra.stream }),
    async close() {},
  };
  return { engine, calls };
}

function recording(): {
  readonly options: ObservabilityOptions;
  readonly events: ObservabilityEvent[];
  readonly failures: FailureEvent[];
} {
  const events: ObservabilityEvent[] = [];
  const failures: FailureEvent[] = [];
  return {
    events,
    failures,
    options: {
      onEvent: (event) => events.push(event),
      onFailure: (failure) => failures.push(failure),
    },
  };
}

function timeout(ms: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error('timed out waiting on the fake engine')), ms);
  });
}

describe('runner observability', () => {
  it('emits guard and execute stages for an accepted statement and aggregates metrics', async () => {
    const { engine } = fakeEngine(async (sql) => {
      expect(sql).toContain('LIMIT 3');
      return { columns: ['a'], rows: [{ a: 1 }, { a: 2 }, { a: 3 }] };
    });
    const collector = createMetricsCollector();
    const seen = recording();
    const runner = createRunner({
      engine,
      maxRows: 2,
      observability: {
        onEvent: (event) => {
          seen.options.onEvent?.(event);
          collector.onEvent(event);
        },
        onFailure: seen.options.onFailure,
      },
    });
    const result = await runner.sql('select a from t');
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(true);

    const stages = seen.events.filter((event) => event.kind === 'stage');
    expect(stages.map((event) => `${event.stage}:${event.phase}:${event.status ?? ''}`)).toEqual([
      'guard:start:',
      'guard:end:ok',
      'execute:start:',
      'execute:end:ok',
    ]);
    expect(seen.failures).toEqual([]);
    const snapshot = collector.snapshot();
    expect(snapshot.stages.guard).toMatchObject({ started: 1, ok: 1, failed: 0 });
    expect(snapshot.stages.execute).toMatchObject({ started: 1, ok: 1, failed: 0 });
    expect(snapshot.failures.total).toBe(0);
  });

  it('reports a rejected statement through the guard stage and the failure callback', async () => {
    const { engine, calls } = fakeEngine(async () => ({ columns: [], rows: [] }));
    const seen = recording();
    const runner = createRunner({ engine, observability: seen.options });
    await expect(runner.sql('drop table t')).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_GUARD_REJECTED',
    );
    expect(calls).toEqual([]);
    const seenStages = seen.events.filter((event) => event.kind === 'stage');
    expect(seenStages).toHaveLength(2);
    expect(seenStages[1]).toMatchObject({
      kind: 'stage',
      stage: 'guard',
      phase: 'end',
      status: 'error',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
      terminal: true,
      attrs: { 'nl2charts.guard.reason': 'unclassified-statement' },
    });
    expect(seen.failures).toHaveLength(1);
    expect(seen.failures[0]).toMatchObject({
      stage: 'guard',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
      terminal: true,
    });
  });

  it('reports an engine failure as an unknown terminal execute failure and keeps onSpan', async () => {
    const { engine } = fakeEngine(async () => {
      throw new Error('boom');
    });
    const seen = recording();
    const spans: SpanEvent[] = [];
    const runner = createRunner({
      engine,
      onSpan: (span) => spans.push(span),
      observability: {
        onEvent: (event) => {
          seen.options.onEvent?.(event);
          throw new Error('listener exploded');
        },
        onFailure: (failure) => {
          seen.options.onFailure?.(failure);
          throw new Error('failure listener exploded');
        },
      },
    });
    await expect(runner.sql('select 1')).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_ENGINE_FAILED',
    );
    expect(seen.failures).toHaveLength(1);
    expect(seen.failures[0]).toMatchObject({
      stage: 'execute',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      failureClass: 'unknown',
      terminal: true,
      attrs: { 'nl2charts.aborted': false },
    });
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: 'execute', status: 'error', errorCode: 'NL2C_E_ENGINE_FAILED' });
  });

  it('classifies a timeout as failureClass timeout with NL2C_E_TIMEOUT', async () => {
    const { engine } = fakeEngine(async () => timeout(1_000));
    const seen = recording();
    const runner = createRunner({ engine, timeoutMs: 5, observability: seen.options });
    await expect(runner.sql('select 1')).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_TIMEOUT',
    );
    expect(seen.failures).toHaveLength(1);
    expect(seen.failures[0]).toMatchObject({
      stage: 'execute',
      errorCode: 'NL2C_E_TIMEOUT',
      failureClass: 'timeout',
      terminal: true,
      attrs: { 'nl2charts.aborted': true },
    });
  });

  it('honours a pre-aborted caller signal as a timeout', async () => {
    const { engine, calls } = fakeEngine(async () => ({ columns: [], rows: [] }));
    const seen = recording();
    const controller = new AbortController();
    controller.abort(new Error('caller gave up'));
    const runner = createRunner({ engine, observability: seen.options });
    await expect(runner.sql('select 1', { signal: controller.signal })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_TIMEOUT',
    );
    expect(calls).toHaveLength(1);
    expect(seen.failures[0]).toMatchObject({ stage: 'execute', failureClass: 'timeout' });
  });

  it('listens to an external abort that fires after the call started', async () => {
    const { engine } = fakeEngine(async () => timeout(1_000));
    const seen = recording();
    const controller = new AbortController();
    const runner = createRunner({ engine, timeoutMs: 10_000, observability: seen.options });
    const pending = runner.sql('select 1', { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('external stop')), 5);
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_TIMEOUT',
    );
    expect(seen.failures[0]).toMatchObject({ failureClass: 'timeout' });
  });

  it('ignores throwing listeners even on the success path', async () => {
    const { engine } = fakeEngine(async () => ({ columns: ['a'], rows: [{ a: 1 }] }));
    const runner = createRunner({
      engine,
      observability: {
        onEvent: () => {
          throw new Error('listener exploded');
        },
        onFailure: () => {
          throw new Error('unreachable');
        },
      },
    });
    const result = await runner.sql('select 1');
    expect(result.rowCount).toBe(1);
  });

  it('emits guard failure on the streaming path too', async () => {
    const { engine } = fakeEngine(async () => ({ columns: [], rows: [] }), {
      stream: async function* () {
        yield { columns: ['a'], rows: [] };
      },
    });
    const seen = recording();
    const runner = createRunner({ engine, observability: seen.options });
    await expect((async () => {
      for await (const batch of runner.stream('delete from t')) void batch;
    })()).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_GUARD_REJECTED',
    );
    expect(seen.failures).toHaveLength(1);
    expect(seen.failures[0]).toMatchObject({ stage: 'guard', failureClass: 'guard', terminal: true });
  });

  it('streams batches under a single execute stage and caps rows', async () => {
    const { engine } = fakeEngine(async () => ({ columns: [], rows: [] }), {
      stream: async function* () {
        yield { columns: ['a'], rows: [{ a: 1 }, { a: 2 }] };
        yield { columns: ['a'], rows: [{ a: 3 }, { a: 4 }] };
      },
    });
    const seen = recording();
    const runner = createRunner({ engine, maxRows: 3, observability: seen.options });
    const batches: unknown[] = [];
    for await (const batch of runner.stream('select a from t')) batches.push(batch);
    expect(batches).toEqual([[{ a: 1 }, { a: 2 }], [{ a: 3 }]]);
    const stages = seen.events.filter((event) => event.kind === 'stage');
    expect(stages[stages.length - 1]).toMatchObject({
      stage: 'execute',
      status: 'ok',
      attrs: { 'nl2charts.rows': 3, 'nl2charts.truncated': true, 'nl2charts.streaming': true },
    });
  });

  it('falls back to execute when the engine cannot stream', async () => {
    const { engine } = fakeEngine(async () => ({ columns: ['a'], rows: [{ a: 1 }] }));
    const seen = recording();
    const runner = createRunner({ engine, observability: seen.options });
    const batches: unknown[] = [];
    for await (const batch of runner.stream('select a from t')) batches.push(batch);
    expect(batches).toEqual([[{ a: 1 }]]);
    expect(seen.events.filter((event) => event.kind === 'stage').map((event) => event.stage)).toEqual([
      'guard',
      'guard',
      'execute',
      'execute',
    ]);
  });

  it('reports a mid-stream failure with the rows already emitted and rethrows unchanged', async () => {
    const { engine } = fakeEngine(async () => ({ columns: [], rows: [] }), {
      stream: async function* () {
        yield { columns: ['a'], rows: [{ a: 1 }] };
        throw new Error('connection dropped');
      },
    });
    const seen = recording();
    const runner = createRunner({ engine, observability: seen.options });
    const batches: unknown[] = [];
    await expect((async () => {
      for await (const batch of runner.stream('select a from t')) batches.push(batch);
    })()).rejects.toThrow('connection dropped');
    expect(batches).toEqual([[{ a: 1 }]]);
    expect(seen.failures).toHaveLength(1);
    expect(seen.failures[0]).toMatchObject({
      stage: 'execute',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      failureClass: 'unknown',
      terminal: true,
      attrs: { 'nl2charts.rows': 1 },
    });
  });

  it('keeps a known error code on a mid-stream failure', async () => {
    const { Nl2ChartsError } = await import('@agentix-e/nl2charts-spec');
    const { engine: coded } = fakeEngine(async () => ({ columns: [], rows: [] }), {
      stream: async function* () {
        throw new Nl2ChartsError('NL2C_E_TIMEOUT', 'stream timed out');
      },
    });
    const seen = recording();
    const runner = createRunner({ engine: coded, observability: seen.options });
    await expect((async () => {
      for await (const batch of runner.stream('select a from t')) void batch;
    })()).rejects.toSatisfy((error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_TIMEOUT');
    expect(seen.failures[0]).toMatchObject({ errorCode: 'NL2C_E_TIMEOUT', failureClass: 'unknown' });
  });

  it('leaves behaviour untouched when observability is omitted', async () => {
    const { engine } = fakeEngine(async () => ({ columns: ['a'], rows: [{ a: 1 }] }));
    const runner = createRunner({ engine });
    const result = await runner.sql('select a from t', { chart: true });
    expect(result.provenance).toEqual({ path: 'nl', chart: true });
  });

  it('emits stage events with an attempt-free start/end pair and unique trace ids per call', async () => {
    const { engine } = fakeEngine(async () => ({ columns: ['a'], rows: [] }));
    const events: ObservabilityEvent[] = [];
    const runner = createRunner({ engine, observability: { onEvent: (event) => events.push(event) } });
    await runner.sql('select a from t');
    await runner.sql('select a from t');
    const traces = new Set(events.map((event) => event.traceId));
    expect(traces.size).toBe(2);
    expect(events.every((event) => event.kind === 'validation' || event.kind === 'callback' || event.startMs > 0)).toBe(true);
    expect(
      events
        .filter((event): event is Extract<ObservabilityEvent, { kind: 'stage' }> => event.kind === 'stage' && event.phase === 'end')
        .every((event) => (event.endMs ?? 0) >= event.startMs),
    ).toBe(true);
  });
});
