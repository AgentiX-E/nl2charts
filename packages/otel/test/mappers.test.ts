import { describe, expect, it } from 'vitest';
import type {
  CallbackErrorEvent,
  LlmCallEvent,
  StageEvent,
  TraceEvent,
  TransportEvent,
  ValidationEvent,
} from '@agentix-e/nl2charts-spec';
import { metricPointsOf, telemetryDroppedPoint } from '../src/metrics.js';
import type { MetricMapOptions, MetricPoint } from '../src/metrics.js';
import {
  dbSystemOf,
  llmAttributesOf,
  spanDescriptorOf,
  traceFlagsFor,
  transportAttributesOf,
  validationAttributesOf,
} from '../src/trace.js';
import type { SpanDescriptorOptions } from '../src/trace.js';

const TRACE = 'a'.repeat(32);
const ROOT = '1'.repeat(16);
const STAGE = '2'.repeat(16);
const LLM = '3'.repeat(16);
const TRANSPORT = '4'.repeat(16);
const OTHER = '5'.repeat(16);

const baseOptions: SpanDescriptorOptions = {
  attributePrefix: 'nl2charts.',
  version: '1.0.0',
};

const metricOptions: MetricMapOptions = { metricDimensions: 'all' };

function traceEvent(phase: 'start' | 'end', extra: Partial<TraceEvent> = {}): TraceEvent {
  return {
    kind: 'trace',
    phase,
    traceId: TRACE,
    spanId: ROOT,
    surface: 'ask',
    startMs: 1_000,
    ...(phase === 'end' ? { endMs: 1_250, durationMs: 250, status: 'ok' as const } : {}),
    ...extra,
  };
}

function stageEvent(phase: 'start' | 'end', extra: Partial<StageEvent> = {}): StageEvent {
  return {
    kind: 'stage',
    traceId: TRACE,
    spanId: STAGE,
    stage: 'generate',
    phase,
    startMs: 2_000,
    ...(phase === 'end' ? { endMs: 2_100, durationMs: 100, status: 'ok' as const } : {}),
    ...extra,
  };
}

function llmEvent(extra: Partial<LlmCallEvent> = {}): LlmCallEvent {
  return {
    kind: 'llm',
    traceId: TRACE,
    spanId: LLM,
    parentSpanId: STAGE,
    stage: 'generate',
    purpose: 'generate',
    provider: 'deepseek',
    model: 'deepseek-chat',
    status: 'ok',
    startMs: 2_010,
    endMs: 2_090,
    durationMs: 80,
    chars: 512,
    images: 0,
    ...extra,
  };
}

function transportEvent(extra: Partial<TransportEvent> = {}): TransportEvent {
  return {
    kind: 'transport',
    traceId: TRACE,
    spanId: TRANSPORT,
    parentSpanId: STAGE,
    stage: 'transport',
    attempt: 2,
    maxAttempts: 3,
    status: 'ok',
    startMs: 2_020,
    endMs: 2_080,
    durationMs: 60,
    httpStatus: 200,
    ...extra,
  };
}

function validationEvent(extra: Partial<ValidationEvent> = {}): ValidationEvent {
  return {
    kind: 'validation',
    traceId: TRACE,
    spanId: STAGE,
    stage: 'guard',
    validator: 'sql.guard',
    target: 'sql',
    ok: true,
    ...extra,
  };
}

function callbackEvent(extra: Partial<CallbackErrorEvent> = {}): CallbackErrorEvent {
  return {
    kind: 'callback',
    traceId: TRACE,
    spanId: ROOT,
    hook: 'prompt.augment',
    errorName: 'TimeoutError',
    timeout: true,
    ...extra,
  };
}

describe('spanDescriptorOf', () => {
  it('describes root trace start and end with attributes and status', () => {
    const start = spanDescriptorOf(
      traceEvent('start', {
        parentSpanId: OTHER,
        dimensions: { 'app.tenant': 'acme' },
        attrs: { 'nl2charts.path': 'nl', 'x.null': null },
      }),
      { ...baseOptions, dimensions: { 'app.region': 'eu' } },
    );
    expect(start).toEqual({
      action: 'start',
      role: 'root',
      traceId: TRACE,
      spanId: ROOT,
      parentSpanId: OTHER,
      name: 'nl2charts.ask',
      kind: 0,
      startMs: 1_000,
      attributes: {
        'app.region': 'eu',
        'app.tenant': 'acme',
        'nl2charts.path': 'nl',
        'nl2charts.surface': 'ask',
        'nl2charts.trace.id': TRACE,
        'nl2charts.span.id': ROOT,
        'nl2charts.version': '1.0.0',
      },
    });

    const end = spanDescriptorOf(
      traceEvent('end', {
        status: 'refused',
        errorCode: 'NL2C_E_GUARD_REJECTED',
        failureClass: 'guard',
        attrs: { 'nl2charts.path': 'nl' },
      }),
      baseOptions,
    );
    expect(end).toMatchObject({ action: 'end', role: 'root', endMs: 1_250, statusCode: 2 });
    expect(end?.attributes).toMatchObject({
      'nl2charts.status': 'refused',
      'nl2charts.failure_class': 'guard',
      'nl2charts.error_code': 'NL2C_E_GUARD_REJECTED',
      'error.type': 'NL2C_E_GUARD_REJECTED',
      'nl2charts.path': 'nl',
    });

    const ok = spanDescriptorOf(traceEvent('end'), baseOptions);
    expect(ok?.attributes).toMatchObject({ 'nl2charts.status': 'ok' });
    expect(ok?.attributes).not.toHaveProperty('error.type');
  });

  it('uses the configured SpanKind for the root and rewritten attribute prefix', () => {
    const descriptor = spanDescriptorOf(traceEvent('start'), {
      ...baseOptions,
      attributePrefix: 'gold.',
      spanKind: { ask: 1 },
    });
    expect(descriptor).toMatchObject({ kind: 1, name: 'nl2charts.ask' });
    expect(descriptor?.attributes).toMatchObject({
      'gold.surface': 'ask',
      'gold.trace.id': TRACE,
      'gold.span.id': ROOT,
      'gold.version': '1.0.0',
    });
    expect(descriptor?.attributes).not.toHaveProperty('nl2charts.surface');
  });

  it('describes stage spans including failure attributes and db conventions on execute', () => {
    const start = spanDescriptorOf(
      stageEvent('start', {
        attempt: 1,
        attrs: { 'nl2charts.attempt': 1 },
        dimensions: { 'app.tenant': 'acme' },
      }),
      baseOptions,
    );
    expect(start).toEqual({
      action: 'start',
      role: 'stage',
      traceId: TRACE,
      spanId: STAGE,
      name: 'nl2charts.stage.generate',
      kind: 0,
      startMs: 2_000,
      attributes: {
        'app.tenant': 'acme',
        'nl2charts.attempt': 1,
        'nl2charts.stage': 'generate',
        'nl2charts.span.id': STAGE,
      },
    });

    const errorEnd = spanDescriptorOf(
      stageEvent('end', {
        status: 'error',
        errorCode: 'NL2C_E_LLM_INVALID_RESPONSE',
        failureClass: 'syntax',
        terminal: false,
      }),
      baseOptions,
    );
    expect(errorEnd).toMatchObject({ action: 'end', statusCode: 2 });
    expect(errorEnd?.attributes).toMatchObject({
      'nl2charts.stage': 'generate',
      'nl2charts.status': 'error',
      'nl2charts.failure_class': 'syntax',
      'nl2charts.error_code': 'NL2C_E_LLM_INVALID_RESPONSE',
      'nl2charts.terminal': false,
      'error.type': 'NL2C_E_LLM_INVALID_RESPONSE',
    });

    const skipped = spanDescriptorOf(stageEvent('end', { status: 'skipped' }), baseOptions);
    expect(skipped).toMatchObject({ statusCode: 1 });

    const execute = spanDescriptorOf(
      stageEvent('end', {
        stage: 'execute',
        status: 'error',
        attrs: {
          'nl2charts.engine': 'sqlite',
          'nl2charts.dialect': 'sqlite',
          'nl2charts.path': 'sql',
          'nl2charts.rows': 12,
        },
      }),
      baseOptions,
    );
    expect(execute?.attributes).toMatchObject({
      'db.system': 'sqlite',
      'db.operation.name': 'query',
      'nl2charts.engine': 'sqlite',
      'nl2charts.rows': 12,
      'nl2charts.status': 'error',
      'error.type': 'error',
    });
  });

  it('describes llm and transport single-record spans', () => {
    const llm = spanDescriptorOf(llmEvent(), baseOptions);
    expect(llm).toMatchObject({
      action: 'record',
      role: 'llm',
      name: 'nl2charts.llm.generate',
      kind: 2,
      traceId: TRACE,
      spanId: LLM,
      parentSpanId: STAGE,
      startMs: 2_010,
      endMs: 2_090,
      statusCode: 1,
    });

    const transport = spanDescriptorOf(transportEvent(), baseOptions);
    expect(transport).toMatchObject({
      action: 'record',
      role: 'transport',
      name: 'nl2charts.transport',
      kind: 2,
      statusCode: 1,
    });

    expect(spanDescriptorOf(validationEvent(), baseOptions)).toBeUndefined();
    expect(spanDescriptorOf(callbackEvent(), baseOptions)).toBeUndefined();
  });
});

describe('span attribute mappers', () => {
  it('maps GenAI usage and errors for llm events', () => {
    const attrs = llmAttributesOf(
      llmEvent({
        purpose: undefined,
        attempt: 2,
        finishReason: 'stop',
        usage: { promptTokens: 120, completionTokens: 30, cachedPromptTokens: 100, reasoningTokens: 7 },
        attrs: { 'nl2charts.reply.chars': 512 },
        dimensions: { 'app.tenant': 'acme' },
      }),
      baseOptions,
    );
    expect(attrs).toMatchObject({
      'app.tenant': 'acme',
      'gen_ai.system': 'deepseek',
      'gen_ai.request.model': 'deepseek-chat',
      'gen_ai.operation.name': 'chat',
      'gen_ai.usage.input_tokens': 120,
      'gen_ai.usage.output_tokens': 30,
      'gen_ai.usage.cache_read.input_tokens': 100,
      'gen_ai.usage.reasoning_tokens': 7,
      'gen_ai.response.finish_reasons': ['stop'],
      'nl2charts.stage': 'generate',
      'nl2charts.span.id': LLM,
      'nl2charts.status': 'ok',
      'nl2charts.chars': 512,
      'nl2charts.images': 0,
      'nl2charts.attempt': 2,
      'nl2charts.reply.chars': 512,
    });
    expect(attrs).not.toHaveProperty('nl2charts.purpose');
    expect(attrs).not.toHaveProperty('error.type');

    const failed = llmAttributesOf(llmEvent({ status: 'error', errorCode: 'NL2C_E_TIMEOUT' }), baseOptions);
    expect(failed).toMatchObject({
      'nl2charts.status': 'error',
      'nl2charts.error_code': 'NL2C_E_TIMEOUT',
      'error.type': 'NL2C_E_TIMEOUT',
    });
    const failedNoCode = llmAttributesOf(llmEvent({ status: 'error' }), baseOptions);
    expect(failedNoCode).toMatchObject({ 'error.type': 'error' });
  });

  it('maps HTTP conventions and errors for transport events', () => {
    const attrs = transportAttributesOf(
      transportEvent({
        attempt: 1,
        retrying: true,
        terminal: false,
        attrs: { 'nl2charts.transport.bytes': 256, serverAddress: 'api.example' },
      }),
      baseOptions,
    );
    expect(attrs).toMatchObject({
      'http.request.method': 'POST',
      'http.response.status_code': 200,
      'http.request.resend_count': 0,
      'nl2charts.attempt': 1,
      'nl2charts.max_attempts': 3,
      'nl2charts.status': 'ok',
      'nl2charts.retrying': true,
      'nl2charts.terminal': false,
      'nl2charts.span.id': TRANSPORT,
      'nl2charts.transport.bytes': 256,
    });
    expect(attrs).not.toHaveProperty('server.address');

    const explicit = transportAttributesOf(
      transportEvent({
        status: 'error',
        httpStatus: 503,
        attrs: { 'http.request.method': 'PUT', 'server.address': 'api.example' },
      }),
      baseOptions,
    );
    expect(explicit).toMatchObject({
      'http.request.method': 'PUT',
      'server.address': 'api.example',
      'http.response.status_code': 503,
      'error.type': 'http_503',
    });

    const coded = transportAttributesOf(
      transportEvent({ status: 'error', errorCode: 'NL2C_E_TIMEOUT', httpStatus: undefined }),
      baseOptions,
    );
    expect(coded).toMatchObject({ 'nl2charts.error_code': 'NL2C_E_TIMEOUT', 'error.type': 'NL2C_E_TIMEOUT' });
    expect(coded).not.toHaveProperty('http.response.status_code');
    expect(coded['http.request.resend_count']).toBe(1);
  });

  it('maps validation span events', () => {
    const attrs = validationAttributesOf(
      validationEvent({
        ok: false,
        reason: 'write-statement',
        attempt: 2,
        issues: [
          { code: 'write-statement', severity: 'error' },
          { code: 'extra', path: '$.sql', severity: 'warn' },
        ],
        dimensions: { 'app.tenant': 'acme' },
      }),
      baseOptions,
    );
    expect(attrs).toMatchObject({
      'app.tenant': 'acme',
      'nl2charts.validation.validator': 'sql.guard',
      'nl2charts.validation.target': 'sql',
      'nl2charts.validation.ok': false,
      'nl2charts.stage': 'guard',
      'nl2charts.validation.reason': 'write-statement',
      'nl2charts.validation.issue_count': 2,
      'nl2charts.validation.issue_codes': ['write-statement', 'extra'],
      'nl2charts.validation.attempt': 2,
    });
    const minimal = validationAttributesOf(validationEvent(), baseOptions);
    expect(minimal).not.toHaveProperty('nl2charts.validation.reason');
    expect(minimal).not.toHaveProperty('nl2charts.validation.issue_count');
  });

  it('maps db systems and resolves trace flags from inbound context', () => {
    expect(dbSystemOf('sqlite', 'sqlite')).toBe('sqlite');
    expect(dbSystemOf('postgres', 'postgresql')).toBe('postgresql');
    expect(dbSystemOf('mystery', 'sqlite')).toBe('sqlite');
    expect(dbSystemOf('mystery', 'mystery')).toBeUndefined();
    expect(dbSystemOf(undefined, undefined)).toBeUndefined();

    expect(traceFlagsFor(TRACE, undefined)).toBe(1);
    expect(traceFlagsFor(TRACE, { traceparent: `00-${TRACE}-${OTHER}-00` })).toBe(0);
    expect(traceFlagsFor(TRACE, { traceparent: `00-${TRACE}-${OTHER}-01` })).toBe(1);
    expect(traceFlagsFor(TRACE, { traceparent: `00-${'b'.repeat(32)}-${OTHER}-00` })).toBe(1);
    expect(traceFlagsFor(TRACE, { traceparent: 'garbage' })).toBe(1);
  });
});

describe('metricPointsOf', () => {
  const namesAndValues = (points: readonly MetricPoint[]): [string, number][] =>
    points.map((point) => [point.name, point.value]);

  it('emits request counters, duration and active gauge', () => {
    expect(metricPointsOf(traceEvent('start'), metricOptions)).toEqual([
      { name: 'nl2charts.requests.active', value: 1, attributes: { surface: 'ask' } },
    ]);

    const end = metricPointsOf(
      traceEvent('end', { status: 'error', durationMs: 250, dimensions: { 'app.tenant': 'acme', 'app.user': 'u1' } }),
      { metricDimensions: ['app.tenant'] },
    );
    expect(namesAndValues(end)).toEqual([
      ['nl2charts.requests', 1],
      ['nl2charts.request.duration', 250],
      ['nl2charts.requests.active', -1],
    ]);
    expect(end[0]?.attributes).toEqual({ 'app.tenant': 'acme', surface: 'ask', status: 'error' });
    expect(end[1]?.attributes).toEqual({ surface: 'ask', status: 'error' });
    expect(end[2]?.attributes).toEqual({ surface: 'ask' });

    const fallbackDuration = metricPointsOf(traceEvent('end', { durationMs: undefined }), {
      metricDimensions: [],
      dimensions: { 'app.tenant': 'acme' },
    });
    expect(fallbackDuration[1]?.value).toBe(250);
    expect(fallbackDuration[0]?.attributes).toEqual({ surface: 'ask', status: 'ok' });
  });

  it('emits stage duration, failures and executed row counts', () => {
    expect(metricPointsOf(stageEvent('start'), metricOptions)).toEqual([]);

    const ok = metricPointsOf(stageEvent('end'), metricOptions);
    expect(ok).toEqual([
      { name: 'nl2charts.stage.duration', value: 100, attributes: { stage: 'generate', status: 'ok' } },
    ]);

    const failure = metricPointsOf(
      stageEvent('end', {
        status: 'error',
        failureClass: 'syntax',
        errorCode: 'NL2C_E_LLM_INVALID_RESPONSE',
        durationMs: undefined,
        attrs: { 'nl2charts.rows': 9, 'nl2charts.engine': 'sqlite', 'nl2charts.dialect': 'sqlite', 'nl2charts.truncated': true },
        stage: 'execute',
      }),
      metricOptions,
    );
    expect(namesAndValues(failure)).toEqual([
      ['nl2charts.stage.duration', 100],
      ['nl2charts.stage.failures', 1],
      ['nl2charts.rows.returned', 9],
    ]);
    expect(failure[1]?.attributes).toEqual({
      stage: 'execute',
      failure_class: 'syntax',
      error_code: 'NL2C_E_LLM_INVALID_RESPONSE',
      terminal: true,
    });
    expect(failure[2]?.attributes).toEqual({ engine: 'sqlite', dialect: 'sqlite', truncated: true });

    const defaults = metricPointsOf(stageEvent('end', { status: 'error', stage: 'execute' }), metricOptions);
    expect(defaults[1]?.attributes).toEqual({
      stage: 'execute',
      failure_class: 'unknown',
      error_code: 'unknown',
      terminal: true,
    });
    const pipelineRows = metricPointsOf(
      stageEvent('end', { stage: 'execute', attrs: { 'nl2charts.rows': -3 } }),
      metricOptions,
    );
    expect(pipelineRows[1]).toEqual({ name: 'nl2charts.rows.returned', value: 0, attributes: {} });
    const ignoredRows = metricPointsOf(
      stageEvent('end', { stage: 'execute', attrs: { 'nl2charts.rows': Number.NaN } }),
      metricOptions,
    );
    expect(ignoredRows).toHaveLength(1);
  });

  it('emits llm calls, duration, tokens and errors', () => {
    const ok = metricPointsOf(
      llmEvent({
        purpose: undefined,
        finishReason: 'stop',
        usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0, reasoningTokens: 5 },
      }),
      metricOptions,
    );
    expect(namesAndValues(ok)).toEqual([
      ['nl2charts.llm.calls', 1],
      ['nl2charts.llm.duration', 80],
      ['nl2charts.llm.tokens', 100],
      ['nl2charts.llm.tokens', 20],
      ['nl2charts.llm.tokens', 5],
    ]);
    expect(ok[0]?.attributes).toEqual({
      purpose: 'unspecified',
      provider: 'deepseek',
      model: 'deepseek-chat',
      status: 'ok',
    });
    expect(ok[2]?.attributes).toEqual({
      purpose: 'unspecified',
      provider: 'deepseek',
      model: 'deepseek-chat',
      token_type: 'prompt',
    });

    const noUsage = metricPointsOf(llmEvent({ purpose: 'plan' }), metricOptions);
    expect(noUsage.map((point) => point.name)).toEqual(['nl2charts.llm.calls', 'nl2charts.llm.duration']);
    expect(noUsage[0]?.attributes).toMatchObject({ purpose: 'plan' });

    const errors = metricPointsOf(llmEvent({ status: 'error', errorCode: 'NL2C_E_LLM_UNAVAILABLE' }), metricOptions);
    const last = errors[errors.length - 1];
    expect(last).toEqual({
      name: 'nl2charts.llm.errors',
      value: 1,
      attributes: {
        purpose: 'generate',
        provider: 'deepseek',
        model: 'deepseek-chat',
        error_code: 'NL2C_E_LLM_UNAVAILABLE',
      },
    });
    const noCode = metricPointsOf(llmEvent({ status: 'error' }), metricOptions);
    expect(noCode[noCode.length - 1]?.attributes).toMatchObject({ error_code: 'unknown' });
    const invalidTokens = metricPointsOf(
      llmEvent({ usage: { promptTokens: Number.NaN, completionTokens: -1, cachedPromptTokens: 50 } }),
      metricOptions,
    );
    expect(invalidTokens.map((point) => point.value)).toEqual([1, 80, 50]);
  });

  it('emits transport attempts and duration', () => {
    const points = metricPointsOf(transportEvent(), metricOptions);
    expect(points).toEqual([
      {
        name: 'nl2charts.transport.attempts',
        value: 1,
        attributes: { status: 'ok', http_status: 200, retrying: false, max_attempts: 3 },
      },
      {
        name: 'nl2charts.transport.duration',
        value: 60,
        attributes: { status: 'ok', http_status: 200 },
      },
    ]);
    const failed = metricPointsOf(
      transportEvent({ status: 'error', httpStatus: undefined, retrying: true, durationMs: undefined }),
      metricOptions,
    );
    expect(failed[0]?.attributes).toEqual({ status: 'error', retrying: true, max_attempts: 3 });
    expect(failed[1]?.attributes).toEqual({ status: 'error' });
    expect(failed[1]?.value).toBe(60);
  });

  it('emits validation checks/failures and callback errors with dimension filtering', () => {
    const pass = metricPointsOf(validationEvent({ dimensions: { 'app.tenant': 'acme', secret: 'x' } }), {
      metricDimensions: ['app.tenant'],
    });
    expect(pass).toEqual([
      {
        name: 'nl2charts.validation.checks',
        value: 1,
        attributes: { 'app.tenant': 'acme', validator: 'sql.guard', target: 'sql', outcome: 'pass', stage: 'guard' },
      },
    ]);
    const fail = metricPointsOf(
      validationEvent({
        ok: false,
        reason: 'write-statement',
        stage: 'validate',
        dimensions: { 'app.tenant': 'acme' },
      }),
      metricOptions,
    );
    expect(namesAndValues(fail)).toEqual([
      ['nl2charts.validation.checks', 1],
      ['nl2charts.validation.failures', 1],
    ]);
    expect(fail[1]?.attributes).toEqual({
      'app.tenant': 'acme',
      validator: 'sql.guard',
      target: 'sql',
      reason: 'write-statement',
      stage: 'validate',
    });
    const failDefault = metricPointsOf(validationEvent({ ok: false, reason: undefined }), metricOptions);
    expect(failDefault[1]?.attributes).toMatchObject({ reason: 'unspecified' });

    const callback = metricPointsOf(
      callbackEvent({ dimensions: { 'app.tenant': 'acme' }, hook: 'repair.hint', errorName: 'TypeError', timeout: false }),
      metricOptions,
    );
    expect(callback).toEqual([
      {
        name: 'nl2charts.callback.errors',
        value: 1,
        attributes: { 'app.tenant': 'acme', hook: 'repair.hint', error_name: 'TypeError', timeout: false },
      },
    ]);
  });

  it('normalises dropped telemetry points', () => {
    expect(telemetryDroppedPoint('dimension', 3)).toEqual({
      name: 'nl2charts.telemetry.dropped',
      value: 3,
      attributes: { kind: 'dimension' },
    });
    expect(telemetryDroppedPoint('trace_context', 1)).toEqual({
      name: 'nl2charts.telemetry.dropped',
      value: 1,
      attributes: { kind: 'trace_context' },
    });
    expect(telemetryDroppedPoint(undefined, undefined)).toEqual({
      name: 'nl2charts.telemetry.dropped',
      value: 1,
      attributes: { kind: 'dimension' },
    });
    expect(telemetryDroppedPoint('trace_context', -2).value).toBe(1);
  });

describe('span descriptor edge branches', () => {
  it('falls back to defaults for missing optional event fields', () => {
    const rootEnd = spanDescriptorOf(
      { kind: 'trace', phase: 'end', traceId: TRACE, spanId: ROOT, surface: 'sql', startMs: 500 },
      baseOptions,
    );
    expect(rootEnd).toMatchObject({ action: 'end', endMs: 500, statusCode: 1 });
    expect(rootEnd?.attributes).toMatchObject({ 'nl2charts.surface': 'sql', 'nl2charts.status': 'ok' });

    const rootFailureNoCode = spanDescriptorOf(
      { kind: 'trace', phase: 'end', traceId: TRACE, spanId: ROOT, surface: 'sql', startMs: 500, endMs: 600, status: 'error', failureClass: 'syntax' },
      baseOptions,
    );
    expect(rootFailureNoCode?.attributes).toMatchObject({ 'error.type': 'syntax', 'nl2charts.failure_class': 'syntax' });
    const rootAbortedPlain = spanDescriptorOf(
      { kind: 'trace', phase: 'end', traceId: TRACE, spanId: ROOT, surface: 'sql', startMs: 500, endMs: 600, status: 'aborted' },
      baseOptions,
    );
    expect(rootAbortedPlain?.attributes).toMatchObject({ 'error.type': 'aborted' });

    const stageStartWithParent = spanDescriptorOf(
      { kind: 'stage', traceId: TRACE, spanId: STAGE, parentSpanId: ROOT, stage: 'plan', phase: 'start', startMs: 600 },
      baseOptions,
    );
    expect(stageStartWithParent).toMatchObject({ parentSpanId: ROOT });

    const stageEndDefaults = spanDescriptorOf(
      { kind: 'stage', traceId: TRACE, spanId: STAGE, stage: 'plan', phase: 'end', startMs: 600 },
      baseOptions,
    );
    expect(stageEndDefaults).toMatchObject({ endMs: 600, statusCode: 1 });
    expect(stageEndDefaults?.attributes).toMatchObject({ 'nl2charts.stage': 'plan', 'nl2charts.status': 'ok' });

    const llmDefaults = spanDescriptorOf(
      { kind: 'llm', traceId: TRACE, spanId: LLM, stage: 'generate', provider: 'p', model: 'm', status: 'error', startMs: 1, endMs: 2, durationMs: 1, chars: 0, images: 0 },
      baseOptions,
    );
    expect(llmDefaults).toMatchObject({ name: 'nl2charts.llm.call', statusCode: 2 });
    expect(llmDefaults).not.toHaveProperty('parentSpanId');

    const transportDefaults = spanDescriptorOf(
      { kind: 'transport', traceId: TRACE, spanId: TRANSPORT, stage: 'transport', attempt: 1, maxAttempts: 1, status: 'error', startMs: 1, endMs: 2, durationMs: 1 },
      baseOptions,
    );
    expect(transportDefaults).toMatchObject({ statusCode: 2 });
    expect(transportDefaults?.attributes).toMatchObject({ 'error.type': 'error' });
    expect(transportDefaults).not.toHaveProperty('parentSpanId');

    expect(dbSystemOf('sqlite', undefined)).toBe('sqlite');
    expect(dbSystemOf('pg', undefined)).toBe('postgresql');
  });

  it('covers metric fallbacks for missing status, end time and non-finite durations', () => {
    const traceNoStatus = metricPointsOf(
      { kind: 'trace', phase: 'end', traceId: TRACE, spanId: ROOT, surface: 'ask', startMs: 100 },
      metricOptions,
    );
    expect(traceNoStatus[0]?.attributes).toMatchObject({ status: 'ok' });
    expect(traceNoStatus[1]?.value).toBe(0);
    const nonFinite = metricPointsOf(
      { kind: 'trace', phase: 'end', traceId: TRACE, spanId: ROOT, surface: 'ask', startMs: 100, endMs: Number.NaN, durationMs: Number.NaN },
      metricOptions,
    );
    expect(nonFinite[1]?.value).toBe(0);

    const stageNoStatus = metricPointsOf(
      { kind: 'stage', traceId: TRACE, spanId: STAGE, stage: 'generate', phase: 'end', startMs: 100 },
      metricOptions,
    );
    expect(stageNoStatus[0]).toMatchObject({ name: 'nl2charts.stage.duration', value: 0, attributes: { stage: 'generate', status: 'ok' } });

    const undefinedDimension = metricPointsOf(
      { kind: 'trace', phase: 'end', traceId: TRACE, spanId: ROOT, surface: 'ask', startMs: 1, endMs: 2, status: 'ok', dimensions: { 'app.a': undefined } as unknown as Record<string, string> },
      metricOptions,
    );
    expect(undefinedDimension[0]?.attributes).not.toHaveProperty('app.a');
  });
});
});
