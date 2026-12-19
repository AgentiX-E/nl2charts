/**
 * Execution observability shared by every package.
 *
 * Three questions a host asks about a query, answered from one contract:
 *
 * 1. **What is happening right now?** `onEvent` receives a stage's start and end as they happen,
 *    nested by `parentSpanId`, so a UI can show progress before an answer exists.
 * 2. **Why did it fail?** `onFailure` receives every failed stage attempt with its stage,
 *    `failureClass`, error code, attempt number and whether that attempt ended the operation
 *    (`terminal`), so an alert can distinguish "repaired a bad statement" from "the request died".
 * 3. **What did it cost?** `createMetricsCollector()` folds the same event stream into an
 *    immutable snapshot: stage durations, LLM calls and tokens by purpose, transport retries and
 *    failures by class/code/stage.
 *
 * Two invariants make observation safe to install in production. A handler that throws is
 * swallowed: observability never takes down a query. And a stage that is skipped emits two
 * events, never one: a start without an end is a query that died, and the reader must be able
 * to tell the difference.
 */
import type { ErrorCode } from './errors.js';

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

/** Attributes on an event. Values are scalars so an event serialises to JSON unchanged. */
export type EventAttrs = Readonly<Record<string, string | number | boolean | null>>;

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
}

export type ObservabilityEvent = StageEvent | LlmCallEvent | TransportEvent;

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
}

/** Callbacks every surface accepts. A handler that throws is ignored. */
export interface ObservabilityOptions {
  readonly onEvent?: (event: ObservabilityEvent) => void;
  readonly onFailure?: (failure: FailureEvent) => void;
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
  readonly attrs?: EventAttrs;
}

export interface ObservationSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly stage: ExecutionStage;
  /** Open a child stage; its `parentSpanId` is this span's `spanId`. */
  readonly start: (stage: ExecutionStage, attrs?: EventAttrs, options?: { readonly attempt?: number }) => ObservationSpan;
  /** End this stage. Calling it without a result ends it as `ok`. */
  readonly end: (result?: StageEnd) => void;
  /** Record an LLM call performed beneath this stage. */
  readonly llm: (observation: LlmObservation) => void;
}

export interface Observer {
  readonly traceId: string;
  readonly start: (stage: ExecutionStage, attrs?: EventAttrs, options?: { readonly attempt?: number }) => ObservationSpan;
  /** Record one transport attempt (used by `createHttpProvider`). */
  readonly transport: (observation: TransportObservation) => void;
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
      });
    } catch {
      // Failure handlers are isolated on the same rule as event handlers.
    }
  }
}

let traceSequence = 0;
let spanSequence = 0;

function nextTraceId(): string {
  traceSequence += 1;
  return `trace-${traceSequence.toString(16).padStart(6, '0')}`;
}

function nextSpanId(stage: string): string {
  spanSequence += 1;
  return `span-${stage}-${spanSequence.toString(16)}`;
}

const NOOP_SPAN: ObservationSpan = {
  traceId: '',
  spanId: '',
  stage: 'validate',
  start: () => NOOP_SPAN,
  end: () => {},
  llm: () => {},
};

const NOOP_OBSERVER: Observer = {
  traceId: '',
  start: () => NOOP_SPAN,
  transport: () => {},
};

function openSpan(
  observability: ObservabilityOptions,
  traceId: string,
  parentSpanId: string | undefined,
  stage: ExecutionStage,
  attrs: EventAttrs | undefined,
  attempt: number | undefined,
): ObservationSpan {
  const spanId = nextSpanId(stage);
  const startMs = Date.now();
  dispatch(observability, {
    kind: 'stage',
    traceId,
    spanId,
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    stage,
    phase: 'start',
    startMs,
    ...(attempt === undefined ? {} : { attempt }),
    ...(attrs === undefined ? {} : { attrs }),
  });
  return {
    traceId,
    spanId,
    stage,
    start: (childStage, childAttrs, childOptions) =>
      openSpan(observability, traceId, spanId, childStage, childAttrs, childOptions?.attempt),
    end: (result = {}) => {
      const endMs = Date.now();
      const status = result.status ?? 'ok';
      const merged =
        attrs === undefined ? result.attrs : result.attrs === undefined ? attrs : { ...attrs, ...result.attrs };
      dispatch(observability, {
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
      });
    },
    llm: (observation) => {
      dispatch(observability, {
        kind: 'llm',
        traceId,
        spanId: nextSpanId('llm'),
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
      });
    },
  };
}

/**
 * Create an observer bound to one trace.
 *
 * Without callbacks this returns a shared no-op observer, so an unconfigured deployment pays no
 * allocation and no branch. Every call to `createObserver` starts a new trace unless the caller
 * reuses the same observer for child stages.
 */
export function createObserver(observability?: ObservabilityOptions): Observer {
  if (observability === undefined || (observability.onEvent === undefined && observability.onFailure === undefined)) {
    return NOOP_OBSERVER;
  }
  const traceId = nextTraceId();
  return {
    traceId,
    start: (stage, attrs, options) => openSpan(observability, traceId, undefined, stage, attrs, options?.attempt),
    transport: (observation) => {
      dispatch(observability, {
        kind: 'transport',
        traceId,
        spanId: nextSpanId('transport'),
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
      });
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

export interface ExecutionMetrics {
  readonly events: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly traces: number;
  readonly stages: Readonly<Record<ExecutionStage, StageMetrics>>;
  readonly llm: LlmMetrics;
  readonly transport: TransportMetrics;
  readonly failures: FailureMetrics;
}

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
  };
}

function emptyPurpose(): MutablePurpose {
  return { calls: 0, errors: 0, totalMs: 0, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, reasoningTokens: 0 };
}

function increment<K>(map: Map<K, number>, key: K): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/**
 * Fold an event stream into metrics.
 *
 * The collector is intentionally passive: it counts what the stream says (including a manual
 * event a host feeds it), and `snapshot()` returns fresh objects so a reader cannot mutate the
 * counters behind the next read. Start events update `started`; end events update the outcome
 * and duration; every event updates `events`, `updatedAt` and the distinct-`traceId` count.
 */
export function createMetricsCollector(): MetricsCollector {
  let state = initialState();
  return {
    onEvent: (event) => {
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
      state.transport.attempts += 1;
      if (event.status === 'error') state.transport.errors += 1;
      if (event.retrying === true) state.transport.retries += 1;
      if (event.httpStatus !== undefined) {
        const key = String(event.httpStatus);
        state.httpStatuses.set(key, (state.httpStatuses.get(key) ?? 0) + 1);
      }
    },
    snapshot: () => {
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
      return {
        events: state.events,
        startedAt: state.startedAt,
        updatedAt: state.updatedAt,
        traces: state.traces.size,
        stages,
        llm: { ...state.llm, byPurpose },
        transport: { ...state.transport, httpStatuses: Object.fromEntries(state.httpStatuses) },
        failures: { ...state.failures, byClass, byCode, byStage },
      };
    },
    reset: () => {
      state = initialState();
    },
  };
}
