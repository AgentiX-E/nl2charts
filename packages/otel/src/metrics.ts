/**
 * Event to OpenTelemetry metric mapping.
 *
 * `metricPointsOf` is a pure function: it turns one telemetry event into the metric samples the
 * host meter should receive. It never touches an SDK, which lets unit tests pin every attribute
 * and dimension filter without a provider, and lets the adapter record the same samples through
 * whatever meter the host injected.
 */
import type {
  Attributes,
  Counter,
  Histogram,
  Meter,
  UpDownCounter,
} from '@opentelemetry/api';
import type {
  Dimensions,
  ObservabilityEvent,
  StageEvent,
  TraceEvent,
} from '@agentix-e/nl2charts-spec';
import type { HistogramBucketGroup } from './semconv.js';

export type MetricInstrumentName =
  | 'nl2charts.requests'
  | 'nl2charts.request.duration'
  | 'nl2charts.stage.duration'
  | 'nl2charts.stage.failures'
  | 'nl2charts.requests.active'
  | 'nl2charts.llm.calls'
  | 'nl2charts.llm.duration'
  | 'nl2charts.llm.tokens'
  | 'nl2charts.llm.errors'
  | 'nl2charts.transport.attempts'
  | 'nl2charts.transport.duration'
  | 'nl2charts.rows.returned'
  | 'nl2charts.validation.checks'
  | 'nl2charts.validation.failures'
  | 'nl2charts.callback.errors'
  | 'nl2charts.telemetry.dropped';

export type MetricKind = 'counter' | 'histogram' | 'updowncounter';

export interface MetricDefinition {
  readonly kind: MetricKind;
  readonly unit: string;
  readonly description: string;
  readonly buckets?: HistogramBucketGroup;
}

/**
 * Metric catalogue. The callback duration histogram from the design table is intentionally absent:
 * the v2 event contract emits only callback errors (no completion timing), so a histogram would
 * either be permanently empty or invent values. Adding it needs a callback timing event in `spec`.
 */
export const METRIC_DEFINITIONS: Readonly<Record<MetricInstrumentName, MetricDefinition>> = Object.freeze({
  'nl2charts.requests': {
    kind: 'counter',
    unit: '{request}',
    description: 'Completed nl2charts requests by surface and status',
  },
  'nl2charts.request.duration': {
    kind: 'histogram',
    unit: 'ms',
    description: 'End-to-end request duration by surface and status',
    buckets: 'durationMs',
  },
  'nl2charts.stage.duration': {
    kind: 'histogram',
    unit: 'ms',
    description: 'Pipeline stage duration by stage and status',
    buckets: 'durationMs',
  },
  'nl2charts.stage.failures': {
    kind: 'counter',
    unit: '{failure}',
    description: 'Stage failures by stage, failure class and error code',
  },
  'nl2charts.requests.active': {
    kind: 'updowncounter',
    unit: '{request}',
    description: 'In-flight nl2charts requests by surface',
  },
  'nl2charts.llm.calls': {
    kind: 'counter',
    unit: '{call}',
    description: 'LLM calls by purpose, provider, model and status',
  },
  'nl2charts.llm.duration': {
    kind: 'histogram',
    unit: 'ms',
    description: 'LLM call duration by purpose, provider, model and status',
    buckets: 'durationMs',
  },
  'nl2charts.llm.tokens': {
    kind: 'counter',
    unit: '{token}',
    description: 'LLM tokens by token type, purpose, provider and model',
  },
  'nl2charts.llm.errors': {
    kind: 'counter',
    unit: '{error}',
    description: 'LLM call errors by purpose, provider, model and error code',
  },
  'nl2charts.transport.attempts': {
    kind: 'counter',
    unit: '{attempt}',
    description: 'HTTP transport attempts by status, http status and retry decision',
  },
  'nl2charts.transport.duration': {
    kind: 'histogram',
    unit: 'ms',
    description: 'HTTP transport attempt duration by status and http status',
    buckets: 'durationMs',
  },
  'nl2charts.rows.returned': {
    kind: 'histogram',
    unit: '{row}',
    description: 'Rows returned by execute stages',
    buckets: 'rows',
  },
  'nl2charts.validation.checks': {
    kind: 'counter',
    unit: '{check}',
    description: 'Validation checks by validator, target, outcome and stage',
  },
  'nl2charts.validation.failures': {
    kind: 'counter',
    unit: '{failure}',
    description: 'Failed validation checks by validator, target, reason and stage',
  },
  'nl2charts.callback.errors': {
    kind: 'counter',
    unit: '{error}',
    description: 'Callback failures by hook, error name and timeout flag',
  },
  'nl2charts.telemetry.dropped': {
    kind: 'counter',
    unit: '{item}',
    description: 'Dropped host dimensions or invalid trace context',
  },
});

export interface MetricPoint {
  readonly name: MetricInstrumentName;
  readonly value: number;
  readonly attributes: Attributes;
}

export interface MetricMapOptions {
  /** Host dimension keys allowed on metric attributes; `'all'` keeps every sanitised dimension. */
  readonly metricDimensions: readonly string[] | 'all';
  /** Adapter-level dimensions used when an event carries no `dimensions` of its own. */
  readonly dimensions?: Dimensions;
}

function durationOf(durationMs: number | undefined, startMs: number, endMs: number | undefined): number {
  const raw = typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : (endMs ?? startMs) - startMs;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, raw);
}

function dimensionAttributes(
  dimensions: Dimensions | undefined,
  fallback: Dimensions | undefined,
  policy: readonly string[] | 'all',
): Attributes {
  const source = dimensions ?? fallback;
  const out: Attributes = {};
  if (source === undefined) return out;
  for (const key of Object.keys(source).sort()) {
    if (policy !== 'all' && !policy.includes(key)) continue;
    const value = source[key];
    if (value === undefined) continue;
    out[key] = value;
  }
  return out;
}

function fixedAttributes(values: Readonly<Record<string, string | number | boolean | undefined>>): Attributes {
  const out: Attributes = {};
  for (const key of Object.keys(values)) {
    const value = values[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function attrNumber(attrs: Readonly<Record<string, unknown>> | undefined, key: string): number | undefined {
  if (attrs === undefined) return undefined;
  const value = attrs[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function attrString(attrs: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = attrs[key];
  return typeof value === 'string' ? value : undefined;
}

function attrBoolean(attrs: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = attrs[key];
  return typeof value === 'boolean' ? value : undefined;
}

function traceMetricPoints(event: TraceEvent, options: MetricMapOptions): MetricPoint[] {
  const surface = event.surface;
  if (event.phase === 'start') {
    return [
      {
        name: 'nl2charts.requests.active',
        value: 1,
        attributes: fixedAttributes({ surface }),
      },
    ];
  }
  const status = event.status ?? 'ok';
  const dims = dimensionAttributes(event.dimensions, options.dimensions, options.metricDimensions);
  const points: MetricPoint[] = [
    {
      name: 'nl2charts.requests',
      value: 1,
      attributes: { ...dims, ...fixedAttributes({ surface, status }) },
    },
    {
      name: 'nl2charts.request.duration',
      value: durationOf(event.durationMs, event.startMs, event.endMs),
      attributes: fixedAttributes({ surface, status }),
    },
    {
      name: 'nl2charts.requests.active',
      value: -1,
      attributes: fixedAttributes({ surface }),
    },
  ];
  return points;
}

function executeRowPoint(event: StageEvent): MetricPoint | undefined {
  if (event.stage !== 'execute' || event.phase !== 'end') return undefined;
  const rows = attrNumber(event.attrs, 'nl2charts.rows');
  if (rows === undefined || event.attrs === undefined) return undefined;
  const engine = attrString(event.attrs, 'nl2charts.engine');
  const dialect = attrString(event.attrs, 'nl2charts.dialect');
  const truncated = attrBoolean(event.attrs, 'nl2charts.truncated');
  return {
    name: 'nl2charts.rows.returned',
    value: Math.max(0, rows),
    attributes: fixedAttributes({ engine, dialect, truncated }),
  };
}

function stageMetricPoints(event: StageEvent, options: MetricMapOptions): MetricPoint[] {
  if (event.phase !== 'end') return [];
  const status = event.status ?? 'ok';
  const base = fixedAttributes({ stage: event.stage, status, failure_class: event.failureClass });
  const points: MetricPoint[] = [
    {
      name: 'nl2charts.stage.duration',
      value: durationOf(event.durationMs, event.startMs, event.endMs),
      attributes: base,
    },
  ];
  if (status === 'error') {
    points.push({
      name: 'nl2charts.stage.failures',
      value: 1,
      attributes: fixedAttributes({
        stage: event.stage,
        failure_class: event.failureClass ?? 'unknown',
        error_code: event.errorCode ?? 'unknown',
        terminal: event.terminal ?? true,
      }),
    });
  }
  const rows = executeRowPoint(event);
  if (rows !== undefined) points.push(rows);
  // `dimensions` stays off stage metrics: the semantic convention table only breaks down requests,
  // validations and callback errors by host dimensions.
  void options;
  return points;
}

function llmMetricPoints(event: Extract<ObservabilityEvent, { readonly kind: 'llm' }>): MetricPoint[] {
  const purpose = event.purpose ?? 'unspecified';
  const base = fixedAttributes({
    purpose,
    provider: event.provider,
    model: event.model,
    status: event.status,
  });
  const points: MetricPoint[] = [
    { name: 'nl2charts.llm.calls', value: 1, attributes: base },
    {
      name: 'nl2charts.llm.duration',
      value: durationOf(event.durationMs, event.startMs, event.endMs),
      attributes: base,
    },
  ];
  const usage = event.usage;
  if (usage !== undefined) {
    const tokenBase = fixedAttributes({ purpose, provider: event.provider, model: event.model });
    const entries: readonly (readonly [string, number | undefined])[] = [
      ['prompt', usage.promptTokens],
      ['completion', usage.completionTokens],
      ['cached_prompt', usage.cachedPromptTokens],
      ['reasoning', usage.reasoningTokens],
    ];
    for (const [tokenType, value] of entries) {
      if (value === undefined || !Number.isFinite(value) || value <= 0) continue;
      points.push({
        name: 'nl2charts.llm.tokens',
        value,
        attributes: { ...tokenBase, token_type: tokenType },
      });
    }
  }
  if (event.status === 'error') {
    points.push({
      name: 'nl2charts.llm.errors',
      value: 1,
      attributes: fixedAttributes({
        purpose,
        provider: event.provider,
        model: event.model,
        error_code: event.errorCode ?? 'unknown',
      }),
    });
  }
  return points;
}

function transportMetricPoints(event: Extract<ObservabilityEvent, { readonly kind: 'transport' }>): MetricPoint[] {
  const statusBase = fixedAttributes({ status: event.status, http_status: event.httpStatus });
  const points: MetricPoint[] = [
    {
      name: 'nl2charts.transport.attempts',
      value: 1,
      attributes: fixedAttributes({
        status: event.status,
        http_status: event.httpStatus,
        retrying: event.retrying === true,
        max_attempts: event.maxAttempts,
      }),
    },
    {
      name: 'nl2charts.transport.duration',
      value: durationOf(event.durationMs, event.startMs, event.endMs),
      attributes: statusBase,
    },
  ];
  return points;
}

function validationMetricPoints(
  event: Extract<ObservabilityEvent, { readonly kind: 'validation' }>,
  options: MetricMapOptions,
): MetricPoint[] {
  const dims = dimensionAttributes(event.dimensions, options.dimensions, options.metricDimensions);
  const points: MetricPoint[] = [
    {
      name: 'nl2charts.validation.checks',
      value: 1,
      attributes: {
        ...dims,
        ...fixedAttributes({
          validator: event.validator,
          target: event.target,
          outcome: event.ok ? 'pass' : 'fail',
          stage: event.stage,
        }),
      },
    },
  ];
  if (!event.ok) {
    points.push({
      name: 'nl2charts.validation.failures',
      value: 1,
      attributes: {
        ...dims,
        ...fixedAttributes({
          validator: event.validator,
          target: event.target,
          reason: event.reason ?? 'unspecified',
          stage: event.stage,
        }),
      },
    });
  }
  return points;
}

/**
 * Convert one telemetry event into zero or more metric samples. Pure: no meter, no state.
 */
export function metricPointsOf(event: ObservabilityEvent, options: MetricMapOptions): readonly MetricPoint[] {
  if (event.kind === 'trace') return traceMetricPoints(event, options);
  if (event.kind === 'stage') return stageMetricPoints(event, options);
  if (event.kind === 'llm') return llmMetricPoints(event);
  if (event.kind === 'transport') return transportMetricPoints(event);
  if (event.kind === 'validation') return validationMetricPoints(event, options);
  return [
    {
      name: 'nl2charts.callback.errors',
      value: 1,
      attributes: {
        ...dimensionAttributes(event.dimensions, options.dimensions, options.metricDimensions),
        ...fixedAttributes({
          hook: event.hook,
          error_name: event.errorName,
          timeout: event.timeout === true,
        }),
      },
    },
  ];
}

/** Metric sample for a `telemetry.dropped` log record; the log carries the drop count. */
export function telemetryDroppedPoint(kind: string | undefined, count: number | undefined): MetricPoint {
  const normalizedKind = kind === 'trace_context' ? 'trace_context' : 'dimension';
  const amount = typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 1;
  return {
    name: 'nl2charts.telemetry.dropped',
    value: amount,
    attributes: { kind: normalizedKind },
  };
}

export interface MetricRecorder {
  record(point: MetricPoint): void;
}

/**
 * Create the sixteen instruments on a host meter. Histogram instruments carry the bucket advice
 * so SDKs that honour advice (the reference SDK does) use the configured boundaries.
 */
export function createMetricRecorder(
  meter: Meter,
  buckets: Readonly<Record<HistogramBucketGroup, readonly number[]>>,
): MetricRecorder {
  const bound = new Map<MetricInstrumentName, (value: number, attributes: Attributes) => void>();
  const names = Object.keys(METRIC_DEFINITIONS) as MetricInstrumentName[];
  for (const name of names) {
    const definition = METRIC_DEFINITIONS[name];
    const options = {
      description: definition.description,
      unit: definition.unit,
      ...(definition.buckets === undefined
        ? {}
        : { advice: { explicitBucketBoundaries: [...buckets[definition.buckets]] } }),
    };
    if (definition.kind === 'counter') {
      const counter: Counter = meter.createCounter(name, options);
      bound.set(name, (value, attributes) => counter.add(value, attributes));
    } else if (definition.kind === 'histogram') {
      const histogram: Histogram = meter.createHistogram(name, options);
      bound.set(name, (value, attributes) => histogram.record(value, attributes));
    } else {
      const upDown: UpDownCounter = meter.createUpDownCounter(name, options);
      bound.set(name, (value, attributes) => upDown.add(value, attributes));
    }
  }
  return {
    record(point: MetricPoint): void {
      const fn = bound.get(point.name);
      if (fn !== undefined) fn(point.value, point.attributes);
    },
  };
}
