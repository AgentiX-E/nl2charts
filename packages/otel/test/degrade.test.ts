import { describe, expect, it, vi } from 'vitest';
import { ROOT_CONTEXT, logs as apiLogs, trace as otelTrace } from '@opentelemetry/api';
import type { Tracer } from '@opentelemetry/api';
import type { LlmCallEvent, LogRecord, StageEvent, TraceEvent } from '@agentix-e/nl2charts-spec';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { createOtelTelemetry } from '../src/index.js';

const TRACE = 'a'.repeat(32);
const ROOT = '1'.repeat(16);
const STAGE = '2'.repeat(16);

function traceStart(extra: Partial<TraceEvent> = {}): TraceEvent {
  return { kind: 'trace', phase: 'start', traceId: TRACE, spanId: ROOT, surface: 'ask', startMs: 10, ...extra };
}

function traceEnd(extra: Partial<TraceEvent> = {}): TraceEvent {
  return {
    kind: 'trace',
    phase: 'end',
    traceId: TRACE,
    spanId: ROOT,
    surface: 'ask',
    startMs: 10,
    endMs: 20,
    durationMs: 10,
    status: 'ok',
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
    startMs: 11,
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
    startMs: 11,
    endMs: 18,
    durationMs: 7,
    status: 'ok',
    ...extra,
  };
}

function spanIdFor(index: number): string {
  return index.toString(16).padStart(16, '0');
}

function logRecord(extra: Partial<LogRecord> = {}): LogRecord {
  return {
    timestampMs: 1_700_000_000_000,
    level: 'error',
    event: 'stage.failed',
    message: 'stage failed',
    traceId: TRACE,
    spanId: STAGE,
    stage: 'generate',
    attributes: { 'nl2charts.error_code': 'NL2C_E_TIMEOUT' },
    ...extra,
  };
}

describe('adapter without a host SDK', () => {
  it('degrades to the global no-op API without throwing and resolves shutdown', async () => {
    const telemetry = createOtelTelemetry();
    const handler = telemetry.observability.onEvent;
    const logHandler = telemetry.observability.onLog;
    expect(handler).toBeTypeOf('function');
    expect(logHandler).toBeTypeOf('function');
    expect(telemetry.observability.logLevel).toBe('warn');
    expect(telemetry.observability.content).toBe('none');
    expect(() => {
      handler?.(traceStart());
      handler?.(stageStart());
      handler?.(stageEnd());
      handler?.({
        kind: 'llm',
        traceId: TRACE,
        spanId: '3'.repeat(16),
        parentSpanId: STAGE,
        stage: 'generate',
        purpose: 'generate',
        provider: 'deepseek',
        model: 'deepseek-chat',
        status: 'ok',
        startMs: 12,
        endMs: 13,
        durationMs: 1,
        chars: 10,
        images: 0,
      });
      handler?.({
        kind: 'validation',
        traceId: TRACE,
        spanId: STAGE,
        stage: 'guard',
        validator: 'sql.guard',
        target: 'sql',
        ok: false,
        reason: 'write-statement',
      });
      handler?.({
        kind: 'callback',
        traceId: TRACE,
        hook: 'prompt.augment',
        errorName: 'TimeoutError',
        timeout: true,
      });
      handler?.(traceEnd());
      logHandler?.(logRecord());
    }).not.toThrow();
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
    expect(telemetry.diagnostics()).toMatchObject({
      activeTraces: 0,
      activeSpans: 0,
      cachedSpanContexts: 0,
      logsForwarded: 1,
      logsFiltered: 0,
    });
  });

  it('still works when the api logs API is disabled and no logger is injected', () => {
    const telemetry = createOtelTelemetry({ logs: 'error' });
    expect(() => telemetry.observability.onLog?.(logRecord())).not.toThrow();
    expect(telemetry.diagnostics().logsForwarded).toBe(1);
  });
});

describe('malformed or out-of-order events', () => {
  it('counts orphan and duplicate ends without throwing and stays memory bounded', () => {
    const telemetry = createOtelTelemetry();
    const emit = (event: Parameters<NonNullable<typeof telemetry.observability.onEvent>>[0]): void => {
      telemetry.observability.onEvent?.(event);
    };
    emit(stageEnd()); // end without start
    expect(telemetry.diagnostics()).toMatchObject({ missingStart: 1, duplicateEnd: 0 });

    emit(traceStart());
    emit(traceStart()); // duplicate start ignored
    expect(telemetry.diagnostics().invalidEvent).toBe(1);
    emit(traceEnd());
    emit(traceEnd()); // duplicate end
    expect(telemetry.diagnostics()).toMatchObject({ missingStart: 1, duplicateEnd: 1, activeTraces: 0, activeSpans: 0 });

    emit({ ...traceStart(), traceId: 'not-a-trace' });
    emit({ ...stageStart(), spanId: 'zz' });
    emit({
      kind: 'validation',
      traceId: TRACE,
      spanId: STAGE,
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: false,
    });
    expect(telemetry.diagnostics().invalidEvent).toBe(3);
    expect(telemetry.diagnostics().missingStart).toBe(1);
  });

  it('closes leftover active spans when a root ends and caps the span context cache', () => {
    const telemetry = createOtelTelemetry();
    const emit = (event: Parameters<NonNullable<typeof telemetry.observability.onEvent>>[0]): void => {
      telemetry.observability.onEvent?.(event);
    };
    emit(traceStart());
    emit(stageStart());
    for (let index = 1; index <= 600; index += 1) {
      const llm: LlmCallEvent = {
        kind: 'llm',
        traceId: TRACE,
        spanId: spanIdFor(index),
        parentSpanId: STAGE,
        stage: 'generate',
        provider: 'deepseek',
        model: 'deepseek-chat',
        status: 'ok',
        startMs: 12,
        endMs: 13,
        durationMs: 1,
        chars: 1,
        images: 0,
      };
      emit(llm);
    }
    const during = telemetry.diagnostics();
    expect(during.cachedSpanContexts).toBeLessThanOrEqual(512);
    expect(during.activeSpans).toBe(2);

    // Root ends before the open stage: the adapter must close the leftover span to avoid a leak.
    emit(traceEnd());
    expect(telemetry.diagnostics()).toMatchObject({
      activeTraces: 0,
      activeSpans: 0,
      cachedSpanContexts: 0,
    });
    // A late end for the span closed with the trace is treated as a duplicate, not a crash.
    emit(stageEnd());
    expect(telemetry.diagnostics().duplicateEnd).toBe(1);
  });

  it('keeps validation events safe when no trace span exists', () => {
    const telemetry = createOtelTelemetry();
    expect(() => {
      telemetry.observability.onEvent?.({
        kind: 'validation',
        traceId: TRACE,
        spanId: STAGE,
        stage: 'guard',
        validator: 'sql.guard',
        target: 'sql',
        ok: true,
      });
    }).not.toThrow();
    expect(telemetry.diagnostics().activeSpans).toBe(0);
  });
});

describe('host provider ownership', () => {
  it('never shuts down or flushes the injected host providers', async () => {
    const spans = new InMemorySpanExporter();
    const spanProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const metricReader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
    const meterProvider = new MeterProvider({ readers: [metricReader] });
    const spanShutdown = vi.spyOn(spanProvider, 'shutdown');
    const spanFlush = vi.spyOn(spanProvider, 'forceFlush');
    const meterShutdown = vi.spyOn(meterProvider, 'shutdown');
    const meterFlush = vi.spyOn(meterProvider, 'forceFlush');
    const telemetry = createOtelTelemetry({
      tracer: spanProvider.getTracer('host', '1.0.0'),
      meter: meterProvider.getMeter('host', '1.0.0'),
    });
    const handler = telemetry.observability.onEvent;
    handler?.(traceStart());
    handler?.(traceEnd());
    expect(spans.getFinishedSpans()).toHaveLength(1);
    await telemetry.shutdown();
    expect(spanShutdown).not.toHaveBeenCalled();
    expect(spanFlush).not.toHaveBeenCalled();
    expect(meterShutdown).not.toHaveBeenCalled();
    expect(meterFlush).not.toHaveBeenCalled();
    expect(otelTrace.isSpanContextValid(spans.getFinishedSpans()[0]?.spanContext() ?? { traceId: '', spanId: '', traceFlags: 0 })).toBe(true);
    await spanProvider.shutdown();
    await meterProvider.shutdown();
  });

describe('option normalisation and failure isolation', () => {
  it('falls back to defaults for malformed options', () => {
    const first = createOtelTelemetry({
      metricDimensions: 'bogus' as unknown as readonly string[],
      maxLogValueChars: 0,
      attributePrefix: 7 as unknown as string,
      content: 'bogus' as unknown as 'none',
      logs: 'bogus' as unknown as 'error',
      scope: { name: '', version: '' },
    });
    expect(first.observability.logLevel).toBe('warn');
    expect(first.observability.content).toBe('none');
    expect(first.observability.limits).toEqual({ maxLogValueChars: 512 });

    const second = createOtelTelemetry({
      metricDimensions: ['app.a', 42] as unknown as readonly string[],
      maxLogValueChars: 12.9,
      logs: 'info',
      content: 'full',
      scope: { name: 'custom', version: '9.9.9' },
      spanKind: { ask: 1 },
      traceContext: { traceparent: `00-${TRACE}-${ROOT}-01` },
      dimensions: { 'app.tenant': 'acme' },
    });
    expect(second.observability.logLevel).toBe('info');
    expect(second.observability.content).toBe('full');
    expect(second.observability.limits).toEqual({ maxLogValueChars: 12 });
    expect(second.observability.dimensions).toEqual({ 'app.tenant': 'acme' });
    expect(second.observability.traceContext).toEqual({ traceparent: `00-${TRACE}-${ROOT}-01` });

    const third = createOtelTelemetry({ logs: 'debug', scope: { name: 'custom' } });
    expect(third.observability.logLevel).toBe('debug');
    const fourth = createOtelTelemetry({ logs: 'info' });
    expect(fourth.observability.logLevel).toBe('info');
  });

  it('isolates a throwing tracer and meter from events and logs', () => {
    const throwingSpanResult = { add: () => { throw new Error('meter down'); }, record: () => { throw new Error('meter down'); } };
    const badMeter = {
      createCounter: () => throwingSpanResult,
      createHistogram: () => throwingSpanResult,
      createUpDownCounter: () => throwingSpanResult,
    };
    const badTracer = {
      startSpan: () => {
        throw new Error('tracer down');
      },
    };
    const telemetry = createOtelTelemetry({
      tracer: badTracer as unknown as import('@opentelemetry/api').Tracer,
      meter: badMeter as unknown as import('@opentelemetry/api').Meter,
      logs: 'warn',
    });
    expect(() => telemetry.observability.onEvent?.(traceStart())).not.toThrow();
    expect(telemetry.diagnostics()).toMatchObject({ activeTraces: 0, activeSpans: 0 });
    expect(() =>
      telemetry.observability.onLog?.({
        timestampMs: 1,
        level: 'warn',
        event: 'telemetry.dropped',
        attributes: { 'nl2charts.drop.kind': 'dimension', 'nl2charts.drop.count': 1 },
      }),
    ).not.toThrow();
    expect(telemetry.diagnostics().logsForwarded).toBe(1);
  });

  it('returns no logger when resolving the global logger throws', () => {
    apiLogs.setGlobalLoggerProvider({
      getLogger: () => {
        throw new Error('no logger');
      },
    } as unknown as Parameters<typeof apiLogs.setGlobalLoggerProvider>[0]);
    try {
      const telemetry = createOtelTelemetry({ logs: 'error' });
      expect(() =>
        telemetry.observability.onLog?.({
          timestampMs: 1,
          level: 'error',
          event: 'stage.failed',
          message: 'stage failed',
          attributes: { 'nl2charts.error_code': 'NL2C_E_TIMEOUT' },
        }),
      ).not.toThrow();
      expect(telemetry.diagnostics().logsForwarded).toBe(1);
    } finally {
      apiLogs.disable();
    }
  });

  it('keeps dropped telemetry points with missing attributes and counts bounded ended traces', () => {
    const telemetry = createOtelTelemetry();
    expect(() =>
      telemetry.observability.onLog?.({
        timestampMs: 1,
        level: 'warn',
        event: 'telemetry.dropped',
      }),
    ).not.toThrow();

    const traceIdAt = (index: number): string => index.toString(16).padStart(32, '0');
    const spanIdAt = (index: number): string => index.toString(16).padStart(16, '0');
    for (let index = 1; index <= 520; index += 1) {
      const traceId = traceIdAt(index);
      const spanId = spanIdAt(index);
      telemetry.observability.onEvent?.({ kind: 'trace', phase: 'start', traceId, spanId, surface: 'sql', startMs: 1 });
      telemetry.observability.onEvent?.({
        kind: 'trace',
        phase: 'end',
        traceId,
        spanId,
        surface: 'sql',
        startMs: 1,
        endMs: 2,
        durationMs: 1,
        status: 'ok',
      });
    }
    const before = telemetry.diagnostics();
    telemetry.observability.onEvent?.({
      kind: 'trace',
      phase: 'end',
      traceId: traceIdAt(1),
      spanId: spanIdAt(1),
      surface: 'sql',
      startMs: 1,
      endMs: 2,
      durationMs: 1,
      status: 'ok',
    });
    expect(telemetry.diagnostics().missingStart).toBe(before.missingStart + 1);
    telemetry.observability.onEvent?.({
      kind: 'trace',
      phase: 'end',
      traceId: traceIdAt(520),
      spanId: spanIdAt(520),
      surface: 'sql',
      startMs: 1,
      endMs: 2,
      durationMs: 1,
      status: 'ok',
    });
    expect(telemetry.diagnostics().duplicateEnd).toBe(before.duplicateEnd + 1);
  });

  it('handles invalid end, record and validation identifiers and in-state misses', () => {
    const telemetry = createOtelTelemetry();
    const emit = (event: Parameters<NonNullable<typeof telemetry.observability.onEvent>>[0]): void => {
      telemetry.observability.onEvent?.(event);
    };
    emit(traceEnd({ traceId: 'bad' }));
    emit(traceEnd({ spanId: 'zz' }));
    expect(telemetry.diagnostics().invalidEvent).toBe(2);

    emit({
      kind: 'llm',
      traceId: 'bad',
      spanId: '3'.repeat(16),
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 1,
      endMs: 2,
      durationMs: 1,
      chars: 0,
      images: 0,
    });
    emit({
      kind: 'llm',
      traceId: TRACE,
      spanId: 'zz',
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 1,
      endMs: 2,
      durationMs: 1,
      chars: 0,
      images: 0,
    });
    emit({
      kind: 'trace',
      phase: 'start',
      traceId: 'bad',
      spanId: ROOT,
      surface: 'ask',
      startMs: 1,
    });
    emit({
      kind: 'trace',
      phase: 'start',
      traceId: TRACE,
      spanId: 'zz',
      surface: 'ask',
      startMs: 1,
    });
    emit({
      kind: 'validation',
      traceId: 'bad',
      spanId: STAGE,
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: true,
    });
    expect(telemetry.diagnostics().invalidEvent).toBe(7);

    emit(traceStart());
    emit(stageEnd({ spanId: '9'.repeat(16) })); // unknown span while trace is open
    expect(telemetry.diagnostics().missingStart).toBe(1);
    emit(stageStart());
    emit(stageEnd());
    emit(stageEnd()); // duplicate end while root still open
    expect(telemetry.diagnostics().duplicateEnd).toBe(1);
    emit({
      kind: 'validation',
      traceId: TRACE,
      spanId: 'zz',
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: true,
    });
    emit({
      kind: 'validation',
      traceId: TRACE,
      spanId: '8'.repeat(16),
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: false,
    });
    emit(traceEnd());

    // A stage-only trace has no root span id: an unknown validation span is ignored safely.
    emit(stageStart({ traceId: 'b'.repeat(32), spanId: STAGE }));
    emit({
      kind: 'validation',
      traceId: 'b'.repeat(32),
      spanId: 'zz',
      stage: 'guard',
      validator: 'sql.guard',
      target: 'sql',
      ok: true,
    });
    emit(stageEnd({ traceId: 'b'.repeat(32), spanId: STAGE }));
    expect(telemetry.diagnostics().activeSpans).toBe(0);
  });
});
});

describe('bounded span context cache and log context fallback', () => {
  it('evicts the oldest cached context and resolves root contexts from cache or root', () => {
    let seq = 0;
    const recordingTracer = {
      startSpan: () => ({
        isRecording: () => true,
        spanContext: () => ({ traceId: TRACE, spanId: spanIdFor(++seq), traceFlags: 1 }),
        end: () => {},
        addEvent: () => {},
        setStatus: () => {},
        setAttributes: () => {},
        setAttribute: () => {},
        updateName: () => {},
      }),
    } as unknown as Tracer;
    const received: Array<{ readonly context?: import('@opentelemetry/api').Context }> = [];
    const telemetry = createOtelTelemetry({
      tracer: recordingTracer,
      logger: { emit: (record) => received.push(record) },
      logs: 'error',
    });
    const handleEvent = telemetry.observability.onEvent;
    const handleLog = telemetry.observability.onLog;

    handleEvent?.(traceStart());
    handleLog?.(logRecord({ spanId: undefined }));
    expect(received).toHaveLength(1);
    expect(otelTrace.getSpanContext(received[0]?.context ?? ROOT_CONTEXT)?.traceId).toBe(TRACE);

    for (let index = 1; index <= 520; index += 1) {
      handleEvent?.(stageStart({ spanId: spanIdFor(index + 100) }));
    }
    expect(telemetry.diagnostics()).toMatchObject({
      activeTraces: 1,
      activeSpans: 521,
      cachedSpanContexts: 512,
    });

    // The root context has been evicted by the overflow, so the lookup safely falls back to root.
    handleLog?.(logRecord({ spanId: undefined }));
    expect(received).toHaveLength(2);
    expect(otelTrace.getSpanContext(received[1]?.context ?? ROOT_CONTEXT)).toBeUndefined();

    handleEvent?.(traceEnd());
    expect(telemetry.diagnostics()).toMatchObject({ activeTraces: 0, activeSpans: 0, cachedSpanContexts: 0 });

    handleLog?.(logRecord({ spanId: undefined }));
    expect(received).toHaveLength(3);
    expect(otelTrace.getSpanContext(received[2]?.context ?? ROOT_CONTEXT)).toBeUndefined();
  });
});
