/**
 * Telemetry contract v2: host dimensions, structured validation events, callback diagnostics and
 * the structured log record shared by every surface.
 *
 * The rules encoded here are deliberately narrow:
 *
 * - A host dimension is filtered, never truncated or coerced: a bad key is dropped and reported so
 *   the host can see its own mistake, and the library keeps `attrs` separate from `dimensions` so
 *   neither can overwrite the other.
 * - A validation event answers "which checker rejected which candidate, and why" as a closed
 *   vocabulary, so a dashboard can count result-validation failures without scraping prose.
 * - A log record carries fixed templates and numeric attributes only. Problem text, SQL, result
 *   rows and credentials never enter it.
 */
import type { ErrorCode } from './errors.js';
import type { ExecutionStage } from './observability.js';

export type DimensionValue = string | number | boolean;

/** Host-supplied tags attached to telemetry. Keys are lowercase, values are scalars. */
export type Dimensions = Readonly<Record<string, DimensionValue>>;

export interface DimensionLimits {
  readonly maxKeys: number;
  readonly maxKeyLength: number;
  readonly maxValueLength: number;
}

export const DEFAULT_DIMENSION_LIMITS: DimensionLimits = Object.freeze({
  maxKeys: 32,
  maxKeyLength: 64,
  maxValueLength: 256,
});

/**
 * Hard ceilings no policy can exceed. They are the last line of defence against a typo turning
 * into unbounded memory, not the tuning surface: configure `limits.dimensions` for that.
 */
export const ABSOLUTE_DIMENSION_LIMITS: DimensionLimits = Object.freeze({
  maxKeys: 64,
  maxKeyLength: 128,
  maxValueLength: 1024,
});

export const DEFAULT_RESERVED_DIMENSION_PREFIXES: readonly string[] = Object.freeze(['nl2charts.', 'otel.']);

const DIMENSION_KEY_PATTERN = /^[a-z][a-z0-9._-]*$/;

export interface DimensionPolicy extends Partial<DimensionLimits> {
  /** Prefixes hosts may not write; defaults to `['nl2charts.', 'otel.']`. */
  readonly reservedPrefixes?: readonly string[];
  /** Throw on the first dropped dimension instead of dropping silently. Configuration-time only. */
  readonly strict?: boolean;
}

export type DimensionDropReason = 'invalid-key' | 'reserved' | 'invalid-value' | 'too-long' | 'over-limit';

export interface DroppedDimension {
  readonly key: string;
  readonly reason: DimensionDropReason;
}

export interface SanitizedDimensions {
  readonly dimensions: Dimensions;
  readonly dropped: readonly DroppedDimension[];
}

function boundLimit(value: number | undefined, fallback: number, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), ceiling);
}

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Filter host dimensions against a policy. Nothing is truncated: a value that does not fit is
 * dropped whole, because a truncated tag silently collides with a different real tag.
 */
export function sanitizeDimensions(input: unknown, policy: DimensionPolicy = {}): SanitizedDimensions {
  if (input === undefined || input === null) return { dimensions: {}, dropped: [] };
  if (typeof input !== 'object' || Array.isArray(input)) {
    if (policy.strict === true) throw new TypeError('dimensions must be a plain object');
    return { dimensions: {}, dropped: [{ key: '', reason: 'invalid-value' }] };
  }
  const maxKeys = boundLimit(policy.maxKeys, DEFAULT_DIMENSION_LIMITS.maxKeys, ABSOLUTE_DIMENSION_LIMITS.maxKeys);
  const maxKeyLength = boundLimit(
    policy.maxKeyLength,
    DEFAULT_DIMENSION_LIMITS.maxKeyLength,
    ABSOLUTE_DIMENSION_LIMITS.maxKeyLength,
  );
  const maxValueLength = boundLimit(
    policy.maxValueLength,
    DEFAULT_DIMENSION_LIMITS.maxValueLength,
    ABSOLUTE_DIMENSION_LIMITS.maxValueLength,
  );
  const reserved = (policy.reservedPrefixes ?? DEFAULT_RESERVED_DIMENSION_PREFIXES).map((prefix) =>
    prefix.toLowerCase(),
  );
  const dimensions: Record<string, DimensionValue> = {};
  const dropped: DroppedDimension[] = [];
  let kept = 0;

  const drop = (key: string, reason: DimensionDropReason): void => {
    if (policy.strict === true) {
      throw new TypeError(`invalid dimension ${JSON.stringify(key)}: ${reason}`);
    }
    dropped.push({ key, reason });
  };

  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const key = normalizeKey(rawKey);
    if (key.length === 0 || !DIMENSION_KEY_PATTERN.test(key)) {
      drop(rawKey, 'invalid-key');
      continue;
    }
    if (key.length > maxKeyLength) {
      drop(key, 'too-long');
      continue;
    }
    if (reserved.some((prefix) => key.startsWith(prefix))) {
      drop(key, 'reserved');
      continue;
    }
    if (
      typeof rawValue !== 'string' &&
      typeof rawValue !== 'number' &&
      typeof rawValue !== 'boolean'
    ) {
      drop(key, 'invalid-value');
      continue;
    }
    if (typeof rawValue === 'number' && !Number.isFinite(rawValue)) {
      drop(key, 'invalid-value');
      continue;
    }
    if (typeof rawValue === 'string' && rawValue.length > maxValueLength) {
      drop(key, 'too-long');
      continue;
    }
    const fresh = !(key in dimensions);
    if (fresh && kept >= maxKeys) {
      drop(key, 'over-limit');
      continue;
    }
    if (fresh) kept += 1;
    dimensions[key] = rawValue;
  }
  return { dimensions, dropped };
}

/** Merge dimension layers low to high precedence; later layers override earlier keys. */
export function mergeDimensions(...layers: readonly (Dimensions | undefined)[]): Dimensions {
  const merged: Record<string, DimensionValue> = {};
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const [key, value] of Object.entries(layer)) merged[key] = value;
  }
  return merged;
}

/**
 * Canonical grouping key for a subset of dimension keys: present keys only, sorted, `k=v` joined
 * with commas. Two events with the same selected values always produce the same string.
 */
export function dimensionKey(dimensions: Dimensions, keys: readonly string[]): string {
  const parts: string[] = [];
  for (const key of [...keys].sort()) {
    if (!(key in dimensions)) continue;
    parts.push(`${key}=${String(dimensions[key])}`);
  }
  return parts.join(',');
}

/* -------------------------------------------------------------------------------------------- */
/* Surfaces, trace lifecycle, validation, callbacks                                              */
/* -------------------------------------------------------------------------------------------- */

export const PIPELINE_SURFACES = [
  'ask',
  'conversation',
  'sql',
  'stream',
  'graph_ask',
  'graph_llm',
  'semantic_compile',
  'chart_compile',
  'semantic_validate',
  'provider',
  'mcp_tool',
] as const;

export type PipelineSurface = (typeof PIPELINE_SURFACES)[number];

export type TraceStatus = 'ok' | 'error' | 'refused' | 'aborted';

export interface TraceEvent {
  readonly kind: 'trace';
  readonly phase: 'start' | 'end';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly surface: PipelineSurface;
  readonly startMs: number;
  readonly endMs?: number;
  readonly durationMs?: number;
  readonly status?: TraceStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: string;
  readonly dimensions?: Dimensions;
  readonly attrs?: EventAttrs;
}

/** One end of a root trace lifecycle, as a surface reports it to its observer. */
export interface TraceObservation {
  readonly phase: 'start' | 'end';
  readonly surface: PipelineSurface;
  readonly startMs: number;
  readonly endMs?: number;
  readonly status?: TraceStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: string;
  readonly attrs?: EventAttrs;
}

export const VALIDATION_VALIDATORS = [
  'llm.reply_shape',
  'llm.plan',
  'llm.interpret',
  'llm.chart_choice',
  'llm.followup',
  'sql.guard',
  'semantic.query',
  'semantic.model',
  'chart.ir',
  'chart.renderable',
  'result.schema',
  'tool.input',
] as const;

export type ValidationValidator = (typeof VALIDATION_VALIDATORS)[number];

export const VALIDATION_TARGETS = [
  'llm_reply',
  'sql',
  'semantic_model',
  'semantic_query',
  'chart_ir',
  'result',
  'tool_input',
] as const;

export type ValidationTarget = (typeof VALIDATION_TARGETS)[number];

/** A single bound on the issues attached to one validation event. */
export const MAX_VALIDATION_ISSUES = 10;

export interface ValidationIssue {
  readonly code: string;
  readonly path?: string;
  readonly severity: 'error' | 'warn';
}

export interface ValidationEvent {
  readonly kind: 'validation';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly stage: ExecutionStage;
  readonly validator: ValidationValidator;
  readonly target: ValidationTarget;
  readonly ok: boolean;
  readonly reason?: string;
  readonly issues?: readonly ValidationIssue[];
  readonly attempt?: number;
  readonly durationMs?: number;
  readonly dimensions?: Dimensions;
  readonly attrs?: EventAttrs;
}

export interface ValidationObservation {
  readonly stage: ExecutionStage;
  readonly validator: ValidationValidator;
  readonly target: ValidationTarget;
  readonly ok: boolean;
  readonly reason?: string;
  readonly issues?: readonly ValidationIssue[];
  readonly attempt?: number;
  readonly durationMs?: number;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly attrs?: EventAttrs;
}

export interface CallbackErrorEvent {
  readonly kind: 'callback';
  readonly traceId: string;
  readonly spanId?: string;
  readonly hook: string;
  readonly errorName: string;
  readonly errorCode?: ErrorCode;
  readonly timeout: boolean;
  readonly dimensions?: Dimensions;
  readonly attrs?: EventAttrs;
}

export interface CallbackErrorObservation {
  readonly hook: string;
  readonly errorName: string;
  readonly errorCode?: ErrorCode;
  readonly timeout?: boolean;
  readonly spanId?: string;
  readonly attrs?: EventAttrs;
}

/* -------------------------------------------------------------------------------------------- */
/* Structured logs                                                                               */
/* -------------------------------------------------------------------------------------------- */

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogLevelSetting = LogLevel | 'off';

export const LOG_EVENT_CODES = [
  'validation.failed',
  'validation.warned',
  'llm.retry',
  'llm.error',
  'stage.failed',
  'callback.error',
  'callback.timeout',
  'trace.aborted',
  'telemetry.dropped',
] as const;

export type LogEventCode = (typeof LOG_EVENT_CODES)[number];

export type LogContent = 'none' | 'redacted' | 'full';

/**
 * Fixed short templates per event code. No surface may append problem text, SQL, result rows or
 * schema names to a log record: the message is a constant and the attributes are codes and counts.
 */
export const LOG_EVENT_MESSAGES: Readonly<Record<LogEventCode, string>> = Object.freeze({
  'validation.failed': 'validation failed',
  'validation.warned': 'validation passed with warnings',
  'llm.retry': 'llm request retried',
  'llm.error': 'llm call failed',
  'stage.failed': 'stage failed',
  'callback.error': 'callback failed',
  'callback.timeout': 'callback timed out',
  'trace.aborted': 'trace aborted',
  'telemetry.dropped': 'telemetry dropped',
});

export const DEFAULT_LOG_LEVEL: LogLevelSetting = 'off';
export const DEFAULT_LOG_CONTENT: LogContent = 'none';
export const LOG_LEVEL_SEVERITY: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
});

export interface LogRecord {
  readonly timestampMs: number;
  readonly level: LogLevel;
  readonly event: LogEventCode;
  readonly message?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly stage?: ExecutionStage;
  readonly dimensions?: Dimensions;
  readonly attributes?: EventAttrs;
}

/** One log candidate, before the observer applies its level and content policy. */
export interface LogObservation {
  readonly level: LogLevel;
  readonly event: LogEventCode;
  readonly spanId?: string;
  readonly stage?: ExecutionStage;
  readonly attributes?: EventAttrs;
}

/** Event attributes: scalars so an event serialises to JSON unchanged. */
export type EventAttrs = Readonly<Record<string, string | number | boolean | null>>;

/** True when a record at `level` is at or above the configured threshold. */
export function logLevelAllows(setting: LogLevelSetting, level: LogLevel): boolean {
  if (setting === 'off') return false;
  return LOG_LEVEL_SEVERITY[level] >= LOG_LEVEL_SEVERITY[setting];
}
