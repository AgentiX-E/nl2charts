/**
 * `@agentix-e/nl2charts-otel`: translate nl2charts telemetry events into OpenTelemetry traces,
 * metrics and logs using the OTEL API only.
 *
 * The adapter never installs a global provider, never imports an SDK and never shuts down the
 * host's providers. It writes through whatever tracer, meter and logger the host injects (or the
 * global API defaults), which keeps it safe inside a browser bundle and inside a host that owns
 * its own telemetry pipeline.
 */
import * as otelApi from '@opentelemetry/api';
import type { Attributes, Context, Meter, SpanKind as OtelSpanKind, Tracer } from '@opentelemetry/api';
import { logLevelAllows, sanitizeDimensions } from '@agentix-e/nl2charts-spec';
import type {
  Dimensions,
  LogContent,
  LogLevel,
  LogLevelSetting,
  LogRecord,
  ObservabilityEvent,
  ObservabilityOptions,
  PipelineSurface,
  TraceContext,
} from '@agentix-e/nl2charts-spec';
import { logRecordOf } from './logs.js';
import { createMetricRecorder, metricPointsOf, telemetryDroppedPoint } from './metrics.js';
import type { MetricMapOptions } from './metrics.js';
import {
  DEFAULT_ATTRIBUTE_PREFIX,
  DEFAULT_LOG_CONTENT,
  DEFAULT_LOGS_LEVEL,
  DEFAULT_MAX_LOG_VALUE_CHARS,
  DEFAULT_METRIC_DIMENSIONS,
  OTEL_SCOPE_NAME,
  OTEL_SCOPE_VERSION,
  resolveHistogramBuckets,
} from './semconv.js';
import { createSpanBridge } from './trace.js';
import type { BridgeDiagnostics } from './trace.js';

export { combineObservability } from './combine.js';
export {
  DEFAULT_HISTOGRAM_BUCKETS,
  OTEL_ATTRIBUTE_MAP,
  OTEL_SCOPE_NAME,
  OTEL_SCOPE_VERSION,
  OTEL_SEMCONV_VERSION,
} from './semconv.js';

/** The OTEL log record shape the adapter emits; matches `@opentelemetry/api-logs` structurally. */
export interface OtelLogEmitRecord {
  readonly eventName: string;
  readonly timestamp: number;
  readonly severityNumber: number;
  readonly severityText: string;
  readonly body: string;
  readonly attributes: Attributes;
  readonly context?: Context;
}

/** Minimal structural logger; any OpenTelemetry `Logger` satisfies it. */
export interface OtelLoggerLike {
  emit(record: OtelLogEmitRecord): void;
}

export interface OtelTelemetryOptions {
  /** Host-injected tracer; defaults to the global tracer for the configured scope. */
  readonly tracer?: Tracer;
  /** Host-injected meter; defaults to the global meter for the configured scope. */
  readonly meter?: Meter;
  /** Host-injected OTEL logs logger; defaults to the global logs API when available. */
  readonly logger?: OtelLoggerLike;
  readonly scope?: { readonly name: string; readonly version?: string };
  /** Resource-level host dimensions attached to spans, metrics and logs. */
  readonly dimensions?: Dimensions;
  /** Host dimension keys allowed on metric points; `'all'` (default) keeps every sanitised key. */
  readonly metricDimensions?: readonly string[] | 'all';
  /** Minimum log level forwarded to the OTEL logger; `'off'` disables log forwarding. */
  readonly logs?: LogLevel | 'off';
  readonly content?: LogContent;
  readonly redact?: (text: string) => string;
  readonly maxLogValueChars?: number;
  readonly histogramBuckets?: {
    readonly durationMs?: readonly number[];
    readonly tokens?: readonly number[];
    readonly rows?: readonly number[];
  };
  readonly spanKind?: Partial<Record<PipelineSurface, OtelSpanKind>>;
  /** Prefix for library-owned attributes; defaults to `nl2charts.`. */
  readonly attributePrefix?: string;
  /** Optional inbound W3C context; its sampled bit decides whether exported spans are recorded. */
  readonly traceContext?: TraceContext;
}

export interface OtelTelemetryDiagnostics extends BridgeDiagnostics {
  /** Log records accepted by the observer and actually forwarded to a logger. */
  readonly logsForwarded: number;
  /** Log records filtered out because their level is below the configured `logs`. */
  readonly logsFiltered: number;
}

export interface OtelTelemetry {
  /** Pass to any surface's observability option (combine with host handlers if needed). */
  readonly observability: ObservabilityOptions;
  /** Adapter shutdown; never shuts down host providers. */
  readonly shutdown: () => Promise<void>;
  /** Snapshot of adapter state, mainly for leak and drop assertions. */
  readonly diagnostics: () => OtelTelemetryDiagnostics;
}

interface ResolvedScope {
  readonly name: string;
  readonly version: string;
}

function normalizeLogsSetting(setting: LogLevel | 'off' | undefined): LogLevelSetting {
  if (setting === 'debug' || setting === 'info' || setting === 'warn' || setting === 'error' || setting === 'off') {
    return setting;
  }
  return DEFAULT_LOGS_LEVEL;
}

function normalizeContent(content: LogContent | undefined): LogContent {
  if (content === 'redacted' || content === 'full' || content === 'none') return content;
  return DEFAULT_LOG_CONTENT;
}

function normalizeMetricDimensions(value: readonly string[] | 'all' | undefined): readonly string[] | 'all' {
  if (value === undefined || value === 'all') return DEFAULT_METRIC_DIMENSIONS;
  if (!Array.isArray(value)) return DEFAULT_METRIC_DIMENSIONS;
  return value.filter((key): key is string => typeof key === 'string');
}

function normalizeMaxLogValueChars(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  return DEFAULT_MAX_LOG_VALUE_CHARS;
}

function resolveLogger(injected: OtelLoggerLike | undefined, scope: ResolvedScope): OtelLoggerLike | undefined {
  if (injected !== undefined) return injected;
  // `logs` lives on the api package since 1.10; older api versions may not ship it and the
  // adapter then only forwards logs to an injected logger (or a host `onLog` via combine).
  const logsApi = (
    otelApi as unknown as {
      readonly logs?: { readonly getLogger?: (name: string, version?: string) => OtelLoggerLike };
    }
  ).logs;
  if (typeof logsApi?.getLogger !== 'function') return undefined;
  try {
    return logsApi.getLogger(scope.name, scope.version);
  } catch {
    return undefined;
  }
}

/**
 * Create an OTEL telemetry adapter bound to the host's tracer, meter and logger.
 */
export function createOtelTelemetry(options: OtelTelemetryOptions = {}): OtelTelemetry {
  const scope: ResolvedScope = {
    name: typeof options.scope?.name === 'string' && options.scope.name !== '' ? options.scope.name : OTEL_SCOPE_NAME,
    version:
      typeof options.scope?.version === 'string' && options.scope.version !== ''
        ? options.scope.version
        : OTEL_SCOPE_VERSION,
  };
  const tracer = options.tracer ?? otelApi.trace.getTracer(scope.name, scope.version);
  const meter = options.meter ?? otelApi.metrics.getMeter(scope.name, scope.version);
  const logger = resolveLogger(options.logger, scope);

  const sanitized = sanitizeDimensions(options.dimensions).dimensions;
  const adapterDimensions: Dimensions | undefined = Object.keys(sanitized).length === 0 ? undefined : sanitized;
  const attributePrefix =
    typeof options.attributePrefix === 'string' ? options.attributePrefix : DEFAULT_ATTRIBUTE_PREFIX;
  const maxLogValueChars = normalizeMaxLogValueChars(options.maxLogValueChars);
  const content = normalizeContent(options.content);
  const logsSetting = normalizeLogsSetting(options.logs);
  // Capture warnings even when forwarding only errors: `telemetry.dropped` is a warning-level log
  // and still has to feed the dropped counter.
  const captureLevel: LogLevelSetting =
    logsSetting === 'debug' || logsSetting === 'info' ? logsSetting : 'warn';
  const metricDimensions = normalizeMetricDimensions(options.metricDimensions);
  const buckets = resolveHistogramBuckets(options.histogramBuckets);
  const recorder = createMetricRecorder(meter, buckets);

  const bridge = createSpanBridge({
    tracer,
    descriptor: {
      attributePrefix,
      version: scope.version,
      ...(adapterDimensions === undefined ? {} : { dimensions: adapterDimensions }),
      ...(options.spanKind === undefined ? {} : { spanKind: options.spanKind }),
      ...(options.traceContext === undefined ? {} : { traceContext: options.traceContext }),
    },
  });

  const metricMapOptions: MetricMapOptions = {
    metricDimensions,
    ...(adapterDimensions === undefined ? {} : { dimensions: adapterDimensions }),
  };

  let logsForwarded = 0;
  let logsFiltered = 0;

  const handleEvent = (event: ObservabilityEvent): void => {
    try {
      bridge.handleEvent(event);
    } catch {
      // Observability must never take down a query.
    }
    try {
      for (const point of metricPointsOf(event, metricMapOptions)) recorder.record(point);
    } catch {
      // A metric failure is isolated from span creation and from the query.
    }
  };

  const handleLog = (record: LogRecord): void => {
    try {
      if (record.event === 'telemetry.dropped') {
        const kind = record.attributes?.['nl2charts.drop.kind'];
        const count = record.attributes?.['nl2charts.drop.count'];
        recorder.record(
          telemetryDroppedPoint(typeof kind === 'string' ? kind : undefined, typeof count === 'number' ? count : undefined),
        );
      }
    } catch {
      // Drop accounting is best effort.
    }
    if (!logLevelAllows(logsSetting, record.level)) {
      logsFiltered += 1;
      return;
    }
    logsForwarded += 1;
    if (logger === undefined) return;
    try {
      const converted = logRecordOf(record, {
        content,
        maxLogValueChars,
        attributePrefix,
        ...(options.redact === undefined ? {} : { redact: options.redact }),
        ...(adapterDimensions === undefined ? {} : { dimensions: adapterDimensions }),
      });
      const context = bridge.contextForLog(record.traceId, record.spanId);
      logger.emit({
        eventName: converted.eventName,
        timestamp: converted.timestamp,
        severityNumber: converted.severityNumber,
        severityText: converted.severityText,
        body: converted.body,
        attributes: converted.attributes,
        context,
      });
    } catch {
      // A logger failure must not escape into the library.
    }
  };

  const observability: ObservabilityOptions = {
    onEvent: handleEvent,
    onLog: handleLog,
    logLevel: captureLevel,
    content,
    limits: { maxLogValueChars },
    ...(adapterDimensions === undefined ? {} : { dimensions: adapterDimensions }),
    ...(options.traceContext === undefined ? {} : { traceContext: options.traceContext }),
  };

  return {
    observability,
    shutdown: (): Promise<void> => Promise.resolve(),
    diagnostics: (): OtelTelemetryDiagnostics => ({
      ...bridge.diagnostics(),
      logsForwarded,
      logsFiltered,
    }),
  };
}

/** Re-exported type alias for hosts that type their logger without importing the api package. */
export type { LogLevel };
