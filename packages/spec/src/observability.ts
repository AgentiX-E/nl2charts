/**
 * Execution observability shared by every package.
 *
 * Four questions a host asks about a query, answered from one contract:
 *
 * 1. **What is happening right now?** `onEvent` receives a stage's start and end as they happen,
 *    nested by `parentSpanId`, so a UI can show progress before an answer exists.
 * 2. **Why did it fail?** `onFailure` receives every failed stage attempt with its stage,
 *    `failureClass`, error code, attempt number and whether that attempt ended the operation
 *    (`terminal`), so an alert can distinguish "repaired a bad statement" from "the request died".
 * 3. **What did it cost?** `createMetricsCollector()` folds the same event stream into an
 *    immutable snapshot: stage durations, LLM calls and tokens by purpose, transport retries and
 *    failures by class/code/stage, validation outcomes and callback errors, optionally broken down
 *    by host dimensions.
 * 4. **Did a check reject a candidate?** `ValidationEvent` says which closed-vocabulary validator
 *    rejected which target and why, without being folded into stage failures.
 *
 * Three invariants keep observation safe to install in production. A handler that throws is
 * swallowed: observability never takes down a query. A stage that is skipped emits two events,
 * never one: a start without an end is a query that died, and the reader must be able to tell the
 * difference. And with no handler configured the observer is a shared no-op with an empty trace
 * id, so an unobserved request allocates nothing.
 */
import type { ErrorCode } from './errors.js';
import {
  DEFAULT_LOG_LEVEL,
  LOG_EVENT_MESSAGES,
  MAX_VALIDATION_ISSUES,
  dimensionKey,
  logLevelAllows,
  sanitizeDimensions,
} from './telemetry.js';
import type {
  CallbackErrorEvent,
  CallbackErrorObservation,
  DimensionPolicy,
  Dimensions,
  EventAttrs,
  LogContent,
  LogLevelSetting,
  LogObservation,
  LogRecord,
  TraceEvent,
  TraceObservation,
  TraceStatus,
  ValidationEvent,
  ValidationIssue,
  ValidationObservation,
} from './telemetry.js';
import { DEFAULT_TRACE_ID_GENERATOR, parseTraceparent } from './trace.js';
import type { TraceContext, TraceIdGenerator } from './trace.js';

export type { EventAttrs } from './telemetry.js';

/**
 * The closed vocabulary of execution stages.
 *
 * `transport` is emitted by the HTTP provider for each HTTP attempt it makes, beneath no stage
 * (the provider has no pipeline span); every other stage is emitted by the pipeline, graph asker
 * or runner around the work its name describes.
 */
export const EXECUTION_STAGES = [
  'validate',
  'prompt',
  'interpret',
  'plan',
  'generate',
  'guard',
  'execute',
  'repair',
  'rewrite',
  'ground',
  'audit',
  'retry',
  'classify',
  'render',
  'transport',
] as const;

export type ExecutionStage = (typeof EXECUTION_STAGES)[number];

/**
 * The diagnostic classes, shared so a metrics dashboard and a diagnosis agree on the taxonomy.
 *
 * `ai` re-exports this type as its own `FailureClass`; defining it here keeps `spec` the single
 * owner of a union consumed by `core`, `ai` and `mcp`.
 */
export const FAILURE_CLASSES = [
  'guard',
  'syntax',
  'binding',
  'ambiguity',
  'type',
  'grouping',
  'permission',
  'timeout',
  'shape',
  'unknown',
] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

export type StageStatus = 'ok' | 'error' | 'skipped';

export interface StageEvent {
  readonly kind: 'stage';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly stage: ExecutionStage;
  readonly phase: 'start' | 'end';
  /** Epoch milliseconds when the stage was entered. */
  readonly startMs: number;
  /** Epoch milliseconds when the stage ended; present on `phase: 'end'` only. */
  readonly endMs?: number;
  readonly durationMs?: number;
  /** Present on `phase: 'end'`; `status` is absent on `start`. */
  readonly status?: StageStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
  /** Whether a failed end ended the whole operation. Absent means true. */
  readonly terminal?: boolean;
  readonly attempt?: number;
  readonly attrs?: EventAttrs;
  readonly dimensions?: Dimensions;
}

export interface LlmUsageEvent {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens?: number;
  readonly reasoningTokens?: number;
}

export interface LlmCallEvent {
  readonly kind: 'llm';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly stage: ExecutionStage;
  readonly purpose?: string;
  readonly provider: string;
  readonly model: string;
  readonly status: 'ok' | 'error';
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly chars: number;
  readonly images: number;
  readonly usage?: LlmUsageEvent;
  readonly finishReason?: string;
  readonly errorCode?: ErrorCode;
  readonly attempt?: number;
  readonly attrs?: EventAttrs;
  readonly dimensions?: Dimensions;
}

export interface TransportEvent {
  readonly kind: 'transport';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly stage: 'transport';
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly status: 'ok' | 'error';
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly httpStatus?: number;
  readonly errorCode?: ErrorCode;
  /** Whether this attempt decided to retry the request. */
  readonly retrying?: boolean;
  readonly terminal?: boolean;
  readonly attrs?: EventAttrs;
  readonly dimensions?: Dimensions;
}

export type ObservabilityEvent =
  | StageEvent
  | LlmCallEvent
  | TransportEvent
  | TraceEvent
  | ValidationEvent
  | CallbackErrorEvent;

/**
 * A failed stage attempt, derived from an error-ending `StageEvent`.
 *
 * `terminal` separates an attempt a loop repaired from the failure the caller saw: a pipeline
 * that rejects two statements and succeeds on the third produces two non-terminal failures and
 * no terminal one.
 */
export interface FailureEvent {
  readonly kind: 'stage';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly stage: ExecutionStage;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
  readonly terminal: boolean;
  readonly attempt?: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly attrs?: EventAttrs;
  readonly dimensions?: Dimensions;
}

export interface ObservabilityLimits {
  /** Policy used to filter host `dimensions`; see `sanitizeDimensions`. */
  readonly dimensions?: DimensionPolicy;
  /** Upper bound adapters apply to any single log value; recorded for adapters, not applied here. */
  readonly maxLogValueChars?: number;
}

/** Callbacks every surface accepts. A handler that throws is ignored. */
export interface ObservabilityOptions {
  readonly onEvent?: (event: ObservabilityEvent) => void;
  readonly onFailure?: (failure: FailureEvent) => void;
  /** Structured log records; disabled unless a handler is installed and `logLevel` allows the level. */
  readonly onLog?: (record: LogRecord) => void;
  /** Host dimensions attached to every event this observer emits, after sanitisation. */
  readonly dimensions?: Dimensions;
  /** Inbound W3C context. A valid `traceparent` is inherited as the trace id and root parent. */
  readonly traceContext?: TraceContext;
  /** Minimum level emitted to `onLog`; defaults to `'off'`. */
  readonly logLevel?: LogLevelSetting;
  /** Content policy recorded for adapters; events never carry problem text, SQL or rows. */
  readonly content?: LogContent;
  /** Source of trace and span identifiers; defaults to a random W3C generator. */
  readonly idGenerator?: TraceIdGenerator;
  readonly limits?: ObservabilityLimits;
}

export interface StageEnd {
  readonly status?: StageStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
  readonly terminal?: boolean;
  readonly attrs?: EventAttrs;
}

export interface LlmObservation {
  readonly purpose?: string;
  readonly provider: string;
  readonly model: string;
  readonly status: 'ok' | 'error';
  readonly startMs: number;
  readonly endMs: number;
  readonly chars: number;
  readonly images?: number;
  readonly usage?: LlmUsageEvent;
  readonly finishReason?: string;
  readonly errorCode?: ErrorCode;
  readonly attempt?: number;
  readonly attrs?: EventAttrs;
}

export interface TransportObservation {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly status: 'ok' | 'error';
  readonly startMs: number;
  readonly endMs: number;
  readonly httpStatus?: number;
  readonly errorCode?: ErrorCode;
  readonly retrying?: boolean;
  readonly terminal?: boolean;
  readonly parentSpanId?: string;
  readonly attrs?: EventAttrs;
}

/** A validation report made from inside a stage span. The span supplies its own `spanId`. */
export type SpanValidationObservation = Omit<ValidationObservation, 'spanId'>;

export interface ObservationSpan {
  readonly traceId: string;
  readonly spanId: string;
  /** The enclosing span's id, when this span was started as a child. */
  readonly parentSpanId?: string;
  readonly stage: ExecutionStage;
  /** Open a child stage; its `parentSpanId` is this span's `spanId`. */
  readonly start: (stage: ExecutionStage, attrs?: EventAttrs, options?: { readonly attempt?: number }) => ObservationSpan;
  /** End this stage. Calling it without a result ends it as `ok`. */
  readonly end: (result?: StageEnd) => void;
  /** Record an LLM call performed beneath this stage. */
  readonly llm: (observation: LlmObservation) => void;
  /** Report one validation verdict beneath this stage. */
  readonly validation: (observation: SpanValidationObservation) => void;
  /** Emit one structured log record attributed to this stage. */
  readonly log: (observation: LogObservation) => void;
}

export interface Observer {
  readonly traceId: string;
  /** Root span id of this trace; `''` on the no-op observer. */
  readonly spanId: string;
  /** Inbound parent span id when the trace was inherited from a `traceparent` header. */
  readonly parentSpanId?: string;
  readonly start: (stage: ExecutionStage, attrs?: EventAttrs, options?: { readonly attempt?: number }) => ObservationSpan;
  /** Record one transport attempt (used by `createHttpProvider`). */
  readonly transport: (observation: TransportObservation) => void;
  /** Report the start or end of this trace's root span. */
  readonly trace: (observation: TraceObservation) => void;
  /** Report one validation verdict made directly on the trace. */
  readonly validation: (observation: ValidationObservation) => void;
  /** Report a callback that threw, timed out or returned an invalid value. */
  readonly callbackError: (observation: CallbackErrorObservation) => void;
  /** Emit one structured log record. */
  readonly log: (observation: LogObservation) => void;
}

/**
 * Send one event to its handlers. Every handler call is isolated, and failure derivation happens
 * after `onEvent` has run so a throwing `onEvent` cannot suppress `onFailure`.
 */
function dispatch(observability: ObservabilityOptions | undefined, event: ObservabilityEvent): void {
  if (observability === undefined) return;
  const onEvent = observability.onEvent;
  if (onEvent !== undefined) {
    try {
      onEvent(event);
    } catch {
      // Observability must never take down a query.
    }
  }
  if (event.kind === 'stage' && event.phase === 'end' && event.status === 'error') {
    const onFailure = observability.onFailure;
    if (onFailure === undefined) return;
    try {
      onFailure({
        kind: 'stage',
        traceId: event.traceId,
        spanId: event.spanId,
        ...(event.parentSpanId === undefined ? {} : { parentSpanId: event.parentSpanId }),
        stage: event.stage,
        ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
        ...(event.failureClass === undefined ? {} : { failureClass: event.failureClass }),
        terminal: event.terminal ?? true,
        ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
        startMs: event.startMs,
        endMs: event.endMs as number,
        durationMs: event.durationMs as number,
        ...(event.attrs === undefined ? {} : { attrs: event.attrs }),
        ...(event.dimensions === undefined ? {} : { dimensions: event.dimensions }),
      });
    } catch {
      // Failure handlers are isolated on the same rule as event handlers.
    }
  }
}

/** Per-trace state shared by every span and report made through one observer. */
interface TraceRuntime {
  readonly observability: ObservabilityOptions;
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly rootParentSpanId?: string;
  readonly dimensions?: Dimensions;
  readonly generator: TraceIdGenerator;
  readonly logLevel: LogLevelSetting;
  readonly onLog?: (record: LogRecord) => void;
}

function emitLog(
  runtime: TraceRuntime,
  traceId: string,
  observation: LogObservation,
  spanId?: string,
): void {
  const onLog = runtime.onLog;
  if (onLog === undefined) return;
  if (!logLevelAllows(runtime.logLevel, observation.level)) return;
  const record: LogRecord = {
    timestampMs: Date.now(),
    level: observation.level,
    event: observation.event,
    message: LOG_EVENT_MESSAGES[observation.event],
    traceId,
    ...(spanId === undefined ? {} : { spanId }),
    ...(observation.stage === undefined ? {} : { stage: observation.stage }),
    ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
    ...(observation.attributes === undefined ? {} : { attributes: observation.attributes }),
  };
  try {
    onLog(record);
  } catch {
    // Log handlers are isolated like every other handler.
  }
}

function buildValidationEvent(
  runtime: TraceRuntime,
  traceId: string,
  spanId: string,
  observation: ValidationObservation,
): ValidationEvent {
  const issues: ValidationIssue[] | undefined =
    observation.issues === undefined || observation.issues.length === 0
      ? undefined
      : observation.issues.slice(0, MAX_VALIDATION_ISSUES);
  return {
    kind: 'validation',
    traceId,
    spanId,
    ...(observation.parentSpanId === undefined ? {} : { parentSpanId: observation.parentSpanId }),
    stage: observation.stage,
    validator: observation.validator,
    target: observation.target,
    ok: observation.ok,
    ...(observation.reason === undefined ? {} : { reason: observation.reason }),
    ...(issues === undefined ? {} : { issues }),
    ...(observation.attempt === undefined ? {} : { attempt: observation.attempt }),
    ...(observation.durationMs === undefined ? {} : { durationMs: observation.durationMs }),
    ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
    ...(observation.attrs === undefined ? {} : { attrs: observation.attrs }),
  };
}

function reportValidation(
  runtime: TraceRuntime,
  traceId: string,
  spanId: string,
  observation: ValidationObservation,
): void {
  const event = buildValidationEvent(runtime, traceId, spanId, observation);
  dispatch(runtime.observability, event);
  const attributes: EventAttrs = {
    'nl2charts.validation.validator': event.validator,
    'nl2charts.validation.target': event.target,
    ...(event.reason === undefined ? {} : { 'nl2charts.validation.reason': event.reason }),
  };
  if (!event.ok) {
    emitLog(runtime, traceId, { level: 'warn', event: 'validation.failed', stage: event.stage, attributes }, spanId);
    return;
  }
  if (event.issues !== undefined && event.issues.some((issue) => issue.severity === 'warn')) {
    emitLog(runtime, traceId, { level: 'info', event: 'validation.warned', stage: event.stage, attributes }, spanId);
  }
}

const NOOP_SPAN: ObservationSpan = {
  traceId: '',
  spanId: '',
  stage: 'validate',
  start: () => NOOP_SPAN,
  end: () => {},
  llm: () => {},
  validation: () => {},
  log: () => {},
};

const NOOP_OBSERVER: Observer = {
  traceId: '',
  spanId: '',
  start: () => NOOP_SPAN,
  transport: () => {},
  trace: () => {},
  validation: () => {},
  callbackError: () => {},
  log: () => {},
};

function openSpan(
  runtime: TraceRuntime,
  parentSpanId: string | undefined,
  stage: ExecutionStage,
  attrs: EventAttrs | undefined,
  attempt: number | undefined,
): ObservationSpan {
  const { traceId } = runtime;
  const spanId = runtime.generator.spanId();
  const startMs = Date.now();
  dispatch(runtime.observability, {
    kind: 'stage',
    traceId,
    spanId,
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    stage,
    phase: 'start',
    startMs,
    ...(attempt === undefined ? {} : { attempt }),
    ...(attrs === undefined ? {} : { attrs }),
    ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
  });
  return {
    traceId,
    spanId,
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    stage,
    start: (childStage, childAttrs, childOptions) =>
      openSpan(runtime, spanId, childStage, childAttrs, childOptions?.attempt),
    end: (result = {}) => {
      const endMs = Date.now();
      const status = result.status ?? 'ok';
      const merged =
        attrs === undefined ? result.attrs : result.attrs === undefined ? attrs : { ...attrs, ...result.attrs };
      dispatch(runtime.observability, {
        kind: 'stage',
        traceId,
        spanId,
        ...(parentSpanId === undefined ? {} : { parentSpanId }),
        stage,
        phase: 'end',
        startMs,
        endMs,
        durationMs: endMs - startMs,
        status,
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
        ...(result.failureClass === undefined ? {} : { failureClass: result.failureClass }),
        ...(result.terminal === undefined ? {} : { terminal: result.terminal }),
        ...(attempt === undefined ? {} : { attempt }),
        ...(merged === undefined ? {} : { attrs: merged }),
        ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
      });
      if (status === 'error') {
        emitLog(
          runtime,
          traceId,
          {
            level: 'error',
            event: 'stage.failed',
            stage,
            attributes: {
              ...(result.errorCode === undefined ? {} : { 'nl2charts.error_code': result.errorCode }),
              ...(result.failureClass === undefined ? {} : { 'nl2charts.failure_class': result.failureClass }),
              'nl2charts.terminal': result.terminal ?? true,
            },
          },
          spanId,
        );
      }
    },
    llm: (observation) => {
      const llmSpanId = runtime.generator.spanId();
      dispatch(runtime.observability, {
        kind: 'llm',
        traceId,
        spanId: llmSpanId,
        parentSpanId: spanId,
        stage,
        ...(observation.purpose === undefined ? {} : { purpose: observation.purpose }),
        provider: observation.provider,
        model: observation.model,
        status: observation.status,
        startMs: observation.startMs,
        endMs: observation.endMs,
        durationMs: observation.endMs - observation.startMs,
        chars: observation.chars,
        images: observation.images ?? 0,
        ...(observation.usage === undefined ? {} : { usage: observation.usage }),
        ...(observation.finishReason === undefined ? {} : { finishReason: observation.finishReason }),
        ...(observation.errorCode === undefined ? {} : { errorCode: observation.errorCode }),
        ...(observation.attempt === undefined ? {} : { attempt: observation.attempt }),
        ...(observation.attrs === undefined ? {} : { attrs: observation.attrs }),
        ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
      });
      if (observation.status === 'error') {
        emitLog(
          runtime,
          traceId,
          {
            level: 'error',
            event: 'llm.error',
            stage,
            attributes: {
              'nl2charts.llm.provider': observation.provider,
              'nl2charts.llm.model': observation.model,
              ...(observation.errorCode === undefined ? {} : { 'nl2charts.error_code': observation.errorCode }),
            },
          },
          llmSpanId,
        );
      }
    },
    validation: (observation) => {
      reportValidation(runtime, traceId, spanId, observation);
    },
    log: (observation) => {
      emitLog(runtime, traceId, { ...observation, stage: observation.stage ?? stage }, spanId);
    },
  };
}

function traceEventOf(
  runtime: TraceRuntime,
  observation: TraceObservation,
): TraceEvent {
  const base = {
    kind: 'trace' as const,
    traceId: runtime.traceId,
    spanId: runtime.rootSpanId,
    ...(runtime.rootParentSpanId === undefined ? {} : { parentSpanId: runtime.rootParentSpanId }),
    surface: observation.surface,
    startMs: observation.startMs,
    ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
    ...(observation.attrs === undefined ? {} : { attrs: observation.attrs }),
  };
  if (observation.phase === 'start') {
    return { ...base, phase: 'start' };
  }
  const endMs = observation.endMs ?? Date.now();
  const status: TraceStatus = observation.status ?? 'ok';
  return {
    ...base,
    phase: 'end',
    endMs,
    durationMs: Math.max(0, endMs - observation.startMs),
    status,
    ...(observation.errorCode === undefined ? {} : { errorCode: observation.errorCode }),
    ...(observation.failureClass === undefined ? {} : { failureClass: observation.failureClass }),
  };
}

function createRuntime(observability: ObservabilityOptions): TraceRuntime {
  const generator = observability.idGenerator ?? DEFAULT_TRACE_ID_GENERATOR;
  const incoming = observability.traceContext?.traceparent;
  const parsed = parseTraceparent(incoming);
  const invalidTraceparent = incoming !== undefined && parsed === undefined;
  const traceId = parsed === undefined ? generator.traceId() : parsed.traceId;
  const rootSpanId = generator.spanId();
  const rootParentSpanId = parsed === undefined ? undefined : parsed.spanId;
  const { dimensions, dropped } = sanitizeDimensions(observability.dimensions, observability.limits?.dimensions);
  const runtime: TraceRuntime = {
    observability,
    traceId,
    rootSpanId,
    ...(rootParentSpanId === undefined ? {} : { rootParentSpanId }),
    ...(Object.keys(dimensions).length === 0 ? {} : { dimensions }),
    generator,
    logLevel: observability.logLevel ?? DEFAULT_LOG_LEVEL,
    ...(observability.onLog === undefined ? {} : { onLog: observability.onLog }),
  };
  if (dropped.length > 0) {
    emitLog(runtime, traceId, {
      level: 'warn',
      event: 'telemetry.dropped',
      attributes: {
        'nl2charts.drop.kind': 'dimension',
        'nl2charts.drop.count': dropped.length,
        'nl2charts.drop.reason': dropped[0]?.reason ?? 'invalid-key',
      },
    });
  }
  if (invalidTraceparent) {
    emitLog(runtime, traceId, {
      level: 'warn',
      event: 'telemetry.dropped',
      attributes: { 'nl2charts.drop.kind': 'trace_context', 'nl2charts.drop.count': 1 },
    });
  }
  return runtime;
}

function createSpanReporter(runtime: TraceRuntime) {
  return (observation: ValidationObservation & { readonly spanId?: string }): void => {
    reportValidation(runtime, runtime.traceId, observation.spanId ?? runtime.rootSpanId, observation);
  };
}

/**
 * Create an observer bound to one trace.
 *
 * Without handlers this returns a shared no-op observer, so an unconfigured deployment pays no
 * allocation and no branch. Every call to `createObserver` starts a new trace unless the caller
 * reuses the same observer for child stages; a valid inbound `traceparent` supplies the trace id
 * and the root span's parent.
 */
export function createObserver(observability?: ObservabilityOptions): Observer {
  if (
    observability === undefined ||
    (observability.onEvent === undefined &&
      observability.onFailure === undefined &&
      observability.onLog === undefined)
  ) {
    return NOOP_OBSERVER;
  }
  const runtime = createRuntime(observability);
  const { traceId } = runtime;
  return {
    traceId,
    spanId: runtime.rootSpanId,
    ...(runtime.rootParentSpanId === undefined ? {} : { parentSpanId: runtime.rootParentSpanId }),
    start: (stage, attrs, options) => openSpan(runtime, undefined, stage, attrs, options?.attempt),
    transport: (observation) => {
      const spanId = runtime.generator.spanId();
      dispatch(observability, {
        kind: 'transport',
        traceId,
        spanId,
        ...(observation.parentSpanId === undefined ? {} : { parentSpanId: observation.parentSpanId }),
        stage: 'transport',
        attempt: observation.attempt,
        maxAttempts: observation.maxAttempts,
        status: observation.status,
        startMs: observation.startMs,
        endMs: observation.endMs,
        durationMs: observation.endMs - observation.startMs,
        ...(observation.httpStatus === undefined ? {} : { httpStatus: observation.httpStatus }),
        ...(observation.errorCode === undefined ? {} : { errorCode: observation.errorCode }),
        ...(observation.retrying === undefined ? {} : { retrying: observation.retrying }),
        ...(observation.terminal === undefined ? {} : { terminal: observation.terminal }),
        ...(observation.attrs === undefined ? {} : { attrs: observation.attrs }),
        ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
      });
      if (observation.retrying === true) {
        emitLog(
          runtime,
          traceId,
          {
            level: 'info',
            event: 'llm.retry',
            stage: 'transport',
            attributes: {
              'nl2charts.transport.attempt': observation.attempt,
              ...(observation.httpStatus === undefined ? {} : { 'nl2charts.http.status': observation.httpStatus }),
            },
          },
          spanId,
        );
      }
      if (observation.status === 'error' && observation.retrying !== true) {
        emitLog(
          runtime,
          traceId,
          {
            level: 'error',
            event: 'llm.error',
            stage: 'transport',
            attributes: {
              'nl2charts.transport.attempt': observation.attempt,
              ...(observation.errorCode === undefined ? {} : { 'nl2charts.error_code': observation.errorCode }),
              ...(observation.httpStatus === undefined ? {} : { 'nl2charts.http.status': observation.httpStatus }),
            },
          },
          spanId,
        );
      }
    },
    trace: (observation) => {
      dispatch(observability, traceEventOf(runtime, observation));
      if (observation.phase === 'end' && (observation.status ?? 'ok') === 'aborted') {
        emitLog(
          runtime,
          traceId,
          {
            level: 'warn',
            event: 'trace.aborted',
            attributes: { 'nl2charts.surface': observation.surface },
          },
          runtime.rootSpanId,
        );
      }
    },
    validation: createSpanReporter(runtime),
    callbackError: (observation) => {
      const timeout = observation.timeout ?? false;
      const spanId = observation.spanId ?? runtime.rootSpanId;
      dispatch(observability, {
        kind: 'callback',
        traceId,
        spanId,
        hook: observation.hook,
        errorName: observation.errorName,
        ...(observation.errorCode === undefined ? {} : { errorCode: observation.errorCode }),
        timeout,
        ...(runtime.dimensions === undefined ? {} : { dimensions: runtime.dimensions }),
        ...(observation.attrs === undefined ? {} : { attrs: observation.attrs }),
      });
      emitLog(
        runtime,
        traceId,
        {
          level: timeout ? 'warn' : 'error',
          event: timeout ? 'callback.timeout' : 'callback.error',
          attributes: {
            'nl2charts.callback.hook': observation.hook,
            'nl2charts.callback.error_name': observation.errorName,
            ...(observation.errorCode === undefined ? {} : { 'nl2charts.error_code': observation.errorCode }),
          },
        },
        spanId,
      );
    },
    log: (observation) => {
      emitLog(runtime, traceId, observation, observation.spanId);
    },
  };
}

export interface StageMetrics {
  readonly started: number;
  readonly ok: number;
  readonly failed: number;
  readonly skipped: number;
  readonly totalMs: number;
  readonly maxMs: number;
}

export interface PurposeMetrics {
  readonly calls: number;
  readonly errors: number;
  readonly totalMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly reasoningTokens: number;
}

export interface LlmMetrics {
  readonly calls: number;
  readonly errors: number;
  /** Calls that succeeded without a usage block, so their tokens are unknown rather than zero. */
  readonly unbilled: number;
  readonly totalMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly reasoningTokens: number;
  readonly byPurpose: Readonly<Record<string, PurposeMetrics>>;
}

export interface TransportMetrics {
  readonly attempts: number;
  readonly retries: number;
  readonly errors: number;
  readonly httpStatuses: Readonly<Record<string, number>>;
}

export interface FailureMetrics {
  readonly total: number;
  readonly terminal: number;
  readonly byClass: Readonly<Partial<Record<FailureClass, number>>>;
  readonly byCode: Readonly<Partial<Record<ErrorCode, number>>>;
  readonly byStage: Readonly<Partial<Record<ExecutionStage, number>>>;
}

export interface ValidatorMetrics {
  readonly checks: number;
  readonly failures: number;
}

/** Validation counts; `failures` is the "result validation failure" signal dashboards alert on. */
export interface ValidationMetrics {
  readonly checks: number;
  readonly failures: number;
  readonly byValidator: Readonly<Record<string, ValidatorMetrics>>;
  readonly byTarget: Readonly<Record<string, number>>;
  readonly byReason: Readonly<Record<string, number>>;
}

export interface CallbackMetrics {
  readonly errors: number;
  readonly timeouts: number;
  readonly byHook: Readonly<Record<string, number>>;
}

/** Metrics for events that share one selected set of host dimension values. */
export interface DimensionGroup {
  readonly dimensions: Dimensions;
  readonly events: number;
  readonly traces: number;
  readonly stages: Readonly<Record<ExecutionStage, StageMetrics>>;
  readonly llm: LlmMetrics;
  readonly transport: TransportMetrics;
  readonly validation: ValidationMetrics;
  readonly callbacks: CallbackMetrics;
  readonly failures: FailureMetrics;
}

export interface ExecutionMetrics {
  readonly events: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly traces: number;
  readonly stages: Readonly<Record<ExecutionStage, StageMetrics>>;
  readonly llm: LlmMetrics;
  readonly transport: TransportMetrics;
  readonly failures: FailureMetrics;
  readonly validation: ValidationMetrics;
  readonly callbacks: CallbackMetrics;
  /** Empty unless `createMetricsCollector` was given `dimensionKeys`. */
  readonly groups: readonly DimensionGroup[];
  /** Events whose dimension group was not allocated because `maxGroups` was reached. */
  readonly overflowEvents: number;
}

export interface MetricsCollectorOptions {
  /** Host dimension keys to break down by; empty means totals only (the default). */
  readonly dimensionKeys?: readonly string[];
  /** Maximum distinct dimension groups kept; excess events count in `overflowEvents` only. */
  readonly maxGroups?: number;
}

export const DEFAULT_MAX_GROUPS = 256;

export interface MetricsCollector {
  /** Pass as `ObservabilityOptions.onEvent`, or as the `observability` option directly. */
  readonly onEvent: (event: ObservabilityEvent) => void;
  /** An immutable copy of everything observed since creation or the last reset. */
  readonly snapshot: () => ExecutionMetrics;
  readonly reset: () => void;
}

interface MutableStage {
  started: number;
  ok: number;
  failed: number;
  skipped: number;
  totalMs: number;
  maxMs: number;
}

interface MutablePurpose {
  calls: number;
  errors: number;
  totalMs: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
}

interface State {
  startedAt: number;
  updatedAt: number;
  events: number;
  traces: Set<string>;
  stages: Record<ExecutionStage, MutableStage>;
  llm: {
    calls: number;
    errors: number;
    unbilled: number;
    totalMs: number;
    promptTokens: number;
    completionTokens: number;
    cachedPromptTokens: number;
    reasoningTokens: number;
  };
  purposes: Map<string, MutablePurpose>;
  transport: { attempts: number; retries: number; errors: number };
  httpStatuses: Map<string, number>;
  failures: { total: number; terminal: number };
  byClass: Map<FailureClass, number>;
  byCode: Map<ErrorCode, number>;
  byStage: Map<ExecutionStage, number>;
  validation: {
    checks: number;
    failures: number;
    byValidator: Map<string, { checks: number; failures: number }>;
    byTarget: Map<string, number>;
    byReason: Map<string, number>;
  };
  callbacks: { errors: number; timeouts: number; byHook: Map<string, number> };
}

interface GroupEntry {
  readonly dimensions: Dimensions;
  readonly state: State;
}

function initialStage(): MutableStage {
  return { started: 0, ok: 0, failed: 0, skipped: 0, totalMs: 0, maxMs: 0 };
}

function initialState(): State {
  const stages = {} as Record<ExecutionStage, MutableStage>;
  for (const stage of EXECUTION_STAGES) stages[stage] = initialStage();
  const startedAt = Date.now();
  return {
    startedAt,
    updatedAt: startedAt,
    events: 0,
    traces: new Set<string>(),
    stages,
    llm: {
      calls: 0,
      errors: 0,
      unbilled: 0,
      totalMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedPromptTokens: 0,
      reasoningTokens: 0,
    },
    purposes: new Map<string, MutablePurpose>(),
    transport: { attempts: 0, retries: 0, errors: 0 },
    httpStatuses: new Map<string, number>(),
    failures: { total: 0, terminal: 0 },
    byClass: new Map<FailureClass, number>(),
    byCode: new Map<ErrorCode, number>(),
    byStage: new Map<ExecutionStage, number>(),
    validation: {
      checks: 0,
      failures: 0,
      byValidator: new Map<string, { checks: number; failures: number }>(),
      byTarget: new Map<string, number>(),
      byReason: new Map<string, number>(),
    },
    callbacks: { errors: 0, timeouts: 0, byHook: new Map<string, number>() },
  };
}

function emptyPurpose(): MutablePurpose {
  return { calls: 0, errors: 0, totalMs: 0, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, reasoningTokens: 0 };
}

function increment<K>(map: Map<K, number>, key: K): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Fold one event into a state. Shared by the totals state and every dimension group. */
function applyEvent(state: State, event: ObservabilityEvent): void {
  state.events += 1;
  state.updatedAt = Date.now();
  state.traces.add(event.traceId);
  if (event.kind === 'stage') {
    const bucket = state.stages[event.stage];
    if (event.phase === 'start') {
      bucket.started += 1;
      return;
    }
    const durationMs = event.durationMs ?? (event.endMs === undefined ? 0 : event.endMs - event.startMs);
    bucket.totalMs += durationMs;
    if (durationMs > bucket.maxMs) bucket.maxMs = durationMs;
    const status = event.status ?? 'ok';
    if (status === 'error') {
      bucket.failed += 1;
      state.failures.total += 1;
      if (event.terminal !== false) state.failures.terminal += 1;
      increment(state.byStage, event.stage);
      if (event.failureClass !== undefined) increment(state.byClass, event.failureClass);
      if (event.errorCode !== undefined) increment(state.byCode, event.errorCode);
      return;
    }
    if (status === 'skipped') {
      bucket.skipped += 1;
      return;
    }
    bucket.ok += 1;
    return;
  }
  if (event.kind === 'llm') {
    state.llm.calls += 1;
    state.llm.totalMs += event.durationMs;
    if (event.status === 'error') state.llm.errors += 1;
    if (event.status === 'ok' && event.usage === undefined) state.llm.unbilled += 1;
    const key = event.purpose ?? 'unlabelled';
    let purpose = state.purposes.get(key);
    if (purpose === undefined) {
      purpose = emptyPurpose();
      state.purposes.set(key, purpose);
    }
    purpose.calls += 1;
    purpose.totalMs += event.durationMs;
    if (event.status === 'error') purpose.errors += 1;
    if (event.usage !== undefined) {
      state.llm.promptTokens += event.usage.promptTokens;
      state.llm.completionTokens += event.usage.completionTokens;
      purpose.promptTokens += event.usage.promptTokens;
      purpose.completionTokens += event.usage.completionTokens;
      if (event.usage.cachedPromptTokens !== undefined) {
        state.llm.cachedPromptTokens += event.usage.cachedPromptTokens;
        purpose.cachedPromptTokens += event.usage.cachedPromptTokens;
      }
      if (event.usage.reasoningTokens !== undefined) {
        state.llm.reasoningTokens += event.usage.reasoningTokens;
        purpose.reasoningTokens += event.usage.reasoningTokens;
      }
    }
    return;
  }
  if (event.kind === 'transport') {
    state.transport.attempts += 1;
    if (event.status === 'error') state.transport.errors += 1;
    if (event.retrying === true) state.transport.retries += 1;
    if (event.httpStatus !== undefined) {
      const key = String(event.httpStatus);
      state.httpStatuses.set(key, (state.httpStatuses.get(key) ?? 0) + 1);
    }
    return;
  }
  if (event.kind === 'validation') {
    state.validation.checks += 1;
    const validator = state.validation.byValidator.get(event.validator) ?? { checks: 0, failures: 0 };
    validator.checks += 1;
    if (!event.ok) {
      state.validation.failures += 1;
      validator.failures += 1;
      increment(state.validation.byTarget, event.target);
      if (event.reason !== undefined) increment(state.validation.byReason, event.reason);
    }
    state.validation.byValidator.set(event.validator, validator);
    return;
  }
  if (event.kind === 'callback') {
    state.callbacks.errors += 1;
    if (event.timeout) state.callbacks.timeouts += 1;
    increment(state.callbacks.byHook, event.hook);
  }
  // Trace start/end events contribute only to the common event and trace counters above.
}

function snapshotState(state: State): Omit<ExecutionMetrics, 'groups' | 'overflowEvents'> {
  const stages = {} as Record<ExecutionStage, StageMetrics>;
  for (const stage of EXECUTION_STAGES) stages[stage] = { ...state.stages[stage] };
  const byPurpose: Record<string, PurposeMetrics> = {};
  for (const [key, value] of state.purposes) byPurpose[key] = { ...value };
  const byClass: Partial<Record<FailureClass, number>> = {};
  for (const [key, value] of state.byClass) byClass[key] = value;
  const byCode: Partial<Record<ErrorCode, number>> = {};
  for (const [key, value] of state.byCode) byCode[key] = value;
  const byStage: Partial<Record<ExecutionStage, number>> = {};
  for (const [key, value] of state.byStage) byStage[key] = value;
  const byValidator: Record<string, ValidatorMetrics> = {};
  for (const [key, value] of state.validation.byValidator) byValidator[key] = { ...value };
  return {
    events: state.events,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    traces: state.traces.size,
    stages,
    llm: { ...state.llm, byPurpose },
    transport: { ...state.transport, httpStatuses: Object.fromEntries(state.httpStatuses) },
    failures: { ...state.failures, byClass, byCode, byStage },
    validation: {
      checks: state.validation.checks,
      failures: state.validation.failures,
      byValidator,
      byTarget: Object.fromEntries(state.validation.byTarget),
      byReason: Object.fromEntries(state.validation.byReason),
    },
    callbacks: {
      errors: state.callbacks.errors,
      timeouts: state.callbacks.timeouts,
      byHook: Object.fromEntries(state.callbacks.byHook),
    },
  };
}

/**
 * Fold an event stream into metrics.
 *
 * The collector is intentionally passive: it counts what the stream says (including a manual
 * event a host feeds it), and `snapshot()` returns fresh objects so a reader cannot mutate the
 * counters behind the next read. Without `dimensionKeys` it keeps totals only, at zero extra
 * allocation per event; with them it keeps one bounded group per distinct selected dimension set
 * and counts events beyond `maxGroups` in `overflowEvents` rather than allocating.
 */
export function createMetricsCollector(options: MetricsCollectorOptions = {}): MetricsCollector {
  let state = initialState();
  const dimensionKeys = [...new Set((options.dimensionKeys ?? []).map((key) => key.toLowerCase()))].sort();
  const requestedGroups = options.maxGroups;
  const maxGroups =
    requestedGroups !== undefined && Number.isFinite(requestedGroups) && requestedGroups >= 1
      ? Math.floor(requestedGroups)
      : DEFAULT_MAX_GROUPS;
  const groups = new Map<string, GroupEntry>();
  let overflowEvents = 0;

  return {
    onEvent: (event) => {
      applyEvent(state, event);
      if (dimensionKeys.length === 0) return;
      const source = event.dimensions ?? {};
      const key = dimensionKey(source, dimensionKeys);
      let entry = groups.get(key);
      if (entry === undefined) {
        if (groups.size >= maxGroups) {
          overflowEvents += 1;
          return;
        }
        const selected: Record<string, string | number | boolean> = {};
        for (const name of dimensionKeys) {
          if (name in source) {
            const value = source[name];
            if (value !== undefined) selected[name] = value;
          }
        }
        entry = { dimensions: selected, state: initialState() };
        groups.set(key, entry);
      }
      applyEvent(entry.state, event);
    },
    snapshot: () => {
      const groupsSnapshot: DimensionGroup[] = [];
      for (const entry of groups.values()) {
        const base = snapshotState(entry.state);
        groupsSnapshot.push({
          dimensions: { ...entry.dimensions },
          events: base.events,
          traces: base.traces,
          stages: base.stages,
          llm: base.llm,
          transport: base.transport,
          validation: base.validation,
          callbacks: base.callbacks,
          failures: base.failures,
        });
      }
      return { ...snapshotState(state), groups: groupsSnapshot, overflowEvents };
    },
    reset: () => {
      state = initialState();
      groups.clear();
      overflowEvents = 0;
    },
  };
}
