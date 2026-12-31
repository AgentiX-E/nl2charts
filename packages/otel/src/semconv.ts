/**
 * OpenTelemetry semantic conventions and adapter defaults.
 *
 * Every mapping between an nl2charts event attribute and an OpenTelemetry attribute lives in this
 * file so a convention bump is a single edit and a reviewer can diff the table. The pinned
 * convention version is exported next to the map: the names below were checked against that
 * release rather than assembled from memory.
 */
import type { LogContent, LogLevelSetting } from '@agentix-e/nl2charts-spec';

/** Semantic convention release the attribute names were verified against. */
export const OTEL_SEMCONV_VERSION = '1.45.0';

/** Default instrumentation scope used when the host does not provide one. */
export const OTEL_SCOPE_NAME = '@agentix-e/nl2charts-otel';
export const OTEL_SCOPE_VERSION = '1.1.0';

/** Prefix applied to library-owned span, log and metric attributes. */
export const DEFAULT_ATTRIBUTE_PREFIX = 'nl2charts.';

/** Library-owned attribute prefix before `attributePrefix` rewriting. */
const CANONICAL_ATTRIBUTE_PREFIX = 'nl2charts.';

/** Maximum characters kept for one log attribute value (before `content: 'full'`). */
export const DEFAULT_MAX_LOG_VALUE_CHARS = 512;

/** Default minimum log level forwarded to the OTEL logger. */
export const DEFAULT_LOGS_LEVEL: LogLevelSetting = 'error';

/** Default log content policy. */
export const DEFAULT_LOG_CONTENT: LogContent = 'none';

/** Default policy for host dimensions attached to metric points. */
export const DEFAULT_METRIC_DIMENSIONS: readonly string[] | 'all' = 'all';

/**
 * Attribute name mapping, grouped by OpenTelemetry semantic area.
 *
 * `genAi`, `http` and `db` follow the pinned semantic conventions; `error.type` is the shared
 * error classification attribute. Every `nl2charts.*` attribute on an event is preserved as-is
 * (after `attributePrefix` rewriting) and never dropped in favour of a convention name.
 */
export const OTEL_ATTRIBUTE_MAP = Object.freeze({
  genAi: Object.freeze({
    system: 'gen_ai.system',
    requestModel: 'gen_ai.request.model',
    responseModel: 'gen_ai.response.model',
    operationName: 'gen_ai.operation.name',
    inputTokens: 'gen_ai.usage.input_tokens',
    outputTokens: 'gen_ai.usage.output_tokens',
    cacheReadInputTokens: 'gen_ai.usage.cache_read.input_tokens',
    reasoningTokens: 'gen_ai.usage.reasoning_tokens',
    finishReasons: 'gen_ai.response.finish_reasons',
  }),
  http: Object.freeze({
    method: 'http.request.method',
    serverAddress: 'server.address',
    statusCode: 'http.response.status_code',
    resendCount: 'http.request.resend_count',
    errorType: 'error.type',
  }),
  db: Object.freeze({
    system: 'db.system',
    operationName: 'db.operation.name',
  }),
  error: Object.freeze({
    type: 'error.type',
  }),
});

/** Default histogram bucket boundaries, overridable per adapter instance. */
export const DEFAULT_HISTOGRAM_BUCKETS = Object.freeze({
  durationMs: Object.freeze([5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000]),
  tokens: Object.freeze([1, 4, 16, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768]),
  rows: Object.freeze([0, 1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 10000]),
});

export type HistogramBucketGroup = keyof typeof DEFAULT_HISTOGRAM_BUCKETS;

/** Rewrite a library-owned attribute key to the configured prefix; other keys pass through. */
export function prefixAttributeKey(key: string, prefix: string): string {
  if (prefix === CANONICAL_ATTRIBUTE_PREFIX) return key;
  if (!key.startsWith(CANONICAL_ATTRIBUTE_PREFIX)) return key;
  return `${prefix}${key.slice(CANONICAL_ATTRIBUTE_PREFIX.length)}`;
}

/** Build a library-owned attribute key for the active prefix from its suffix. */
export function libraryAttribute(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`;
}

/** Resolve bucket overrides over the defaults, rejecting non-finite or empty overrides. */
export function resolveHistogramBuckets(
  overrides:
    | {
        readonly durationMs?: readonly number[];
        readonly tokens?: readonly number[];
        readonly rows?: readonly number[];
      }
    | undefined,
): Readonly<Record<HistogramBucketGroup, readonly number[]>> {
  return {
    durationMs: resolveBucketGroup(overrides?.durationMs, DEFAULT_HISTOGRAM_BUCKETS.durationMs),
    tokens: resolveBucketGroup(overrides?.tokens, DEFAULT_HISTOGRAM_BUCKETS.tokens),
    rows: resolveBucketGroup(overrides?.rows, DEFAULT_HISTOGRAM_BUCKETS.rows),
  };
}

function resolveBucketGroup(
  provided: readonly number[] | undefined,
  fallback: readonly number[],
): readonly number[] {
  if (!Array.isArray(provided) || provided.length === 0) return fallback;
  const clean = provided.filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (clean.length !== provided.length) return fallback;
  return [...clean].sort((a, b) => a - b);
}
