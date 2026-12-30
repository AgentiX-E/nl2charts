import { describe, expect, it } from 'vitest';
import {
  MAX_VALIDATION_ISSUES,
  createMetricsCollector,
  createObserver,
} from '../src/index.js';
import type {
  CallbackErrorEvent,
  FailureEvent,
  LogRecord,
  ObservabilityEvent,
  TraceEvent,
  TraceIdGenerator,
  ValidationEvent,
} from '../src/index.js';

function sequenceGenerator(startTrace = 1): TraceIdGenerator {
  let trace = startTrace;
  let span = 0;
  return {
    traceId: () => (trace++).toString(16).padStart(32, 'a'),
    spanId: () => `b${(++span).toString(16).padStart(15, '0')}`,
  };
}

function traceEvents(events: readonly ObservabilityEvent[]): TraceEvent[] {
  return events.filter((event): event is TraceEvent => event.kind === 'trace');
}

function validationEvents(events: readonly ObservabilityEvent[]): ValidationEvent[] {
  return events.filter((event): event is ValidationEvent => event.kind === 'validation');
}

describe('W3C trace identity', () => {
  it('assigns 32-hex trace ids and 16-hex span ids from the injected generator', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event), idGenerator: sequenceGenerator() });
    expect(observer.traceId).toBe('a'.repeat(31) + '1');
    expect(observer.spanId).toBe(`b${'0'.repeat(14)}1`);
    expect(observer.parentSpanId).toBeUndefined();
    const span = observer.start('prompt');
    expect(span.spanId).toBe(`b${'0'.repeat(14)}2`);
    observer.transport({ attempt: 1, maxAttempts: 1, status: 'ok', startMs: 1, endMs: 2 });
    const stage = events.find((event) => event.kind === 'stage');
    const transport = events.find((event) => event.kind === 'transport');
    expect(stage?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(transport?.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('inherits a valid inbound traceparent as trace id and root parent span id', () => {
    const events: ObservabilityEvent[] = [];
    const traceId = 'f'.repeat(32);
    const parentSpan = '1'.repeat(16);
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      traceContext: { traceparent: `00-${traceId}-${parentSpan}-01`, tracestate: 'vendor=1' },
      idGenerator: sequenceGenerator(),
    });
    expect(observer.traceId).toBe(traceId);
    expect(observer.parentSpanId).toBe(parentSpan);
    expect(observer.spanId).toBe(`b${'0'.repeat(14)}1`);
    observer.trace({ phase: 'start', surface: 'ask', startMs: 100 });
    const started = traceEvents(events)[0];
    expect(started).toMatchObject({ phase: 'start', traceId, spanId: observer.spanId, parentSpanId: parentSpan });
    const child = observer.start('generate');
    expect(child.parentSpanId).toBeUndefined();
  });

  it('ignores an invalid traceparent, generates ids and reports one telemetry.dropped log', () => {
    const events: ObservabilityEvent[] = [];
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onLog: (record) => logs.push(record),
      logLevel: 'warn',
      traceContext: { traceparent: 'not-a-header' },
      idGenerator: sequenceGenerator(7),
    });
    expect(observer.traceId).toBe('a'.repeat(31) + '7');
    expect(observer.parentSpanId).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 'warn',
      event: 'telemetry.dropped',
      message: 'telemetry dropped',
      traceId: observer.traceId,
      attributes: { 'nl2charts.drop.kind': 'trace_context', 'nl2charts.drop.count': 1 },
    });
    expect(events).toEqual([]);
  });

  it('returns the shared no-op observer when only non-handler options are configured', () => {
    const observer = createObserver({ dimensions: { 'app.tenant': 'acme' }, logLevel: 'error' });
    expect(observer.traceId).toBe('');
    expect(observer.spanId).toBe('');
    const span = observer.start('validate');
    span.end();
    span.llm({ provider: 'p', model: 'm', status: 'ok', startMs: 1, endMs: 2, chars: 0 });
    span.validation({ stage: 'validate', validator: 'result.schema', target: 'result', ok: false });
    span.log({ level: 'error', event: 'stage.failed' });
    observer.transport({ attempt: 1, maxAttempts: 1, status: 'ok', startMs: 1, endMs: 2 });
    observer.trace({ phase: 'start', surface: 'ask', startMs: 1 });
    observer.validation({ stage: 'validate', validator: 'result.schema', target: 'result', ok: true });
    observer.callbackError({ hook: 'h', errorName: 'Error' });
    observer.log({ level: 'error', event: 'stage.failed' });
    expect(span.traceId).toBe('');
  });
});

describe('host dimensions on events', () => {
  it('attaches sanitised dimensions to every event kind and keeps attrs separate', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      dimensions: { 'App.Tenant': 'acme', 'nl2charts.forged': 'no', '9bad': 'x' },
    });
    const span = observer.start('generate', { 'nl2charts.attempt': 1 });
    span.llm({ provider: 'p', model: 'm', status: 'ok', startMs: 1, endMs: 2, chars: 3, attrs: { 'nl2charts.call': 1 } });
    span.validation({
      stage: 'generate',
      validator: 'llm.reply_shape',
      target: 'llm_reply',
      ok: true,
      attrs: { 'nl2charts.kind': 'sql' },
    });
    span.end({ status: 'ok', attrs: { 'nl2charts.rows': 5 } });
    observer.transport({ attempt: 1, maxAttempts: 1, status: 'ok', startMs: 1, endMs: 2 });
    observer.trace({ phase: 'start', surface: 'ask', startMs: 1 });
    observer.callbackError({ hook: 'node.generate.end', errorName: 'TypeError', timeout: true });
    for (const event of events) {
      expect(event.dimensions).toEqual({ 'app.tenant': 'acme' });
    }
    expect(events.find((event) => event.kind === 'stage' && event.phase === 'end')).toMatchObject({
      attrs: { 'nl2charts.attempt': 1, 'nl2charts.rows': 5 },
    });
  });

  it('omits dimensions when none survive sanitisation and logs one drop diagnostic', () => {
    const events: ObservabilityEvent[] = [];
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onLog: (record) => logs.push(record),
      logLevel: 'debug',
      dimensions: { 'nl2charts.surface': 'forged', 'otel.x': 1 },
    });
    observer.start('prompt').end();
    expect(events.every((event) => event.dimensions === undefined)).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 'warn',
      event: 'telemetry.dropped',
      attributes: { 'nl2charts.drop.kind': 'dimension', 'nl2charts.drop.count': 2, 'nl2charts.drop.reason': 'reserved' },
    });
  });

  it('strips dropped entries from a partly valid set and reports the first reason', () => {
    const events: ObservabilityEvent[] = [];
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onLog: (record) => logs.push(record),
      logLevel: 'warn',
      dimensions: { 'app.tenant': 'acme', '9bad': 'x', 'otel.x': 1 },
      limits: { dimensions: { maxKeys: 8 } },
    });
    observer.start('prompt').end();
    expect(events[0]?.dimensions).toEqual({ 'app.tenant': 'acme' });
    expect(logs[0]?.attributes).toMatchObject({ 'nl2charts.drop.count': 2, 'nl2charts.drop.reason': 'invalid-key' });
  });

  it('propagates dimensions into derived failure events', () => {
    const failures: FailureEvent[] = [];
    const observer = createObserver({
      onFailure: (failure) => failures.push(failure),
      dimensions: { 'app.tenant': 'acme' },
    });
    observer.start('guard').end({ status: 'error', errorCode: 'NL2C_E_GUARD_REJECTED', failureClass: 'guard' });
    expect(failures).toHaveLength(1);
    expect(failures[0]?.dimensions).toEqual({ 'app.tenant': 'acme' });
  });
});

describe('trace lifecycle events', () => {
  it('emits paired start and end events with duration, status, code and failure class', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event), idGenerator: sequenceGenerator() });
    observer.trace({ phase: 'start', surface: 'sql', startMs: 100, attrs: { 'nl2charts.question_chars': 12 } });
    observer.trace({
      phase: 'end',
      surface: 'sql',
      startMs: 100,
      endMs: 250,
      status: 'error',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      failureClass: 'unknown',
    });
    const [start, end] = traceEvents(events);
    expect(start).toMatchObject({ phase: 'start', surface: 'sql', startMs: 100, spanId: observer.spanId });
    expect(start?.endMs).toBeUndefined();
    expect(start?.attrs).toEqual({ 'nl2charts.question_chars': 12 });
    expect(end).toMatchObject({
      phase: 'end',
      status: 'error',
      endMs: 250,
      durationMs: 150,
      errorCode: 'NL2C_E_ENGINE_FAILED',
      failureClass: 'unknown',
    });
  });

  it('defaults end status to ok, clamps negative durations and falls back to the current clock', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event) });
    observer.trace({ phase: 'end', surface: 'provider', startMs: Date.now() + 10_000 });
    const [end] = traceEvents(events);
    expect(end?.status).toBe('ok');
    expect(end?.durationMs).toBe(0);
    expect(end?.endMs).toBeGreaterThan(0);
  });

  it('logs trace.aborted when a trace ends aborted', () => {
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onLog: (record) => logs.push(record),
      logLevel: 'warn',
    });
    observer.trace({ phase: 'end', surface: 'stream', startMs: 1, endMs: 2, status: 'aborted' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 'warn',
      event: 'trace.aborted',
      message: 'trace aborted',
      attributes: { 'nl2charts.surface': 'stream' },
    });
  });
});

describe('validation reporting', () => {
  it('reports failures with reason, truncated issues and a warning log', () => {
    const events: ObservabilityEvent[] = [];
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onLog: (record) => logs.push(record),
      logLevel: 'info',
      dimensions: { 'app.tenant': 'acme' },
    });
    const span = observer.start('generate', undefined, { attempt: 2 });
    span.validation({
      stage: 'generate',
      validator: 'llm.reply_shape',
      target: 'llm_reply',
      ok: false,
      reason: 'no-statement',
      attempt: 2,
      durationMs: 4,
      issues: Array.from({ length: MAX_VALIDATION_ISSUES + 5 }, (_, i) => ({ code: `c${i}`, severity: 'error' as const })),
    });
    const [validation] = validationEvents(events);
    expect(validation).toMatchObject({
      stage: 'generate',
      spanId: span.spanId,
      validator: 'llm.reply_shape',
      target: 'llm_reply',
      ok: false,
      reason: 'no-statement',
      attempt: 2,
      durationMs: 4,
      dimensions: { 'app.tenant': 'acme' },
    });
    expect(validation?.issues).toHaveLength(MAX_VALIDATION_ISSUES);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 'warn',
      event: 'validation.failed',
      message: 'validation failed',
      stage: 'generate',
      spanId: span.spanId,
      attributes: {
        'nl2charts.validation.validator': 'llm.reply_shape',
        'nl2charts.validation.target': 'llm_reply',
        'nl2charts.validation.reason': 'no-statement',
      },
    });
  });

  it('logs validation.warned for a passing check with warnings and emits nothing otherwise', () => {
    const logs: LogRecord[] = [];
    const observer = createObserver({ onLog: (record) => logs.push(record), logLevel: 'debug' });
    observer.validation({
      stage: 'validate',
      validator: 'semantic.model',
      target: 'semantic_model',
      ok: true,
      issues: [{ code: 'unused-dimension', path: 'dimensions.x', severity: 'warn' }],
      parentSpanId: 'c'.repeat(16),
    });
    observer.validation({ stage: 'validate', validator: 'result.schema', target: 'result', ok: true, issues: [] });
    observer.validation({
      stage: 'validate',
      validator: 'chart.ir',
      target: 'chart_ir',
      ok: true,
      issues: [{ code: 'note', severity: 'error' }],
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 'info',
      event: 'validation.warned',
      message: 'validation passed with warnings',
    });
    expect(logs[0]?.attributes).toEqual({
      'nl2charts.validation.validator': 'semantic.model',
      'nl2charts.validation.target': 'semantic_model',
    });
  });

  it('isolates a throwing event handler: the validation event still reaches the log', () => {
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onEvent: () => {
        throw new Error('handler down');
      },
      onLog: (record) => logs.push(record),
      logLevel: 'warn',
    });
    observer.validation({ stage: 'guard', validator: 'sql.guard', target: 'sql', ok: false, reason: 'write-statement' });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.event).toBe('validation.failed');
  });

  it('reports through the observer directly on the root span id unless a span is given', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event), idGenerator: sequenceGenerator() });
    observer.validation({ stage: 'execute', validator: 'result.schema', target: 'result', ok: true });
    const explicit = 'd'.repeat(16);
    observer.validation({
      stage: 'execute',
      validator: 'result.schema',
      target: 'result',
      ok: true,
      spanId: explicit,
      parentSpanId: 'e'.repeat(16),
      attrs: { 'nl2charts.rows': 3 },
    });
    const [root, child] = validationEvents(events);
    expect(root?.spanId).toBe(observer.spanId);
    expect(root?.issues).toBeUndefined();
    expect(child?.spanId).toBe(explicit);
    expect(child?.parentSpanId).toBe('e'.repeat(16));
    expect(child?.attrs).toEqual({ 'nl2charts.rows': 3 });
  });
});

describe('callback diagnostics', () => {
  it('reports a failing callback as an event plus an error log and isolates a throwing log handler', () => {
    const events: ObservabilityEvent[] = [];
    let attempts = 0;
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onLog: () => {
        attempts += 1;
        throw new Error('log sink down');
      },
      logLevel: 'error',
    });
    const span = observer.start('generate');
    const attemptBefore = attempts;
    span.end();
    const errorsAfterStage = attempts;
    observer.callbackError({
      hook: 'node.generate.end',
      errorName: 'TypeError',
      errorCode: 'NL2C_E_CONTRACT_VIOLATION',
      spanId: span.spanId,
      attrs: { 'nl2charts.callback.phase': 'end' },
    });
    expect(events.filter((event): event is CallbackErrorEvent => event.kind === 'callback')).toEqual([
      {
        kind: 'callback',
        traceId: observer.traceId,
        spanId: span.spanId,
        hook: 'node.generate.end',
        errorName: 'TypeError',
        errorCode: 'NL2C_E_CONTRACT_VIOLATION',
        timeout: false,
        attrs: { 'nl2charts.callback.phase': 'end' },
      },
    ]);
    expect(attempts).toBe(errorsAfterStage + 1);
    expect(attemptBefore).toBe(0);
  });

  it('defaults timeout to false, spanId to the root span and logs callback.timeout at warn', () => {
    const events: ObservabilityEvent[] = [];
    const logs: LogRecord[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onLog: (record) => logs.push(record),
      logLevel: 'warn',
      dimensions: { 'app.tenant': 'acme' },
    });
    observer.callbackError({ hook: 'prompt.augment', errorName: 'AbortError', timeout: true });
    observer.callbackError({ hook: 'node.plan.end', errorName: 'Error' });
    const callbacks = events.filter((event): event is CallbackErrorEvent => event.kind === 'callback');
    expect(callbacks[0]).toMatchObject({ timeout: true, spanId: observer.spanId, dimensions: { 'app.tenant': 'acme' } });
    expect(callbacks[0]?.errorCode).toBeUndefined();
    expect(callbacks[1]).toMatchObject({ timeout: false });
    expect(logs.map((record) => record.event)).toEqual(['callback.timeout', 'callback.error']);
    expect(logs[0]).toMatchObject({
      level: 'warn',
      message: 'callback timed out',
      attributes: { 'nl2charts.callback.hook': 'prompt.augment', 'nl2charts.callback.error_name': 'AbortError' },
    });
  });
});

describe('structured logs from existing events', () => {
  it('logs stage failure, llm error and transport retry/error with fixed templates', () => {
    const logs: LogRecord[] = [];
    const observer = createObserver({ onLog: (record) => logs.push(record), logLevel: 'debug' });
    const span = observer.start('generate', undefined, { attempt: 1 });
    span.end({ status: 'error', errorCode: 'NL2C_E_LLM_UNAVAILABLE', failureClass: 'unknown', terminal: false });
    span.llm({ provider: 'deepseek', model: 'deepseek-chat', status: 'error', startMs: 1, endMs: 5, chars: 0 });
    observer.transport({
      attempt: 1,
      maxAttempts: 3,
      status: 'error',
      startMs: 1,
      endMs: 4,
      httpStatus: 429,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      parentSpanId: span.spanId,
    });
    observer.transport({
      attempt: 3,
      maxAttempts: 3,
      status: 'error',
      startMs: 5,
      endMs: 9,
      errorCode: 'NL2C_E_TIMEOUT',
      retrying: false,
      terminal: true,
    });
    observer.transport({ attempt: 1, maxAttempts: 1, status: 'ok', startMs: 1, endMs: 2 });
    expect(logs.map((record) => [record.event, record.level])).toEqual([
      ['stage.failed', 'error'],
      ['llm.error', 'error'],
      ['llm.retry', 'info'],
      ['llm.error', 'error'],
    ]);
    expect(logs[0]).toMatchObject({
      message: 'stage failed',
      stage: 'generate',
      spanId: span.spanId,
      attributes: {
        'nl2charts.error_code': 'NL2C_E_LLM_UNAVAILABLE',
        'nl2charts.failure_class': 'unknown',
        'nl2charts.terminal': false,
      },
    });
    expect(logs[1]).toMatchObject({
      message: 'llm call failed',
      attributes: { 'nl2charts.llm.provider': 'deepseek', 'nl2charts.llm.model': 'deepseek-chat' },
    });
    expect(logs[1]?.attributes?.['nl2charts.error_code']).toBeUndefined();
    expect(logs[2]).toMatchObject({
      message: 'llm request retried',
      stage: 'transport',
      attributes: { 'nl2charts.transport.attempt': 1, 'nl2charts.http.status': 429 },
    });
    expect(logs[2]?.attributes?.['nl2charts.error_code']).toBeUndefined();
    expect(logs[3]).toMatchObject({
      message: 'llm call failed',
      attributes: { 'nl2charts.transport.attempt': 3, 'nl2charts.error_code': 'NL2C_E_TIMEOUT' },
    });
    expect(logs[3]?.attributes?.['nl2charts.http.status']).toBeUndefined();
  });

  it('honours the level threshold, defaults to off and forwards explicit log observations', () => {
    const logs: LogRecord[] = [];
    const quiet = createObserver({ onLog: (record) => logs.push(record) });
    quiet.start('guard').end({ status: 'error' });
    expect(logs).toEqual([]);
    expect(logs).toHaveLength(0);

    const errorsOnly = createObserver({
      onLog: (record) => logs.push(record),
      logLevel: 'error',
      dimensions: { 'app.tenant': 'acme' },
    });
    const span = errorsOnly.start('execute');
    span.log({ level: 'warn', event: 'telemetry.dropped', attributes: { 'nl2charts.drop.count': 1 } });
    span.log({ level: 'error', event: 'callback.error', attributes: { 'nl2charts.callback.hook': 'h' } });
    errorsOnly.log({ level: 'error', event: 'telemetry.dropped', spanId: 'c'.repeat(16) });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      level: 'error',
      event: 'callback.error',
      message: 'callback failed',
      traceId: errorsOnly.traceId,
      spanId: span.spanId,
      stage: 'execute',
      dimensions: { 'app.tenant': 'acme' },
      attributes: { 'nl2charts.callback.hook': 'h' },
    });
    expect(logs[1]).toMatchObject({ spanId: 'c'.repeat(16) });
    expect(logs[1]).not.toHaveProperty('stage');
    expect(logs[1]).not.toHaveProperty('attributes');
    expect(logs[1]?.message).toBe('telemetry dropped');
  });

  it('cuts off optional fields on llm and stage events when absent', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event) });
    const span = observer.start('repair');
    span.end();
    span.llm({ provider: 'p', model: 'm', status: 'ok', startMs: 1, endMs: 2, chars: 1 });
    const stageEnd = events.find((event) => event.kind === 'stage' && event.phase === 'end');
    const llm = events.find((event) => event.kind === 'llm');
    expect(stageEnd).toMatchObject({ status: 'ok', stage: 'repair' });
    expect(stageEnd).not.toHaveProperty('errorCode');
    expect(stageEnd).not.toHaveProperty('failureClass');
    expect(stageEnd).not.toHaveProperty('durationMs', undefined);
    expect(llm).toMatchObject({ images: 0, durationMs: 1, provider: 'p', model: 'm' });
    expect(llm).not.toHaveProperty('purpose');
    expect(llm).not.toHaveProperty('errorCode');
  });
});

describe('metrics collector v2', () => {
  it('counts validation checks, failures by validator/target/reason and callback errors', () => {
    const collector = createMetricsCollector();
    const observer = createObserver({ onEvent: collector.onEvent });
    const span = observer.start('generate');
    span.validation({ stage: 'generate', validator: 'llm.plan', target: 'llm_reply', ok: false, reason: 'unparseable' });
    span.validation({ stage: 'generate', validator: 'llm.plan', target: 'llm_reply', ok: true });
    span.validation({ stage: 'execute', validator: 'result.schema', target: 'result', ok: false, reason: 'schema-invalid' });
    span.end();
    observer.callbackError({ hook: 'node.generate.end', errorName: 'Error' });
    observer.callbackError({ hook: 'prompt.augment', errorName: 'AbortError', timeout: true });
    observer.callbackError({ hook: 'prompt.augment', errorName: 'AbortError', timeout: true });
    observer.trace({ phase: 'start', surface: 'ask', startMs: 1 });
    observer.trace({ phase: 'end', surface: 'ask', startMs: 1, endMs: 2 });

    const snap = collector.snapshot();
    expect(snap.validation).toEqual({
      checks: 3,
      failures: 2,
      byValidator: {
        'llm.plan': { checks: 2, failures: 1 },
        'result.schema': { checks: 1, failures: 1 },
      },
      byTarget: { llm_reply: 1, result: 1 },
      byReason: { unparseable: 1, 'schema-invalid': 1 },
    });
    expect(snap.callbacks).toEqual({
      errors: 3,
      timeouts: 2,
      byHook: { 'node.generate.end': 1, 'prompt.augment': 2 },
    });
    expect(snap.groups).toEqual([]);
    expect(snap.overflowEvents).toBe(0);
    expect(snap.traces).toBe(1);
    expect(snap.stages.generate.started).toBe(1);
  });

  it('counts a validation failure without a reason and a callback error without timeout', () => {
    const collector = createMetricsCollector();
    collector.onEvent({
      kind: 'validation',
      traceId: 't1',
      spanId: 's1',
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: false,
    });
    collector.onEvent({ kind: 'callback', traceId: 't1', hook: 'trace.start', errorName: 'Error', timeout: false });
    const snap = collector.snapshot();
    expect(snap.validation.failures).toBe(1);
    expect(snap.validation.byReason).toEqual({});
    expect(snap.callbacks).toEqual({ errors: 1, timeouts: 0, byHook: { 'trace.start': 1 } });
  });

  it('breaks down by the selected host dimension keys only', () => {
    const collector = createMetricsCollector({ dimensionKeys: ['app.Route', 'app.tenant', 'app.missing'] });
    const acme = createObserver({ onEvent: collector.onEvent, dimensions: { 'app.tenant': 'acme', 'app.route': '/ask' } });
    const globex = createObserver({ onEvent: collector.onEvent, dimensions: { 'app.tenant': 'globex' } });
    const bare = createObserver({ onEvent: collector.onEvent });
    acme.start('generate').end({ status: 'error', errorCode: 'NL2C_E_LLM_UNAVAILABLE' });
    acme.validation({ stage: 'generate', validator: 'llm.plan', target: 'llm_reply', ok: false, reason: 'empty' });
    acme.callbackError({ hook: 'node.generate.end', errorName: 'Error' });
    globex.start('generate').end();
    globex.transport({ attempt: 1, maxAttempts: 2, status: 'error', retrying: true, startMs: 1, endMs: 3, httpStatus: 503 });
    bare.start('prompt').end();

    const snap = collector.snapshot();
    expect(snap.groups.map((group) => [group.dimensions, group.events, group.stages.prompt.ok])).toEqual([
      [{ 'app.route': '/ask', 'app.tenant': 'acme' }, 4, 0],
      [{ 'app.tenant': 'globex' }, 3, 0],
      [{}, 2, 1],
    ]);
    const acmeGroup = snap.groups[0];
    expect(acmeGroup?.validation.failures).toBe(1);
    expect(acmeGroup?.callbacks.errors).toBe(1);
    expect(acmeGroup?.failures.total).toBe(1);
    expect(acmeGroup?.llm.calls).toBe(0);
    const globexGroup = snap.groups[1];
    expect(globexGroup?.transport).toMatchObject({ attempts: 1, retries: 1, errors: 1, httpStatuses: { '503': 1 } });
    // Totals still cover every event.
    expect(snap.events).toBe(9);
    expect(snap.validation.failures).toBe(1);
  });

  it('caps groups at maxGroups and counts overflow events without allocating', () => {
    const collector = createMetricsCollector({ dimensionKeys: ['app.tenant'], maxGroups: 2 });
    for (const tenant of ['a', 'b', 'c', 'c', 'd']) {
      collector.onEvent({ kind: 'callback', traceId: tenant, hook: 'h', errorName: 'Error', timeout: false, dimensions: { 'app.tenant': tenant } });
    }
    const snap = collector.snapshot();
    expect(snap.groups.map((group) => group.dimensions)).toEqual([{ 'app.tenant': 'a' }, { 'app.tenant': 'b' }]);
    expect(snap.overflowEvents).toBe(3);
    expect(snap.callbacks.errors).toBe(5);
    collector.reset();
    expect(collector.snapshot()).toMatchObject({ events: 0, groups: [], overflowEvents: 0 });
    expect(collector.snapshot().callbacks.errors).toBe(0);
  });

  it('falls back to the default group budget for invalid maxGroups values', () => {
    for (const maxGroups of [0, -2, Number.NaN]) {
      const collector = createMetricsCollector({ dimensionKeys: ['app.tenant'], maxGroups });
      collector.onEvent({ kind: 'callback', traceId: 't', hook: 'h', errorName: 'Error', timeout: false, dimensions: { 'app.tenant': 'a' } });
      expect(collector.snapshot().groups).toHaveLength(1);
      expect(collector.snapshot().overflowEvents).toBe(0);
    }
  });

  it('returns defensive copies of group dimensions and metrics', () => {
    const collector = createMetricsCollector({ dimensionKeys: ['app.tenant'] });
    const observer = createObserver({ onEvent: collector.onEvent, dimensions: { 'app.tenant': 'acme' } });
    observer.start('generate').end();
    const first = collector.snapshot();
    const group = first.groups[0] as { dimensions: Record<string, unknown>; events: number; stages: { generate: { ok: number } } };
    group.dimensions['app.tenant'] = 'mutated';
    group.stages.generate.ok = 99;
    const second = collector.snapshot();
    expect(second.groups[0]?.dimensions).toEqual({ 'app.tenant': 'acme' });
    expect(second.groups[0]?.stages.generate.ok).toBe(1);
    expect(second.groups[0]?.events).toBe(2);
  });

  it('ignores duplicate dimension keys and keeps a stable order', () => {
    const collector = createMetricsCollector({ dimensionKeys: ['app.tenant', 'App.Tenant'] });
    collector.onEvent({
      kind: 'callback',
      traceId: 't',
      hook: 'h',
      errorName: 'Error',
      timeout: false,
      dimensions: { 'app.tenant': 'acme' },
    });
    expect(collector.snapshot().groups[0]?.dimensions).toEqual({ 'app.tenant': 'acme' });
  });

  it('ignores events whose dimension value is absent from the source object', () => {
    const collector = createMetricsCollector({ dimensionKeys: ['app.tenant'] });
    collector.onEvent({
      kind: 'callback',
      traceId: 't',
      hook: 'h',
      errorName: 'Error',
      timeout: false,
      dimensions: Object.defineProperty({}, 'app.tenant', { enumerable: true, get: () => undefined }) as never,
    });
    expect(collector.snapshot().groups[0]?.dimensions).toEqual({});
  });
});
