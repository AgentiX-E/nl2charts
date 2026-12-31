import { afterEach, describe, expect, it } from 'vitest';
import {
  SpanKind,
  SpanStatusCode,
  logs as apiLogs,
  trace as otelTrace,
} from '@opentelemetry/api';
import { createCallbackRuntime } from '@agentix-e/nl2charts-spec';
import type {
  LlmCallEvent,
  LogRecord,
  StageEvent,
  TraceEvent,
  TransportEvent,
  ValidationEvent,
} from '@agentix-e/nl2charts-spec';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, AlwaysOffSampler } from '@opentelemetry/sdk-trace-base';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { createOtelTelemetry } from '../src/index.js';
import type { OtelLoggerLike, OtelLogEmitRecord, OtelTelemetry, OtelTelemetryOptions } from '../src/index.js';

const TRACE = 'a'.repeat(32);
const INBOUND = '9'.repeat(16);
const ROOT = '1'.repeat(16);
const STAGE = '2'.repeat(16);
const LLM = '3'.repeat(16);
const TRANSPORT = '4'.repeat(16);

interface MetricSample {
  readonly name: string;
  readonly value: number;
  readonly attributes: Record<string, string | number | boolean>;
}

interface MetricExportBatch {
  readonly scopeMetrics: readonly {
    readonly metrics: readonly {
      readonly descriptor: {
        readonly name: string;
        readonly type: string;
        readonly unit: string;
        readonly advice?: { readonly explicitBucketBoundaries?: readonly number[] };
      };
      readonly dataPoints: readonly {
        readonly attributes: Record<string, string | number | boolean>;
        readonly value: number | { readonly sum: number; readonly count: number; readonly buckets?: { readonly boundaries: readonly number[] } };
      }[];
    }[];
  }[];
}

function hrToMs(hr: readonly [number, number]): number {
  return hr[0] * 1000 + hr[1] / 1_000_000;
}

interface Harness {
  readonly telemetry: OtelTelemetry;
  readonly spans: InMemorySpanExporter;
  readonly metrics: InMemoryMetricExporter;
  readonly logs: OtelLogEmitRecord[];
  readonly logger: OtelLoggerLike;
  readonly spanProvider: BasicTracerProvider;
  readonly meterProvider: MeterProvider;
  readonly metricBatches: () => readonly MetricExportBatch[];
  readonly flushMetrics: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) await harness.close();
  }
});

function createHarness(
  overrides: Partial<OtelTelemetryOptions> = {},
  providedProvider?: BasicTracerProvider,
  withLogger = true,
): Harness {
  const spans = new InMemorySpanExporter();
  const spanProvider =
    providedProvider ??
    new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(spans)],
    });
  const tracer = spanProvider.getTracer('test-tracer', '1.0.0');
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const metricReader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
  const meterProvider = new MeterProvider({ readers: [metricReader] });
  const meter = meterProvider.getMeter('test-meter', '1.0.0');
  const logs: OtelLogEmitRecord[] = [];
  const logger: OtelLoggerLike = { emit: (record) => logs.push(record) };
  const telemetry = createOtelTelemetry({
    tracer,
    meter,
    ...(withLogger ? { logger } : {}),
    ...overrides,
  });
  const harness: Harness = {
    telemetry,
    spans,
    metrics: metricExporter,
    logs,
    logger,
    spanProvider,
    meterProvider,
    metricBatches: () => metricExporter.getMetrics() as unknown as readonly MetricExportBatch[],
    flushMetrics: async () => {
      await meterProvider.forceFlush();
    },
    close: async () => {
      await spanProvider.shutdown();
      await meterProvider.shutdown();
    },
  };
  harnesses.push(harness);
  return harness;
}

function metricsOf(harness: Harness, name?: string): MetricSample[] {
  const out: MetricSample[] = [];
  for (const batch of harness.metricBatches()) {
    for (const scope of batch.scopeMetrics) {
      for (const metric of scope.metrics) {
        if (name !== undefined && metric.descriptor.name !== name) continue;
        for (const point of metric.dataPoints) {
          const value =
            typeof point.value === 'number'
              ? point.value
              : typeof point.value === 'object' && point.value !== null && 'sum' in point.value
                ? point.value.sum
                : 0;
          out.push({ name: metric.descriptor.name, value, attributes: point.attributes });
        }
      }
    }
  }
  return out;
}

function traceStart(extra: Partial<TraceEvent> = {}): TraceEvent {
  return { kind: 'trace', phase: 'start', traceId: TRACE, spanId: ROOT, surface: 'ask', startMs: 1_000, ...extra };
}

function traceEnd(extra: Partial<TraceEvent> = {}): TraceEvent {
  return {
    kind: 'trace',
    phase: 'end',
    traceId: TRACE,
    spanId: ROOT,
    surface: 'ask',
    startMs: 1_000,
    endMs: 1_300,
    durationMs: 300,
    status: 'error',
    errorCode: 'NL2C_E_GUARD_REJECTED',
    failureClass: 'guard',
    ...extra,
  };
}

function stageStart(extra: Partial<StageEvent> = {}): StageEvent {
  return {
    kind: 'stage',
    traceId: TRACE,
    spanId: STAGE,
    stage: 'generate',
    phase: 'start',
    startMs: 1_100,
    ...extra,
  };
}

function stageEnd(extra: Partial<StageEvent> = {}): StageEvent {
  return {
    kind: 'stage',
    traceId: TRACE,
    spanId: STAGE,
    stage: 'generate',
    phase: 'end',
    startMs: 1_100,
    endMs: 1_200,
    durationMs: 100,
    status: 'error',
    errorCode: 'NL2C_E_LLM_INVALID_RESPONSE',
    failureClass: 'syntax',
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
    startMs: 1_110,
    endMs: 1_150,
    durationMs: 40,
    chars: 321,
    images: 0,
    finishReason: 'stop',
    usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 40, reasoningTokens: 5 },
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
    attempt: 1,
    maxAttempts: 3,
    status: 'ok',
    startMs: 1_120,
    endMs: 1_140,
    durationMs: 20,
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
    ok: false,
    reason: 'write-statement',
    issues: [{ code: 'write-statement', severity: 'error' }],
    ...extra,
  };
}

function emit(telemetry: OtelTelemetry, ...events: Parameters<NonNullable<OtelTelemetry['observability']['onEvent']>>[0][]): void {
  const handler = telemetry.observability.onEvent;
  if (handler === undefined) throw new Error('missing onEvent');
  for (const event of events) handler(event);
}

function emitLog(telemetry: OtelTelemetry, record: LogRecord): void {
  const handler = telemetry.observability.onLog;
  if (handler === undefined) throw new Error('missing onLog');
  handler(record);
}

function logRecord(extra: Partial<LogRecord> = {}): LogRecord {
  return {
    timestampMs: 1_700_000_000_000,
    level: 'warn',
    event: 'validation.failed',
    message: 'validation failed',
    traceId: TRACE,
    spanId: STAGE,
    stage: 'guard',
    dimensions: { 'app.tenant': 'acme' },
    attributes: {
      'nl2charts.validation.validator': 'sql.guard',
      'nl2charts.validation.target': 'sql',
      'nl2charts.validation.reason': 'write-statement',
    },
    ...extra,
  };
}

describe('real SDK trace export', () => {
  it('exports root, stage, llm and transport spans with matching trace id, hierarchy and attributes', () => {
    const harness = createHarness({ dimensions: { 'app.tenant': 'acme' } });
    emit(
      harness.telemetry,
      traceStart(),
      stageStart(),
      llmEvent(),
      transportEvent(),
      validationEvent(),
      stageEnd(),
      traceEnd(),
    );
    const spans = harness.spans.getFinishedSpans();
    expect(spans).toHaveLength(4);
    const root = spans.find((span) => span.name === 'nl2charts.ask');
    const stage = spans.find((span) => span.name === 'nl2charts.stage.generate');
    const llm = spans.find((span) => span.name === 'nl2charts.llm.generate');
    const transport = spans.find((span) => span.name === 'nl2charts.transport');
    if (root === undefined || stage === undefined || llm === undefined || transport === undefined) {
      throw new Error('missing span');
    }
    const rootId = root.spanContext().spanId;
    const stageId = stage.spanContext().spanId;

    expect(root.spanContext().traceId).toBe(TRACE);
    expect(stage.spanContext().traceId).toBe(TRACE);
    expect(llm.spanContext().traceId).toBe(TRACE);
    expect(transport.spanContext().traceId).toBe(TRACE);

    expect(root.kind).toBe(SpanKind.INTERNAL);
    expect(root.attributes).toMatchObject({
      'nl2charts.surface': 'ask',
      'nl2charts.trace.id': TRACE,
      'nl2charts.span.id': ROOT,
      'nl2charts.version': '1.1.1',
      'nl2charts.status': 'error',
      'nl2charts.error_code': 'NL2C_E_GUARD_REJECTED',
      'nl2charts.failure_class': 'guard',
      'error.type': 'NL2C_E_GUARD_REJECTED',
      'app.tenant': 'acme',
    });
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(hrToMs(root.startTime)).toBe(1_000);
    expect(hrToMs(root.endTime)).toBe(1_300);

    expect(stage.parentSpanContext?.spanId).toBe(rootId);
    expect(stage.attributes).toMatchObject({
      'nl2charts.stage': 'generate',
      'nl2charts.status': 'error',
      'nl2charts.failure_class': 'syntax',
      'nl2charts.error_code': 'NL2C_E_LLM_INVALID_RESPONSE',
      'error.type': 'NL2C_E_LLM_INVALID_RESPONSE',
      'nl2charts.span.id': STAGE,
    });
    expect(stage.status.code).toBe(SpanStatusCode.ERROR);
    const validation = stage.events.find((event) => event.name === 'validation');
    expect(validation).toBeDefined();
    expect(validation?.attributes).toMatchObject({
      'nl2charts.validation.validator': 'sql.guard',
      'nl2charts.validation.target': 'sql',
      'nl2charts.validation.ok': false,
      'nl2charts.validation.reason': 'write-statement',
      'nl2charts.validation.issue_count': 1,
      'nl2charts.validation.issue_codes': ['write-statement'],
      'nl2charts.stage': 'guard',
    });

    expect(llm.kind).toBe(SpanKind.CLIENT);
    expect(llm.parentSpanContext?.spanId).toBe(stageId);
    expect(llm.attributes).toMatchObject({
      'gen_ai.system': 'deepseek',
      'gen_ai.request.model': 'deepseek-chat',
      'gen_ai.operation.name': 'chat',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.cache_read.input_tokens': 40,
      'gen_ai.usage.reasoning_tokens': 5,
      'gen_ai.response.finish_reasons': ['stop'],
      'nl2charts.purpose': 'generate',
      'nl2charts.span.id': LLM,
    });
    expect(llm.status.code).toBe(SpanStatusCode.OK);
    expect(hrToMs(llm.startTime)).toBe(1_110);
    expect(hrToMs(llm.endTime)).toBe(1_150);

    expect(transport.kind).toBe(SpanKind.CLIENT);
    expect(transport.parentSpanContext?.spanId).toBe(stageId);
    expect(transport.attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.response.status_code': 200,
      'http.request.resend_count': 0,
      'nl2charts.attempt': 1,
      'nl2charts.max_attempts': 3,
      'nl2charts.span.id': TRANSPORT,
    });
    expect(hrToMs(transport.startTime)).toBe(1_120);
    expect(hrToMs(transport.endTime)).toBe(1_140);

    expect(harness.telemetry.diagnostics()).toMatchObject({
      activeTraces: 0,
      activeSpans: 0,
      cachedSpanContexts: 0,
    });
  });

  it('inherits an inbound traceparent parent and exports a matching trace id from the runtime', () => {
    const harness = createHarness();
    emit(
      harness.telemetry,
      traceStart({ parentSpanId: INBOUND }),
      stageStart(),
      stageEnd({ status: 'ok', errorCode: undefined, failureClass: undefined }),
      traceEnd({ status: 'ok', errorCode: undefined, failureClass: undefined }),
    );
    const spans = harness.spans.getFinishedSpans();
    const root = spans.find((span) => span.name === 'nl2charts.ask');
    expect(root?.spanContext().traceId).toBe(TRACE);
    expect(root?.parentSpanContext).toMatchObject({ traceId: TRACE, spanId: INBOUND, isRemote: true });
    const stage = spans.find((span) => span.name === 'nl2charts.stage.generate');
    expect(stage?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
  });

  it('propagates the runtime trace id to exported spans through the observability object', () => {
    const harness = createHarness({ traceContext: { traceparent: `00-${TRACE}-${INBOUND}-01` } });
    let spanCounter = 0;
    const runtime = createCallbackRuntime({
      observability: harness.telemetry.observability,
      surface: 'ask',
      idGenerator: {
        traceId: () => TRACE,
        spanId: () => {
          spanCounter += 1;
          return spanCounter.toString(16).padStart(16, '0');
        },
      },
    });
    const trace = runtime.startTrace('ask', { question: 'q' });
    const stageSpan = runtime.observer.start('generate');
    stageSpan.end({ status: 'ok' });
    runtime.finishTrace(trace, { status: 'ok' });
    const spans = harness.spans.getFinishedSpans();
    expect(spans.map((span) => span.name).sort()).toEqual(['nl2charts.ask', 'nl2charts.stage.generate']);
    const root = spans.find((span) => span.name === 'nl2charts.ask');
    expect(runtime.traceId).toBe(TRACE);
    expect(root?.spanContext().traceId).toBe(TRACE);
    expect(root?.parentSpanContext?.spanId).toBe(INBOUND);
    const exportedStage = spans.find((span) => span.name === 'nl2charts.stage.generate');
    expect(exportedStage?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
  });

  it('respects an unsampled inbound traceparent: no exported spans, metrics still counted', async () => {
    const harness = createHarness({
      traceContext: { traceparent: `00-${TRACE}-${INBOUND}-00` },
    });
    emit(harness.telemetry, traceStart({ parentSpanId: INBOUND }), traceEnd({ status: 'ok' }));
    expect(harness.spans.getFinishedSpans()).toHaveLength(0);
    await harness.flushMetrics();
    const requests = metricsOf(harness, 'nl2charts.requests');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.value).toBe(1);
    expect(requests[0]?.attributes).toMatchObject({ surface: 'ask', status: 'ok' });
  });

  it('records metrics even when the host sampler drops every span', async () => {
    const spans = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      sampler: new AlwaysOffSampler(),
      spanProcessors: [new SimpleSpanProcessor(spans)],
    });
    const harness = createHarness({}, provider);
    emit(harness.telemetry, traceStart(), stageStart(), stageEnd(), traceEnd());
    expect(spans.getFinishedSpans()).toHaveLength(0);
    await harness.flushMetrics();
    expect(metricsOf(harness, 'nl2charts.requests')[0]?.value).toBe(1);
    expect(metricsOf(harness, 'nl2charts.stage.duration')[0]?.value).toBe(100);
    expect(metricsOf(harness, 'nl2charts.stage.failures')[0]?.value).toBe(1);
  });
});

describe('real SDK metrics export', () => {
  it('exports every wired metric family with the documented attributes', async () => {
    const harness = createHarness({ metricDimensions: ['app.tenant'] });
    const dims = { 'app.tenant': 'acme', 'app.user': 'u1' };
    emit(harness.telemetry, traceStart({ dimensions: dims }));
    await harness.flushMetrics();
    expect(metricsOf(harness, 'nl2charts.requests.active').at(-1)?.value).toBe(1);

    emit(
      harness.telemetry,
      stageStart({ dimensions: dims }),
      llmEvent({ dimensions: dims, usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0, reasoningTokens: 5 } }),
      llmEvent({ spanId: '5'.repeat(16), status: 'error', errorCode: 'NL2C_E_TIMEOUT', durationMs: 10, usage: undefined }),
      transportEvent({ dimensions: dims }),
      validationEvent({ dimensions: dims }),
      stageEnd({ stage: 'execute', dimensions: dims, attrs: { 'nl2charts.rows': 12, 'nl2charts.engine': 'sqlite', 'nl2charts.dialect': 'sqlite', 'nl2charts.truncated': false } }),
      traceEnd({ dimensions: dims }),
      {
        kind: 'callback',
        traceId: TRACE,
        spanId: ROOT,
        hook: 'prompt.augment',
        errorName: 'TimeoutError',
        timeout: true,
        dimensions: dims,
      },
    );
    emitLog(harness.telemetry, {
      timestampMs: 1,
      level: 'warn',
      event: 'telemetry.dropped',
      attributes: { 'nl2charts.drop.kind': 'dimension', 'nl2charts.drop.count': 2 },
    });
    await harness.flushMetrics();

    const samples = metricsOf(harness);
    const sampleFor = (name: string): MetricSample[] => samples.filter((sample) => sample.name === name);
    expect(sampleFor('nl2charts.requests')[0]).toEqual({
      name: 'nl2charts.requests',
      value: 1,
      attributes: { 'app.tenant': 'acme', surface: 'ask', status: 'error' },
    });
    expect(sampleFor('nl2charts.requests.active').at(-1)?.value).toBe(0);
    expect(sampleFor('nl2charts.request.duration')[0]?.value).toBe(300);
    expect(sampleFor('nl2charts.stage.duration')[0]?.value).toBe(100);
    expect(sampleFor('nl2charts.stage.failures')[0]).toEqual({
      name: 'nl2charts.stage.failures',
      value: 1,
      attributes: {
        stage: 'execute',
        failure_class: 'syntax',
        error_code: 'NL2C_E_LLM_INVALID_RESPONSE',
        terminal: true,
      },
    });
    expect(sampleFor('nl2charts.rows.returned')[0]).toEqual({
      name: 'nl2charts.rows.returned',
      value: 12,
      attributes: { engine: 'sqlite', dialect: 'sqlite', truncated: false },
    });
    expect(sampleFor('nl2charts.llm.calls')).toHaveLength(2);
    expect(sampleFor('nl2charts.llm.duration').find((sample) => sample.attributes['status'] === 'ok')?.value).toBe(40);
    expect(sampleFor('nl2charts.llm.duration').find((sample) => sample.attributes['status'] === 'error')?.value).toBe(10);
    expect(sampleFor('nl2charts.llm.tokens').map((sample) => [sample.value, sample.attributes['token_type']])).toEqual([
      [100, 'prompt'],
      [20, 'completion'],
      [5, 'reasoning'],
    ]);
    expect(sampleFor('nl2charts.llm.errors')[0]).toEqual({
      name: 'nl2charts.llm.errors',
      value: 1,
      attributes: {
        purpose: 'generate',
        provider: 'deepseek',
        model: 'deepseek-chat',
        error_code: 'NL2C_E_TIMEOUT',
      },
    });
    expect(sampleFor('nl2charts.transport.attempts')[0]).toEqual({
      name: 'nl2charts.transport.attempts',
      value: 1,
      attributes: { status: 'ok', http_status: 200, retrying: false, max_attempts: 3 },
    });
    expect(sampleFor('nl2charts.transport.duration')[0]?.value).toBe(20);
    expect(sampleFor('nl2charts.validation.checks')[0]).toEqual({
      name: 'nl2charts.validation.checks',
      value: 1,
      attributes: {
        'app.tenant': 'acme',
        validator: 'sql.guard',
        target: 'sql',
        outcome: 'fail',
        stage: 'guard',
      },
    });
    expect(sampleFor('nl2charts.validation.failures')[0]).toEqual({
      name: 'nl2charts.validation.failures',
      value: 1,
      attributes: {
        'app.tenant': 'acme',
        validator: 'sql.guard',
        target: 'sql',
        reason: 'write-statement',
        stage: 'guard',
      },
    });
    expect(sampleFor('nl2charts.callback.errors')[0]).toEqual({
      name: 'nl2charts.callback.errors',
      value: 1,
      attributes: {
        'app.tenant': 'acme',
        hook: 'prompt.augment',
        error_name: 'TimeoutError',
        timeout: true,
      },
    });
    expect(sampleFor('nl2charts.telemetry.dropped')[0]).toEqual({
      name: 'nl2charts.telemetry.dropped',
      value: 2,
      attributes: { kind: 'dimension' },
    });
  });

  it('applies custom histogram bucket advice to exported histograms', async () => {
    const harness = createHarness({
      histogramBuckets: { durationMs: [30, 10, 20], tokens: [5, 15], rows: [7, 70] },
    });
    emit(harness.telemetry, traceStart(), traceEnd());
    await harness.flushMetrics();
    let boundaries: readonly number[] | undefined;
    for (const batch of harness.metricBatches()) {
      for (const scope of batch.scopeMetrics) {
        for (const metric of scope.metrics) {
          if (metric.descriptor.name === 'nl2charts.request.duration') {
            const point = metric.dataPoints[0];
            if (point !== undefined && typeof point.value === 'object' && point.value !== null && 'buckets' in point.value) {
              boundaries = point.value.buckets?.boundaries;
            }
          }
        }
      }
    }
    expect(boundaries).toEqual([10, 20, 30]);
  });

  it('counts dropped telemetry from a real observer even when log forwarding is off', async () => {
    const harness = createHarness({ logs: 'off' });
    const runtime = createCallbackRuntime({
      observability: harness.telemetry.observability,
      surface: 'ask',
      dimensions: { 'nl2charts.forbidden': 'x' },
    });
    // Constructing the runtime sanitises dimensions and emits a telemetry.dropped warning log.
    const trace = runtime.startTrace('ask');
    runtime.finishTrace(trace, { status: 'ok' });
    await harness.flushMetrics();
    const dropped = metricsOf(harness, 'nl2charts.telemetry.dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toEqual({ name: 'nl2charts.telemetry.dropped', value: 1, attributes: { kind: 'dimension' } });
    expect(harness.logs).toHaveLength(0);
    expect(harness.telemetry.diagnostics().logsForwarded).toBe(0);
    expect(harness.telemetry.diagnostics().logsFiltered).toBeGreaterThan(0);
  });
});

describe('logs through a real logger', () => {
  it('emits mapped log records correlated with the active exported span', () => {
    const harness = createHarness({ logs: 'warn' });
    emit(harness.telemetry, traceStart(), stageStart());
    emitLog(harness.telemetry, logRecord());
    expect(harness.logs).toHaveLength(1);
    const emitted = harness.logs[0];
    expect(emitted).toMatchObject({
      eventName: 'validation.failed',
      timestamp: 1_700_000_000_000,
      severityNumber: 13,
      severityText: 'WARN',
      body: 'validation failed',
    });
    expect(emitted?.attributes).toMatchObject({
      'app.tenant': 'acme',
      'nl2charts.validation.validator': 'sql.guard',
      'nl2charts.validation.target': 'sql',
      'nl2charts.validation.reason': 'write-statement',
      'nl2charts.stage': 'guard',
      'nl2charts.trace.id': TRACE,
      'nl2charts.span.id': STAGE,
    });
    const context = emitted?.context;
    if (context === undefined) throw new Error('missing log context');
    const spanContext = otelTrace.getSpanContext(context);
    expect(spanContext?.traceId).toBe(TRACE);
    // The stage is still active here, so the log context already carries the span id the SDK
    // will export when the span ends.
    emit(harness.telemetry, stageEnd({ status: 'ok', errorCode: undefined, failureClass: undefined }), traceEnd({ status: 'ok', errorCode: undefined, failureClass: undefined }));
    const stageFinished = harness.spans.getFinishedSpans().find((span) => span.name === 'nl2charts.stage.generate');
    expect(stageFinished).toBeDefined();
    expect(spanContext?.spanId).toBe(stageFinished?.spanContext().spanId);
  });

  it('honours level filtering and redaction on log forwarding', () => {
    const harness = createHarness({ logs: 'error', content: 'redacted', redact: (text) => text.replaceAll('secret', '***') });
    emitLog(harness.telemetry, logRecord({ level: 'warn', event: 'llm.retry' }));
    expect(harness.logs).toHaveLength(0);
    emitLog(
      harness.telemetry,
      logRecord({
        level: 'error',
        event: 'stage.failed',
        message: 'stage failed',
        attributes: { 'nl2charts.error_code': 'secret-code' },
      }),
    );
    expect(harness.logs).toHaveLength(1);
    expect(harness.logs[0]).toMatchObject({ severityNumber: 17, severityText: 'ERROR', body: 'stage failed' });
    expect(harness.logs[0]?.attributes).toMatchObject({ 'nl2charts.error_code': '***-code' });
    expect(harness.telemetry.diagnostics()).toMatchObject({ logsForwarded: 1, logsFiltered: 1 });
  });

  it('resolves the global api logger when none is injected', () => {
    const captured: OtelLogEmitRecord[] = [];
    const globalLogger: OtelLoggerLike = { emit: (record) => captured.push(record) };
    const provider = { getLogger: () => globalLogger } as unknown as Parameters<typeof apiLogs.setGlobalLoggerProvider>[0];
    apiLogs.setGlobalLoggerProvider(provider);
    try {
      const harness = createHarness({}, undefined, false);
      emitLog(harness.telemetry, logRecord({ level: 'error', event: 'stage.failed' }));
      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({ eventName: 'stage.failed', severityNumber: 17, body: 'stage failed' });
    } finally {
      apiLogs.disable();
    }
  });

  it('does not throw when the logger itself throws', () => {
    const defective: OtelLoggerLike = {
      emit: () => {
        throw new Error('logger down');
      },
    };
    const harness = createHarness({ logger: defective });
    expect(() => emitLog(harness.telemetry, logRecord({ level: 'error' }))).not.toThrow();
    expect(harness.telemetry.diagnostics().logsForwarded).toBe(1);
  });
});
