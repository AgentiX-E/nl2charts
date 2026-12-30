import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CALLBACK_TIMEOUT_MS,
  Nl2ChartsError,
  createCallbackRuntime,
  createObserver,
  renderPromptBlock,
  renderPromptBlocks,
} from '../src/index.js';
import type {
  CallbackErrorEvent,
  ObservabilityEvent,
  PipelineCallbacks,
  PromptInterceptContext,
  TraceIdGenerator,
  TraceScope,
  ValidationEvent,
} from '../src/index.js';

afterEach(() => {
  vi.useRealTimers();
});

function deterministicGenerator(): TraceIdGenerator {
  let trace = 0;
  let span = 0;
  return {
    traceId: () => (++trace).toString(16).padStart(32, '0'),
    spanId: () => (++span).toString(16).padStart(16, '0'),
  };
}

function interceptContext(overrides: Partial<PromptInterceptContext> = {}): PromptInterceptContext {
  return {
    surface: 'ask',
    traceId: 'a'.repeat(32),
    question: 'How many orders?',
    attempt: 1,
    phase: 'generate',
    dimensions: {},
    ...overrides,
  };
}

describe('no-op runtime', () => {
  it('is returned for missing or empty configuration and shares one instance', async () => {
    const a = createCallbackRuntime();
    const b = createCallbackRuntime({ observability: {}, callbacks: {} });
    expect(a).toBe(b);
    expect(a.enabled).toBe(false);
    expect(a.traceId).toBe('');
    expect(a.observer.traceId).toBe('');
    const scope = a.startTrace('ask');
    expect(scope).toEqual({ traceId: '', spanId: '', surface: 'ask', startMs: 0 });
    const node = a.startNode('generate', { attempt: 1 });
    expect(node.spanId).toBe('');
    node.end();
    node.end();
    a.validation({ stage: 'validate', validator: 'result.schema', target: 'result', ok: false });
    expect(await a.runPromptAugment(interceptContext())).toBeUndefined();
    expect(await a.runRepairHint(interceptContext())).toBeUndefined();
    a.finishTrace(scope, { status: 'error' });
    expect(a.dimensions).toEqual({});
    expect(a.surface).toBe('ask');
  });
});

describe('trace lifecycle and callbacks', () => {
  it('pairs start and end, forwards the trace context and calls result once with merged dimensions', () => {
    let now = 1000;
    const events: ObservabilityEvent[] = [];
    const traceStarts: unknown[] = [];
    const traceEnds: unknown[] = [];
    const results: unknown[] = [];
    const errors: unknown[] = [];
    const callbacks: PipelineCallbacks = {
      trace: {
        start: (ctx) => traceStarts.push(ctx),
        end: (ctx) => traceEnds.push(ctx),
      },
      observe: {
        result: (ctx) => results.push(ctx),
        error: (ctx) => errors.push(ctx),
      },
    };
    const runtime = createCallbackRuntime({
      callbacks,
      observability: {
        onEvent: (event) => events.push(event),
        dimensions: { 'app.tenant': 'acme', 'app.env': 'prod' },
      },
      dimensions: { 'app.env': 'staging', 'app.route': '/ask' },
      idGenerator: deterministicGenerator(),
      clock: () => now,
    });
    expect(runtime.enabled).toBe(true);
    expect(runtime.traceId).toBe('0'.repeat(31) + '1');
    expect(runtime.observer.spanId).toBe('0'.repeat(15) + '1');
    expect(runtime.dimensions).toEqual({ 'app.tenant': 'acme', 'app.env': 'staging', 'app.route': '/ask' });

    const scope = runtime.startTrace('ask', {
      question: 'How many orders?',
      schemaDigest: 'sha256:abc',
      attrs: { 'nl2charts.model': 'deepseek-chat' },
    });
    expect(scope).toEqual({ traceId: runtime.traceId, spanId: runtime.observer.spanId, surface: 'ask', startMs: 1000 });
    expect(traceStarts).toEqual([
      {
        traceId: runtime.traceId,
        spanId: runtime.observer.spanId,
        surface: 'ask',
        startMs: 1000,
        question: 'How many orders?',
        schemaDigest: 'sha256:abc',
        dimensions: { 'app.tenant': 'acme', 'app.env': 'staging', 'app.route': '/ask' },
        attrs: { 'nl2charts.model': 'deepseek-chat' },
      },
    ]);
    now = 1250;
    runtime.finishTrace(scope, {
      status: 'ok',
      sql: 'SELECT 1',
      rowCount: 3,
      columns: ['a'],
      attempts: 2,
      attrs: { 'nl2charts.attempts': 2 },
    });
    expect(traceEnds).toEqual([
      {
        traceId: runtime.traceId,
        spanId: runtime.observer.spanId,
        surface: 'ask',
        startMs: 1000,
        question: 'How many orders?',
        schemaDigest: 'sha256:abc',
        dimensions: { 'app.tenant': 'acme', 'app.env': 'staging', 'app.route': '/ask' },
        attrs: { 'nl2charts.model': 'deepseek-chat' },
        endMs: 1250,
        durationMs: 250,
        status: 'ok',
      },
    ]);
    expect(results).toEqual([
      {
        traceId: runtime.traceId,
        spanId: runtime.observer.spanId,
        surface: 'ask',
        durationMs: 250,
        dimensions: { 'app.tenant': 'acme', 'app.env': 'staging', 'app.route': '/ask' },
        question: 'How many orders?',
        sql: 'SELECT 1',
        rowCount: 3,
        columns: ['a'],
        attempts: 2,
      },
    ]);
    expect(errors).toEqual([]);

    const traceEvents = events.filter((event) => event.kind === 'trace');
    expect(traceEvents).toHaveLength(2);
    expect(traceEvents[0]).toMatchObject({
      phase: 'start',
      surface: 'ask',
      spanId: runtime.observer.spanId,
      attrs: { 'nl2charts.model': 'deepseek-chat' },
      dimensions: { 'app.tenant': 'acme', 'app.env': 'staging', 'app.route': '/ask' },
    });
    expect(traceEvents[1]).toMatchObject({
      phase: 'end',
      status: 'ok',
      durationMs: 250,
      attrs: { 'nl2charts.attempts': 2 },
    });

    // A second finish is ignored, so a surface that unwinds twice still reports one end.
    now = 1300;
    runtime.finishTrace(scope, { status: 'error' });
    expect(traceEnds).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(errors).toHaveLength(0);
    expect(events.filter((event) => event.kind === 'trace')).toHaveLength(2);
  });

  it('reports error, refused and aborted endings to observe.error with codes and stage', () => {
    const seen: unknown[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        observe: {
          error: (ctx) => seen.push(ctx),
          result: () => {
            throw new Error('result must not be called for failures');
          },
        },
      },
      observability: { onEvent: () => undefined },
      idGenerator: deterministicGenerator(),
      clock: (() => {
        let now = 50;
        return () => (now += 10);
      })(),
    });
    const expectFailure = (status: 'error' | 'refused' | 'aborted', reported: string): void => {
      const scope = runtime.startTrace('sql');
      runtime.finishTrace(scope, {
        status,
        errorCode: 'NL2C_E_GUARD_REJECTED',
        failureClass: 'guard',
        stage: 'guard',
      });
      expect(seen.at(-1)).toMatchObject({
        surface: 'sql',
        status: reported,
        errorCode: 'NL2C_E_GUARD_REJECTED',
        failureClass: 'guard',
        stage: 'guard',
      });
    };
    expectFailure('error', 'error');
    expectFailure('refused', 'refused');
    expectFailure('aborted', 'aborted');
    expect(seen).toHaveLength(3);
  });

  it('finishes a foreign scope without a recorded context and keeps it idempotent', () => {
    const ends: unknown[] = [];
    const runtime = createCallbackRuntime({
      callbacks: { observe: { error: (ctx) => ends.push(ctx) } },
      observability: { onEvent: () => undefined },
      clock: () => 500,
    });
    const foreign: TraceScope = { traceId: 'b'.repeat(32), spanId: 'c'.repeat(16), surface: 'provider', startMs: 400 };
    runtime.finishTrace(foreign, { status: 'error' });
    runtime.finishTrace(foreign, { status: 'error' });
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ traceId: 'b'.repeat(32), spanId: 'c'.repeat(16), surface: 'provider', durationMs: 100 });
  });

  it('inherits an inbound traceparent and exposes it to callbacks and events', () => {
    const events: ObservabilityEvent[] = [];
    const starts: unknown[] = [];
    const inbound = `00-${'e'.repeat(32)}-${'d'.repeat(16)}-01`;
    const runtime = createCallbackRuntime({
      callbacks: { trace: { start: (ctx) => starts.push(ctx) } },
      observability: { onEvent: (event) => events.push(event) },
      traceContext: { traceparent: inbound },
      idGenerator: deterministicGenerator(),
    });
    expect(runtime.traceId).toBe('e'.repeat(32));
    expect(runtime.observer.parentSpanId).toBe('d'.repeat(16));
    runtime.startTrace('graph_ask');
    expect(starts[0]).toMatchObject({ traceId: 'e'.repeat(32), parentSpanId: 'd'.repeat(16) });
    expect(events[0]).toMatchObject({ kind: 'trace', parentSpanId: 'd'.repeat(16) });
  });

  it('isolates failures in every trace callback into CallbackErrorEvent', () => {
    const events: ObservabilityEvent[] = [];
    const reported: CallbackErrorEvent[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        trace: {
          start: () => {
            throw new RangeError('start boom');
          },
          end: () => {
            throw new Nl2ChartsError('NL2C_E_CONTRACT_VIOLATION', 'end boom');
          },
        },
        observe: {
          result: () => {
            throw 'string failure';
          },
          error: () => {
            throw new TypeError('error boom');
          },
          callbackError: (event) => {
            reported.push(event);
          },
        },
      },
      observability: { onEvent: (event) => events.push(event) },
      idGenerator: deterministicGenerator(),
    });
    const scope = runtime.startTrace('ask');
    runtime.finishTrace(scope, { status: 'ok' });
    const failingScope = runtime.startTrace('ask');
    runtime.finishTrace(failingScope, { status: 'error' });
    const callbackEvents = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(callbackEvents.map((event) => [event.hook, event.errorName, event.errorCode])).toEqual([
      ['trace.start', 'RangeError', undefined],
      ['trace.end', 'Nl2ChartsError', 'NL2C_E_CONTRACT_VIOLATION'],
      ['observe.result', 'string', undefined],
      ['trace.start', 'RangeError', undefined],
      ['trace.end', 'Nl2ChartsError', 'NL2C_E_CONTRACT_VIOLATION'],
      ['observe.error', 'TypeError', undefined],
    ]);
    // The user's callbackError observer saw the operational callback events only, once each.
    expect(reported.map((event) => event.hook)).toEqual([
      'trace.start',
      'trace.end',
      'observe.result',
      'trace.start',
      'trace.end',
      'observe.error',
    ]);
  });
});

describe('validation routing', () => {
  it('delivers validation events to the observer, user onEvent and the validation callback', () => {
    const events: ObservabilityEvent[] = [];
    const userSeen: ObservabilityEvent[] = [];
    const validations: ValidationEvent[] = [];
    const logs: unknown[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        observe: {
          validation: (event) => validations.push(event),
        },
      },
      observability: {
        onEvent: (event) => userSeen.push(event),
        onLog: (record) => logs.push(record),
        logLevel: 'warn',
        dimensions: { 'app.tenant': 'acme' },
      },
      dimensions: { 'app.route': '/ask' },
      idGenerator: deterministicGenerator(),
    });
    runtime.validation({
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: false,
      reason: 'write-statement',
      attempt: 1,
    });
    expect(validations).toHaveLength(1);
    expect(validations[0]).toMatchObject({
      kind: 'validation',
      traceId: runtime.traceId,
      spanId: runtime.observer.spanId,
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: false,
      reason: 'write-statement',
      dimensions: { 'app.tenant': 'acme', 'app.route': '/ask' },
    });
    expect(userSeen).toHaveLength(1);
    expect(events.length).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: 'validation.failed', spanId: runtime.observer.spanId });
  });

  it('keeps a throwing user onEvent from starving the validation callback', () => {
    const validations: ValidationEvent[] = [];
    const runtime = createCallbackRuntime({
      callbacks: { observe: { validation: (event) => validations.push(event) } },
      observability: {
        onEvent: () => {
          throw new Error('user handler down');
        },
      },
    });
    runtime.validation({ stage: 'validate', validator: 'result.schema', target: 'result', ok: true });
    expect(validations).toHaveLength(1);
  });

  it('turns a throwing validation callback into a callback error and still calls callbackError', () => {
    const events: ObservabilityEvent[] = [];
    const reported: CallbackErrorEvent[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        observe: {
          validation: () => {
            throw new Error('validation sink down');
          },
          callbackError: (event) => {
            reported.push(event);
          },
        },
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    runtime.validation({ stage: 'validate', validator: 'tool.input', target: 'tool_input', ok: false, reason: 'invalid-argument' });
    const callbackEvents = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(callbackEvents).toHaveLength(1);
    expect(callbackEvents[0]).toMatchObject({ hook: 'observe.validation', errorName: 'Error', timeout: false });
    expect(reported).toHaveLength(1);
  });

  it('does not recurse when the callbackError observer itself throws', () => {
    const events: ObservabilityEvent[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        observe: {
          validation: () => {
            throw new Error('validation sink down');
          },
          callbackError: () => {
            throw new Error('callbackError sink down');
          },
        },
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    runtime.validation({ stage: 'validate', validator: 'chart.ir', target: 'chart_ir', ok: false });
    const callbackEvents = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(callbackEvents.map((event) => event.hook)).toEqual(['observe.validation', 'observe.callbackError']);
  });
});

describe('node hooks', () => {
  it('returns a no-op scope when no observer is registered for the node', () => {
    const runtime = createCallbackRuntime({
      callbacks: { observe: { node: { generate: [() => undefined] } } },
      observability: { onEvent: () => undefined },
    });
    const plan = runtime.startNode('plan', { attempt: 1 });
    expect(plan.spanId).toBe('');
    expect(plan.end).toBeTypeOf('function');
    plan.end();
    const generate = runtime.startNode('generate', { attempt: 1, provider: 'p', model: 'm', promptChars: 10 });
    expect(generate.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('runs hooks in order with frozen payloads and paired end fields', () => {
    let now = 200;
    const calls: { hook: string; phase: 'start' | 'end'; ctx: Record<string, unknown> }[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        observe: {
          node: {
            generate: [
              (ctx, phase) => calls.push({ hook: 'first', phase, ctx: ctx as never }),
              (ctx, phase) => calls.push({ hook: 'second', phase, ctx: ctx as never }),
            ],
          },
        },
      },
      observability: { onEvent: () => undefined, dimensions: { 'app.tenant': 'acme' } },
      idGenerator: deterministicGenerator(),
      clock: () => now,
    });
    runtime.startTrace('sql');
    const scope = runtime.startNode('generate', { attempt: 1, provider: 'deepseek', model: 'deepseek-chat', promptChars: 120 });
    expect(scope.node).toBe('generate');
    expect(scope.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(scope.startedAt).toBe(200);
    const startCtx = calls[0]?.ctx;
    expect(startCtx).toMatchObject({
      node: 'generate',
      surface: 'sql',
      traceId: runtime.traceId,
      spanId: scope.spanId,
      parentSpanId: runtime.observer.spanId,
      attempt: 1,
      startedAt: 200,
      dimensions: { 'app.tenant': 'acme' },
      payload: { attempt: 1, provider: 'deepseek', model: 'deepseek-chat', promptChars: 120 },
    });
    expect(Object.isFrozen(startCtx)).toBe(true);
    expect(Object.isFrozen(startCtx?.['payload'])).toBe(true);
    expect((startCtx?.['payload'] as { attempt: number }).attempt).toBe(1);
    expect(calls.map((call) => [call.hook, call.phase])).toEqual([
      ['first', 'start'],
      ['second', 'start'],
    ]);
    now = 275;
    scope.end({ payload: { sql: 'SELECT 1', shape: 'select' }, errorCode: 'NL2C_E_LIMIT_EXCEEDED', failureClass: 'shape', status: 'error' });
    expect(calls.map((call) => [call.hook, call.phase])).toEqual([
      ['first', 'start'],
      ['second', 'start'],
      ['first', 'end'],
      ['second', 'end'],
    ]);
    expect(calls[2]?.ctx).toMatchObject({
      endedAt: 275,
      durationMs: 75,
      status: 'error',
      errorCode: 'NL2C_E_LIMIT_EXCEEDED',
      failureClass: 'shape',
      payload: { attempt: 1, provider: 'deepseek', model: 'deepseek-chat', promptChars: 120, sql: 'SELECT 1', shape: 'select' },
    });
    expect(Object.isFrozen(calls[2]?.ctx['payload'])).toBe(true);
    scope.end({ status: 'skipped' });
    expect(calls).toHaveLength(4);
  });

  it('defaults end status to ok and supports an explicit parent span', () => {
    const seen: Record<string, unknown>[] = [];
    const runtime = createCallbackRuntime({
      callbacks: { observe: { node: { execute: [(ctx, phase) => phase === 'end' && seen.push(ctx as never)] } } },
      observability: { onEvent: () => undefined },
      clock: () => 40,
    });
    const scope = runtime.startNode('execute', { engine: 'duckdb' }, { parentSpanId: 'f'.repeat(16) });
    scope.end();
    expect(seen).toEqual([
      expect.objectContaining({
        node: 'execute',
        parentSpanId: 'f'.repeat(16),
        status: 'ok',
        startedAt: 40,
        endedAt: 40,
        durationMs: 0,
        payload: { engine: 'duckdb' },
      }),
    ]);
  });

  it('isolates a throwing node observer and still runs the remaining hooks', () => {
    const events: ObservabilityEvent[] = [];
    const phases: string[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        observe: {
          node: {
            repair: [
              (_ctx, phase) => {
                phases.push(`throw-${phase}`);
                throw new SyntaxError('hook down');
              },
              (_ctx, phase) => {
                phases.push(`ok-${phase}`);
              },
            ],
          },
        },
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    const scope = runtime.startNode('repair', { attempt: 1 });
    scope.end({ status: 'ok' });
    expect(phases).toEqual(['throw-start', 'ok-start', 'throw-end', 'ok-end']);
    const errors = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(errors.map((event) => [event.hook, event.errorName])).toEqual([
      ['node.repair.start', 'SyntaxError'],
      ['node.repair.end', 'SyntaxError'],
    ]);
  });
});

describe('prompt augmentation interceptor', () => {
  it('returns nothing without a callback and forwards the context when registered', async () => {
    const silent = createCallbackRuntime({ observability: { onEvent: () => undefined } });
    expect(await silent.runPromptAugment(interceptContext())).toBeUndefined();

    const contexts: PromptInterceptContext[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: (ctx) => {
            contexts.push(ctx);
            return {
              blocks: [
                { heading: 'Recalled knowledge', text: 'line one\nline two' },
                { heading: 'Glossary', text: 'net revenue means gross minus returns', placement: 'before-question' },
              ],
              source: 'host-memory',
            };
          },
        },
      },
      observability: { onEvent: () => undefined },
      dimensions: { 'app.tenant': 'acme' },
    });
    const context = interceptContext({ phase: 'repair', attempt: 2, failureClass: 'guard', errorCode: 'NL2C_E_GUARD_REJECTED', diagnosis: 'write statement' });
    const augment = await runtime.runPromptAugment(context);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({ phase: 'repair', attempt: 2, failureClass: 'guard' });
    expect(augment).toEqual({
      blocks: [
        { heading: 'Recalled knowledge', text: 'line one\nline two' },
        { heading: 'Glossary', text: 'net revenue means gross minus returns', placement: 'before-question' },
      ],
      source: 'host-memory',
    });
    expect(renderPromptBlocks(augment?.blocks ?? [])).toBe(
      '## Recalled knowledge\n\n> line one\n> line two\n\n## Glossary\n\n> net revenue means gross minus returns',
    );
  });

  it('treats undefined, null and empty block lists as no augmentation without errors', async () => {
    for (const answer of [undefined, null, { blocks: [] }]) {
      let reported = 0;
      const runtime = createCallbackRuntime({
        callbacks: {
          prompt: { augment: () => answer as never },
          observe: { callbackError: () => (reported += 1) },
        },
        observability: { onEvent: () => undefined },
      });
      expect(await runtime.runPromptAugment(interceptContext())).toBeUndefined();
      expect(reported).toBe(0);
    }
  });

  it('rejects malformed augmentations whole in strict mode and skips bad blocks otherwise', async () => {
    const malformed: unknown[] = [
      'not an object',
      [],
      {},
      { blocks: 'nope' },
      { blocks: [{ heading: '', text: 'x' }] },
      { blocks: [{ heading: 'H', text: '   ' }] },
      { blocks: [{ heading: 'H', text: 'x', placement: 'elsewhere' }] },
      { blocks: null },
    ];
    for (const answer of malformed) {
      const events: ObservabilityEvent[] = [];
      const runtime = createCallbackRuntime({
        callbacks: { prompt: { augment: () => answer as never } },
        observability: { onEvent: (event) => events.push(event) },
      });
      expect(await runtime.runPromptAugment(interceptContext())).toBeUndefined();
      const errors = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        hook: 'prompt.augment',
        errorName: 'TypeError',
        errorCode: 'NL2C_E_CONTRACT_VIOLATION',
        timeout: false,
      });
    }

    const lenientEvents: ObservabilityEvent[] = [];
    const lenient = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: () =>
            ({
              blocks: [{ heading: '', text: 'skip me' }, { heading: 'Keep', text: 'kept' }],
            }) as never,
        },
        validateResults: false,
      },
      observability: { onEvent: (event) => lenientEvents.push(event) },
    });
    expect(await lenient.runPromptAugment(interceptContext())).toEqual({
      blocks: [{ heading: 'Keep', text: 'kept' }],
    });
    expect(lenientEvents).toEqual([]);

    const lenientEmpty = createCallbackRuntime({
      callbacks: { prompt: { augment: () => ({ blocks: [{ heading: '', text: '' }] }) as never }, validateResults: false },
      observability: { onEvent: () => undefined },
    });
    expect(await lenientEmpty.runPromptAugment(interceptContext())).toBeUndefined();
  });

  it('supports async interceptors and rejects only the placement-valid subset', async () => {
    const runtime = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: async () => ({ blocks: [{ heading: 'Async', text: 'hello', placement: 'after-diagnostics' }] }),
        },
      },
      observability: { onEvent: () => undefined },
    });
    expect(await runtime.runPromptAugment(interceptContext())).toEqual({
      blocks: [{ heading: 'Async', text: 'hello', placement: 'after-diagnostics' }],
    });
  });

  it('reports thrown, rejected and non-Error failures as callback errors and returns nothing', async () => {
    const cases: { invoke: () => never; name: string; code?: string }[] = [
      { invoke: () => { throw new RangeError('sync boom'); }, name: 'RangeError' },
      { invoke: () => Promise.reject(new Nl2ChartsError('NL2C_E_CONTRACT_VIOLATION', 'async boom')) as never, name: 'Nl2ChartsError', code: 'NL2C_E_CONTRACT_VIOLATION' },
      { invoke: () => { throw 'plain'; }, name: 'string' },
    ];
    for (const testCase of cases) {
      const events: ObservabilityEvent[] = [];
      const runtime = createCallbackRuntime({
        callbacks: { prompt: { augment: testCase.invoke as never } },
        observability: { onEvent: (event) => events.push(event) },
      });
      expect(await runtime.runPromptAugment(interceptContext())).toBeUndefined();
      const errors = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ hook: 'prompt.augment', errorName: testCase.name, timeout: false });
      expect(errors[0]?.errorCode).toBe(testCase.code);
    }
  });

  it('times out a late interceptor, reports TimeoutError and ignores the late answer', async () => {
    vi.useFakeTimers();
    const events: ObservabilityEvent[] = [];
    let resolved = false;
    const runtime = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: () =>
            new Promise((resolve) => {
              setTimeout(() => {
                resolved = true;
                resolve({ blocks: [{ heading: 'Late', text: 'too late' }] });
              }, 200);
            }),
        },
        timeoutMs: 50,
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    const pending = runtime.runPromptAugment(interceptContext());
    await vi.advanceTimersByTimeAsync(49);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeUndefined();
    const errors = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ hook: 'prompt.augment', errorName: 'TimeoutError', timeout: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(resolved).toBe(true);
    expect(events.filter((event) => event.kind === 'callback')).toHaveLength(1);
    expect(DEFAULT_CALLBACK_TIMEOUT_MS).toBe(2000);
  });

  it('honours timeoutMs 0 as no timeout', async () => {
    const runtime = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: async () => {
            await Promise.resolve();
            return { blocks: [{ heading: 'H', text: 'answer' }] };
          },
        },
        timeoutMs: 0,
      },
      observability: { onEvent: () => undefined },
    });
    expect(await runtime.runPromptAugment(interceptContext())).toEqual({ blocks: [{ heading: 'H', text: 'answer' }] });
  });

  it('skips an already-aborted call and reports an abort during the call', async () => {
    const already = new AbortController();
    already.abort();
    let invoked = 0;
    const events: ObservabilityEvent[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: () => {
            invoked += 1;
            return undefined;
          },
        },
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    expect(await runtime.runPromptAugment(interceptContext({ signal: already.signal }))).toBeUndefined();
    expect(invoked).toBe(0);
    expect(events).toEqual([]);

    const during = new AbortController();
    let settle: (() => void) | undefined;
    const slow = createCallbackRuntime({
      callbacks: {
        prompt: {
          augment: () =>
            new Promise((resolve) => {
              settle = () => resolve(undefined);
            }),
        },
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    const pending = slow.runPromptAugment(interceptContext({ signal: during.signal }));
    during.abort();
    expect(await pending).toBeUndefined();
    settle?.();
    const errors = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ hook: 'prompt.augment', errorName: 'AbortError', timeout: false });
  });

  it('rolls back to undefined when the signal is already aborted for a registered runtime', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const runtime = createCallbackRuntime({
      callbacks: { prompt: { augment: () => ({ blocks: [{ heading: 'H', text: 'x' }] }) } },
      observability: { onEvent: () => undefined },
    });
    expect(await runtime.runPromptAugment(interceptContext({ signal: aborted.signal }))).toBeUndefined();
  });
});

describe('repair hint interceptor', () => {
  it('accepts strings, trims them and treats blank answers as absent', async () => {
    const cases: [unknown, string | undefined][] = [
      ['  <rule>keep me</rule>  ', '<rule>keep me</rule>'],
      ['   ', undefined],
      ['', undefined],
      [undefined, undefined],
      [null, undefined],
    ];
    for (const [answer, expected] of cases) {
      const events: ObservabilityEvent[] = [];
      const runtime = createCallbackRuntime({
        callbacks: { repair: { hint: () => answer as never } },
        observability: { onEvent: (event) => events.push(event) },
      });
      expect(await runtime.runRepairHint(interceptContext({ phase: 'repair' }))).toBe(expected);
      expect(events).toEqual([]);
    }
  });

  it('renders a RepairHint block with the shared quoted block shape', async () => {
    const contexts: PromptInterceptContext[] = [];
    const runtime = createCallbackRuntime({
      callbacks: {
        repair: {
          hint: async (ctx) => {
            contexts.push(ctx);
            return { block: { heading: 'Recalled lessons', text: 'use the paid flag\nand filter by year' }, source: 'memory' };
          },
        },
      },
      observability: { onEvent: () => undefined },
    });
    expect(await runtime.runRepairHint(interceptContext({ phase: 'repair' }))).toBe(
      '## Recalled lessons\n\n> use the paid flag\n> and filter by year',
    );
    expect(contexts[0]?.phase).toBe('repair');
  });

  it('rejects malformed hints strictly, tolerates them leniently, and reports failures', async () => {
    for (const answer of [{}, { block: 'nope' }, { block: { heading: 'H', text: '' } }, 42, []]) {
      const events: ObservabilityEvent[] = [];
      const runtime = createCallbackRuntime({
        callbacks: { repair: { hint: () => answer as never } },
        observability: { onEvent: (event) => events.push(event) },
      });
      expect(await runtime.runRepairHint(interceptContext({ phase: 'repair' }))).toBeUndefined();
      const errors = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ hook: 'repair.hint', errorName: 'TypeError' });
    }

    const lenientEvents: ObservabilityEvent[] = [];
    const lenient = createCallbackRuntime({
      callbacks: {
        repair: { hint: () => ({ block: { heading: '', text: 'x' } }) },
        validateResults: false,
      },
      observability: { onEvent: (event) => lenientEvents.push(event) },
    });
    expect(await lenient.runRepairHint(interceptContext({ phase: 'repair' }))).toBeUndefined();
    expect(lenientEvents).toEqual([]);

    const failingEvents: ObservabilityEvent[] = [];
    const failing = createCallbackRuntime({
      callbacks: {
        repair: {
          hint: () => {
            throw new Error('memory down');
          },
        },
      },
      observability: { onEvent: (event) => failingEvents.push(event) },
    });
    expect(await failing.runRepairHint(interceptContext({ phase: 'repair' }))).toBeUndefined();
    expect(failingEvents.filter((event) => event.kind === 'callback')).toHaveLength(1);
  });

  it('returns nothing when no repair callback is configured', async () => {
    const runtime = createCallbackRuntime({ observability: { onEvent: () => undefined } });
    expect(await runtime.runRepairHint(interceptContext({ phase: 'repair' }))).toBeUndefined();
  });
});

describe('prompt block rendering', () => {
  it('quotes every line, trims edges and returns empty for incomplete blocks', () => {
    expect(renderPromptBlock({ heading: ' Rules ', text: ' one\ntwo \n' })).toBe('## Rules\n\n> one\n> two');
    expect(renderPromptBlock({ heading: '', text: 'x' })).toBe('');
    expect(renderPromptBlock({ heading: 'H', text: '   ' })).toBe('');
    expect(renderPromptBlocks([])).toBe('');
    expect(
      renderPromptBlocks([
        { heading: 'A', text: 'a' },
        { heading: '', text: 'skipped' },
        { heading: 'B', text: 'b' },
      ]),
    ).toBe('## A\n\n> a\n\n## B\n\n> b');
  });
});

describe('runtime activation and observability forwarding', () => {
  it('allocates a W3C trace when only callbacks are configured and matches the observer', () => {
    const runtime = createCallbackRuntime({
      callbacks: { observe: { node: { plan: [() => undefined] } } },
    });
    expect(runtime.enabled).toBe(true);
    expect(runtime.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(runtime.observer.traceId).toBe(runtime.traceId);
    expect(runtime.observer.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(runtime.surface).toBe('ask');
  });

  it('keeps a failure-only observability working without callbacks', () => {
    const failures: string[] = [];
    const runtime = createCallbackRuntime({
      observability: { onFailure: (failure) => failures.push(failure.stage) },
      idGenerator: deterministicGenerator(),
    });
    expect(runtime.enabled).toBe(true);
    const span = runtime.observer.start('guard');
    span.end({ status: 'error', errorCode: 'NL2C_E_GUARD_REJECTED', failureClass: 'guard' });
    expect(failures).toEqual(['guard']);
  });

  it('defaults the surface from options and updates it on startTrace', () => {
    const runtime = createCallbackRuntime({
      callbacks: { observe: { node: { request: [() => undefined] } } },
      observability: { onEvent: () => undefined },
      surface: 'mcp_tool',
    });
    expect(runtime.surface).toBe('mcp_tool');
    runtime.startTrace('graph_ask');
    expect(runtime.surface).toBe('graph_ask');
  });

  it('ignores a trace callbacks object when no observability or callbacks produce handlers', () => {
    const empty = createCallbackRuntime({ callbacks: {} });
    expect(empty.enabled).toBe(false);
    const observer = createObserver();
    expect(observer.traceId).toBe('');
  });
});
