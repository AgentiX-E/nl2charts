/**
 * Pipeline node callbacks.
 *
 * Two planes, one rule for each:
 *
 * - **Observation** (`trace`, `observe`) runs synchronously at the point an event happens and is
 *   isolated: a throwing callback becomes a `CallbackErrorEvent` and never changes the result.
 * - **Intervention** (`prompt.augment`, `repair.hint`) is awaited at two narrow seams and bounded
 *   by a timeout; an empty, invalid, throwing or late answer is treated as no answer, so a prompt
 *   built with a silent callback is byte-identical to one built without it.
 *
 * No callback can edit SQL, a guard verdict, result rows or a semantic model: the runtime has no
 * channel for any of those. Surfaces call `startNode`, `validation` and `finishTrace`, so every
 * surface shares one dispatch loop instead of inventing its own.
 */
import { isNl2ChartsError } from './errors.js';
import type { ErrorCode } from './errors.js';
import { createObserver } from './observability.js';
import type {
  ExecutionStage,
  FailureClass,
  ObservabilityEvent,
  ObservabilityOptions,
  Observer,
} from './observability.js';
import { mergeDimensions, sanitizeDimensions } from './telemetry.js';
import type {
  CallbackErrorEvent,
  Dimensions,
  EventAttrs,
  PipelineSurface,
  TraceStatus,
  ValidationEvent,
  ValidationObservation,
} from './telemetry.js';
import { DEFAULT_TRACE_ID_GENERATOR } from './trace.js';
import type { TraceIdGenerator } from './trace.js';

/** Default timeout for awaited interceptors; `0` disables the library timeout. */
export const DEFAULT_CALLBACK_TIMEOUT_MS = 2000;

/** Closed vocabulary of pipeline nodes a surface may report. */
export const PIPELINE_NODES = [
  'request',
  'validate',
  'interpret',
  'plan',
  'prompt',
  'generate',
  'guard',
  'execute',
  'diagnose',
  'repair',
  'rewrite',
  'ground',
  'audit',
  'retry',
  'classify',
  'render',
  'semantic.compile',
  'semantic.lint',
  'chart.recommend',
  'chart.lint',
  'chart.render',
  'provider.call',
  'tool.call',
  'conversation.resolve',
] as const;

export type PipelineNode = (typeof PIPELINE_NODES)[number];

export type NodeStatus = 'ok' | 'error' | 'skipped';

/**
 * Bounded, read-only payloads per node. No payload carries a full prompt, a result row or a
 * credential: a start payload holds what the node is about to do, and an end payload merges the
 * node's outcome fields over it.
 */
export interface PipelineNodePayloadMap {
  readonly request: {
    readonly surface: PipelineSurface;
    readonly question?: string;
    readonly schemaDigest?: string;
    readonly model?: string;
    readonly status?: string;
    readonly attempts?: number;
    readonly traceId?: string;
  };
  readonly validate: {
    readonly validator?: string;
    readonly target?: string;
    readonly ok?: boolean;
    readonly reason?: string;
    readonly issues?: readonly string[];
  };
  readonly interpret: { readonly attempt?: number; readonly model?: string; readonly ok?: boolean; readonly chars?: number };
  readonly plan: { readonly attempt?: number; readonly model?: string; readonly ok?: boolean; readonly chars?: number };
  readonly prompt: { readonly attempt?: number; readonly model?: string; readonly ok?: boolean; readonly chars?: number };
  readonly generate: {
    readonly attempt?: number;
    readonly provider?: string;
    readonly model?: string;
    readonly promptChars?: number;
    readonly sql?: string;
    readonly shape?: string;
    readonly truncated?: boolean;
  };
  readonly guard: { readonly attempt?: number; readonly sqlChars?: number; readonly ok?: boolean; readonly reason?: string; readonly sql?: string };
  readonly execute: {
    readonly attempt?: number;
    readonly engine?: string;
    readonly dialect?: string;
    readonly ok?: boolean;
    readonly rowCount?: number;
    readonly truncated?: boolean;
    readonly durationMs?: number;
  };
  readonly diagnose: { readonly attempt?: number; readonly failureClass?: FailureClass; readonly errorCode?: string };
  readonly repair: { readonly attempt?: number; readonly failureClass?: FailureClass; readonly errorCode?: string; readonly sql?: string; readonly ok?: boolean };
  readonly rewrite: { readonly attempt?: number; readonly fired?: boolean; readonly changedCount?: number };
  readonly ground: { readonly attempt?: number; readonly fired?: boolean; readonly changedCount?: number };
  readonly audit: { readonly attempt?: number; readonly fired?: boolean; readonly changedCount?: number };
  readonly retry: { readonly attempt?: number; readonly reason?: string; readonly willRetry?: boolean };
  readonly classify: { readonly label?: string; readonly ok?: boolean };
  readonly render: { readonly mark?: string; readonly renderable?: boolean; readonly lintCount?: number };
  readonly 'semantic.compile': { readonly target?: string; readonly metricCount?: number; readonly ok?: boolean; readonly statementChars?: number };
  readonly 'semantic.lint': { readonly metricCount?: number; readonly errors?: number; readonly warnings?: number };
  readonly 'chart.recommend': { readonly rows?: number; readonly columns?: number; readonly mark?: string };
  readonly 'chart.lint': { readonly rows?: number; readonly columns?: number; readonly lintCount?: number };
  readonly 'chart.render': { readonly rows?: number; readonly columns?: number; readonly mark?: string; readonly renderable?: boolean };
  readonly 'provider.call': {
    readonly provider?: string;
    readonly model?: string;
    readonly purpose?: string;
    readonly status?: string;
    readonly durationMs?: number;
  };
  readonly 'tool.call': { readonly tool?: string; readonly ok?: boolean; readonly errorCode?: string };
  readonly 'conversation.resolve': {
    readonly sessionId?: string;
    readonly hasQuery?: boolean;
    readonly resolvedBy?: string;
    readonly standaloneQuestion?: string;
  };
}

export interface NodeHookContext<N extends PipelineNode = PipelineNode> {
  readonly node: N;
  readonly surface: PipelineSurface;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly attempt?: number;
  readonly startedAt: number;
  readonly dimensions: Dimensions;
  readonly payload: PipelineNodePayloadMap[N];
  /** End fields are present on the context handed to the `'end'` phase. */
  readonly endedAt?: number;
  readonly durationMs?: number;
  readonly status?: NodeStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
}

export interface NodeHookEndContext<N extends PipelineNode = PipelineNode> extends NodeHookContext<N> {
  readonly endedAt: number;
  readonly durationMs: number;
  readonly status: NodeStatus;
}

export type NodeObserver<N extends PipelineNode = PipelineNode> = (
  ctx: NodeHookContext<N>,
  phase: 'start' | 'end',
) => void;

export type NodeCallbacks = { readonly [N in PipelineNode]?: readonly NodeObserver<N>[] };

/** One rendered prompt block a host wants the pipeline to include. */
export interface PromptBlock {
  readonly heading: string;
  readonly text: string;
  readonly placement?: 'before-question' | 'after-diagnostics' | 'repair';
}

export interface PromptAugment {
  readonly blocks: readonly PromptBlock[];
  readonly source?: string;
}

export interface RepairHint {
  readonly block: PromptBlock;
  readonly source?: string;
}

/** What an interceptor knows about the request at the seam it is called. */
export interface PromptInterceptContext {
  readonly surface: PipelineSurface;
  readonly traceId: string;
  readonly question: string;
  readonly schemaDigest?: string;
  readonly attempt: number;
  readonly phase: 'generate' | 'repair';
  readonly failureClass?: FailureClass;
  readonly errorCode?: ErrorCode;
  readonly diagnosis?: string;
  readonly dimensions: Dimensions;
  readonly signal?: AbortSignal;
}

export interface TraceCallbackContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly surface: PipelineSurface;
  readonly startMs: number;
  readonly question?: string;
  readonly schemaDigest?: string;
  readonly dimensions: Dimensions;
  readonly attrs?: EventAttrs;
}

export interface TraceEndCallbackContext extends TraceCallbackContext {
  readonly endMs: number;
  readonly durationMs: number;
  readonly status: TraceStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
}

export interface ResultCallbackContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly surface: PipelineSurface;
  readonly durationMs: number;
  readonly sql?: string;
  readonly rowCount?: number;
  readonly columns?: readonly string[];
  readonly attempts?: number;
  readonly question?: string;
  readonly dimensions: Dimensions;
}

export interface ErrorCallbackContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly surface: PipelineSurface;
  readonly status: 'error' | 'refused' | 'aborted';
  readonly durationMs: number;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
  readonly stage?: ExecutionStage;
  readonly question?: string;
  readonly dimensions: Dimensions;
}

export interface PipelineCallbacks {
  readonly trace?: {
    readonly start?: (ctx: TraceCallbackContext) => void;
    readonly end?: (ctx: TraceEndCallbackContext) => void;
  };
  readonly observe?: {
    readonly node?: NodeCallbacks;
    readonly validation?: (event: ValidationEvent) => void;
    /** Called once when a successful result is final, immediately before it is returned. */
    readonly result?: (ctx: ResultCallbackContext) => void;
    /** Called once on a terminal failure, refusal or abort. */
    readonly error?: (ctx: ErrorCallbackContext) => void;
    readonly callbackError?: (event: CallbackErrorEvent) => void;
  };
  readonly prompt?: {
    readonly augment?: (
      ctx: PromptInterceptContext,
    ) => PromptAugment | undefined | Promise<PromptAugment | undefined>;
  };
  readonly repair?: {
    readonly hint?: (
      ctx: PromptInterceptContext,
    ) => RepairHint | string | undefined | Promise<RepairHint | string | undefined>;
  };
  /** Timeout for awaited interceptors; `0` disables it; defaults to 2000ms. */
  readonly timeoutMs?: number;
  /** When true (default), an invalid interceptor result is rejected whole and treated as empty. */
  readonly validateResults?: boolean;
}

export interface TraceStartInput {
  readonly question?: string;
  readonly schemaDigest?: string;
  readonly attrs?: EventAttrs;
}

export interface TraceEndInput {
  readonly status?: TraceStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
  readonly attrs?: EventAttrs;
  readonly sql?: string;
  readonly rowCount?: number;
  readonly columns?: readonly string[];
  readonly attempts?: number;
  readonly stage?: ExecutionStage;
}

export interface TraceScope {
  readonly traceId: string;
  readonly spanId: string;
  readonly surface: PipelineSurface;
  readonly startMs: number;
}

export interface NodeEndInput<N extends PipelineNode> {
  readonly payload?: Partial<PipelineNodePayloadMap[N]>;
  readonly status?: NodeStatus;
  readonly errorCode?: ErrorCode;
  readonly failureClass?: FailureClass;
}

export interface NodeScope<N extends PipelineNode> {
  readonly node: N;
  readonly spanId: string;
  readonly startedAt: number;
  readonly end: (input?: NodeEndInput<N>) => void;
}

export interface CallbackRuntime {
  /** W3C trace id, or `''` when the runtime is the shared no-op. */
  readonly traceId: string;
  readonly enabled: boolean;
  readonly observer: Observer;
  readonly surface: PipelineSurface;
  /** Sanitised host dimensions merged from the options and the per-request layer. */
  readonly dimensions: Dimensions;
  readonly startTrace: (surface: PipelineSurface, input?: TraceStartInput) => TraceScope;
  readonly startNode: <N extends PipelineNode>(
    node: N,
    payload: PipelineNodePayloadMap[N],
    opts?: { readonly attempt?: number; readonly parentSpanId?: string },
  ) => NodeScope<N>;
  readonly validation: (input: ValidationObservation) => void;
  readonly runPromptAugment: (ctx: PromptInterceptContext) => Promise<PromptAugment | undefined>;
  readonly runRepairHint: (ctx: PromptInterceptContext) => Promise<string | undefined>;
  readonly finishTrace: (scope: TraceScope, result?: TraceEndInput) => void;
}

export interface CallbackRuntimeOptions {
  readonly callbacks?: PipelineCallbacks;
  readonly observability?: ObservabilityOptions;
  readonly dimensions?: Dimensions;
  readonly traceContext?: ObservabilityOptions['traceContext'];
  readonly surface?: PipelineSurface;
  readonly idGenerator?: TraceIdGenerator;
  readonly clock?: () => number;
}

/**
 * Render one block in the same quoted shape as a recalled rule: a level-two heading, a blank
 * line, then every text line quoted. Empty heading or text renders to the empty string so a
 * silent block adds no bytes to a prompt.
 */
export function renderPromptBlock(block: PromptBlock): string {
  const heading = typeof block.heading === 'string' ? block.heading.trim() : '';
  const text = typeof block.text === 'string' ? block.text.trim() : '';
  if (heading === '' || text === '') return '';
  const quoted = text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `## ${heading}\n\n${quoted}`;
}

/** Render several blocks in order, separated by a blank line, dropping blocks that render empty. */
export function renderPromptBlocks(blocks: readonly PromptBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    const rendered = renderPromptBlock(block);
    if (rendered.length > 0) parts.push(rendered);
  }
  return parts.join('\n\n');
}

function errorNameOf(error: unknown): string {
  if (error instanceof Error) return error.constructor.name;
  return typeof error;
}

function errorCodeOf(error: unknown): ErrorCode | undefined {
  return isNl2ChartsError(error) ? error.code : undefined;
}

function validBlock(value: unknown): PromptBlock | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const heading = record['heading'];
  const text = record['text'];
  if (typeof heading !== 'string' || heading.trim() === '') return undefined;
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  const placement = record['placement'];
  if (placement !== undefined && placement !== 'before-question' && placement !== 'after-diagnostics' && placement !== 'repair') {
    return undefined;
  }
  return {
    heading,
    text,
    ...(placement === undefined ? {} : { placement: placement as PromptBlock['placement'] }),
  };
}

type Normalized<T> = { readonly valid: true; readonly value: T | undefined } | { readonly valid: false };

function normalizeAugment(raw: unknown, strict: boolean): Normalized<PromptAugment> {
  if (raw === undefined || raw === null) return { valid: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { valid: false };
  const record = raw as Record<string, unknown>;
  const blocks = record['blocks'];
  if (!Array.isArray(blocks)) return { valid: false };
  const kept: PromptBlock[] = [];
  for (const candidate of blocks as readonly unknown[]) {
    const block = validBlock(candidate);
    if (block === undefined) {
      if (strict) return { valid: false };
      continue;
    }
    kept.push(block);
  }
  if (kept.length === 0) return { valid: true, value: undefined };
  const source = record['source'];
  return {
    valid: true,
    value: { blocks: kept, ...(typeof source === 'string' ? { source } : {}) },
  };
}

function normalizeRepairHint(raw: unknown, strict: boolean): Normalized<string> {
  if (raw === undefined || raw === null) return { valid: true, value: undefined };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return { valid: true, value: trimmed === '' ? undefined : trimmed };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { valid: false };
  const record = raw as Record<string, unknown>;
  const block = validBlock(record['block']);
  if (block === undefined) {
    return strict ? { valid: false } : { valid: true, value: undefined };
  }
  const rendered = renderPromptBlock(block);
  return { valid: true, value: rendered === '' ? undefined : rendered };
}

type RaceOutcome<T> =
  | { readonly state: 'value'; readonly value: T }
  | { readonly state: 'timeout' }
  | { readonly state: 'aborted' }
  | { readonly state: 'error'; readonly error: unknown };

function raceWithTimeout<T>(source: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined): Promise<RaceOutcome<T>> {
  return new Promise<RaceOutcome<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => finish({ state: 'aborted' });
    const finish = (outcome: RaceOutcome<T>): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        finish({ state: 'aborted' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs > 0) timer = setTimeout(() => finish({ state: 'timeout' }), timeoutMs);
    source.then(
      (value) => finish({ state: 'value', value }),
      (error: unknown) => finish({ state: 'error', error }),
    );
  });
}

const NOOP_NODE_SCOPE: NodeScope<PipelineNode> = Object.freeze({
  node: 'request',
  spanId: '',
  startedAt: 0,
  end: () => {},
});

function createNoopRuntime(): CallbackRuntime {
  const observer = createObserver();
  const scope: TraceScope = Object.freeze({ traceId: '', spanId: '', surface: 'ask', startMs: 0 });
  return {
    traceId: '',
    enabled: false,
    observer,
    surface: 'ask',
    dimensions: {},
    startTrace: () => scope,
    startNode: <N extends PipelineNode>() => NOOP_NODE_SCOPE as unknown as NodeScope<N>,
    validation: () => {},
    runPromptAugment: async () => undefined,
    runRepairHint: async () => undefined,
    finishTrace: () => {},
  };
}

const NOOP_RUNTIME: CallbackRuntime = createNoopRuntime();

/**
 * Build the dispatcher one request uses. Without handlers and without callbacks this returns a
 * shared no-op runtime whose trace id is empty, so an unconfigured surface allocates nothing.
 */
export function createCallbackRuntime(options: CallbackRuntimeOptions = {}): CallbackRuntime {
  const callbacks = options.callbacks;
  const user = options.observability;
  const hasCallbacks = callbacks !== undefined && Object.keys(callbacks).length > 0;
  const hasUserHandlers =
    user !== undefined && (user.onEvent !== undefined || user.onFailure !== undefined || user.onLog !== undefined);
  if (!hasCallbacks && !hasUserHandlers) return NOOP_RUNTIME;

  const clock = options.clock ?? Date.now;
  const generator = options.idGenerator ?? user?.idGenerator ?? DEFAULT_TRACE_ID_GENERATOR;
  const traceContext = options.traceContext ?? user?.traceContext;
  const mergedDimensions = mergeDimensions(user?.dimensions, options.dimensions);
  const dimensions = sanitizeDimensions(mergedDimensions, user?.limits?.dimensions).dimensions;

  let currentSurface: PipelineSurface = options.surface ?? 'ask';
  let activeTrace: { readonly scope: TraceScope; readonly base: TraceCallbackContext } | undefined;
  const finishedScopes = new WeakSet<TraceScope>();

  // `observer` is assigned once `forward` exists; callbacks report through it.
  let observer: Observer = createObserver();

  const reportCallbackError = (
    hook: string,
    errorName: string,
    extra?: { readonly timeout?: boolean; readonly errorCode?: ErrorCode },
  ): void => {
    observer.callbackError({
      hook,
      errorName,
      ...(extra?.timeout === true ? { timeout: true } : {}),
      ...(extra?.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
    });
  };

  const isolate = (hook: string, run: () => void): void => {
    try {
      run();
    } catch (error) {
      reportCallbackError(hook, errorNameOf(error), {
        ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) as ErrorCode }),
      });
    }
  };

  const userOnEvent = user?.onEvent;
  const observeValidation = callbacks?.observe?.validation;
  const observeCallbackError = callbacks?.observe?.callbackError;
  const forwardEvent = (event: ObservabilityEvent): void => {
    if (userOnEvent !== undefined) {
      try {
        userOnEvent(event);
      } catch {
        // The observer isolates its handlers; one failing consumer must not starve the next.
      }
    }
    if (event.kind === 'validation' && observeValidation !== undefined) {
      isolate('observe.validation', () => observeValidation(event));
    }
    if (
      event.kind === 'callback' &&
      observeCallbackError !== undefined &&
      event.hook !== 'observe.callbackError'
    ) {
      isolate('observe.callbackError', () => observeCallbackError(event));
    }
  };

  const effective: ObservabilityOptions = {
    ...(user ?? {}),
    ...(Object.keys(mergedDimensions).length === 0 ? {} : { dimensions: mergedDimensions }),
    idGenerator: generator,
    ...(traceContext === undefined ? {} : { traceContext }),
    ...(callbacks !== undefined || userOnEvent !== undefined ? { onEvent: forwardEvent } : {}),
  };
  observer = createObserver(effective);
  const { traceId } = observer;

  const startTrace = (surface: PipelineSurface, input?: TraceStartInput): TraceScope => {
    currentSurface = surface;
    const startMs = clock();
    const base: TraceCallbackContext = {
      traceId,
      spanId: observer.spanId,
      ...(observer.parentSpanId === undefined ? {} : { parentSpanId: observer.parentSpanId }),
      surface,
      startMs,
      ...(input?.question === undefined ? {} : { question: input.question }),
      ...(input?.schemaDigest === undefined ? {} : { schemaDigest: input.schemaDigest }),
      dimensions,
      ...(input?.attrs === undefined ? {} : { attrs: input.attrs }),
    };
    observer.trace({
      phase: 'start',
      surface,
      startMs,
      ...(input?.attrs === undefined ? {} : { attrs: input.attrs }),
    });
    const traceStart = callbacks?.trace?.start;
    if (traceStart !== undefined) isolate('trace.start', () => traceStart(base));
    const scope: TraceScope = Object.freeze({ traceId, spanId: observer.spanId, surface, startMs });
    activeTrace = { scope, base };
    return scope;
  };

  const finishTrace = (scope: TraceScope, result: TraceEndInput = {}): void => {
    if (finishedScopes.has(scope)) return;
    finishedScopes.add(scope);
    const endMs = clock();
    const durationMs = Math.max(0, endMs - scope.startMs);
    const status = result.status ?? 'ok';
    observer.trace({
      phase: 'end',
      surface: scope.surface,
      startMs: scope.startMs,
      endMs,
      status,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(result.failureClass === undefined ? {} : { failureClass: result.failureClass }),
      ...(result.attrs === undefined ? {} : { attrs: result.attrs }),
    });
    const base: TraceCallbackContext =
      activeTrace !== undefined && activeTrace.scope === scope
        ? activeTrace.base
        : {
            traceId: scope.traceId,
            spanId: scope.spanId,
            surface: scope.surface,
            startMs: scope.startMs,
            dimensions,
          };
    const endContext: TraceEndCallbackContext = {
      ...base,
      endMs,
      durationMs,
      status,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(result.failureClass === undefined ? {} : { failureClass: result.failureClass }),
    };
    const traceEnd = callbacks?.trace?.end;
    if (traceEnd !== undefined) isolate('trace.end', () => traceEnd(endContext));
    if (status === 'ok') {
      const onResult = callbacks?.observe?.result;
      if (onResult !== undefined) {
        const context: ResultCallbackContext = {
          traceId: base.traceId,
          spanId: base.spanId,
          surface: base.surface,
          durationMs,
          dimensions,
          ...(base.question === undefined ? {} : { question: base.question }),
          ...(result.sql === undefined ? {} : { sql: result.sql }),
          ...(result.rowCount === undefined ? {} : { rowCount: result.rowCount }),
          ...(result.columns === undefined ? {} : { columns: result.columns }),
          ...(result.attempts === undefined ? {} : { attempts: result.attempts }),
        };
        isolate('observe.result', () => onResult(context));
      }
      return;
    }
    const onError = callbacks?.observe?.error;
    if (onError !== undefined) {
      const errorStatus: ErrorCallbackContext['status'] =
        status === 'refused' ? 'refused' : status === 'aborted' ? 'aborted' : 'error';
      const context: ErrorCallbackContext = {
        traceId: base.traceId,
        spanId: base.spanId,
        surface: base.surface,
        status: errorStatus,
        durationMs,
        dimensions,
        ...(base.question === undefined ? {} : { question: base.question }),
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
        ...(result.failureClass === undefined ? {} : { failureClass: result.failureClass }),
        ...(result.stage === undefined ? {} : { stage: result.stage }),
      };
      isolate('observe.error', () => onError(context));
    }
  };

  const startNode = <N extends PipelineNode>(
    node: N,
    payload: PipelineNodePayloadMap[N],
    nodeOptions?: { readonly attempt?: number; readonly parentSpanId?: string },
  ): NodeScope<N> => {
    const observers = callbacks?.observe?.node?.[node] as readonly NodeObserver<N>[] | undefined;
    if (observers === undefined || observers.length === 0) return NOOP_NODE_SCOPE as unknown as NodeScope<N>;
    const startedAt = clock();
    const spanId = generator.spanId();
    const payloadRecord = payload as Readonly<Record<string, unknown>>;
    const attempt =
      nodeOptions?.attempt ??
      (typeof payloadRecord['attempt'] === 'number' ? payloadRecord['attempt'] : undefined);
    const baseContext: NodeHookContext<N> = Object.freeze({
      node,
      surface: currentSurface,
      traceId,
      spanId,
      parentSpanId: nodeOptions?.parentSpanId ?? observer.spanId,
      ...(attempt === undefined ? {} : { attempt }),
      startedAt,
      dimensions,
      payload: Object.freeze({ ...payload }),
    }) as NodeHookContext<N>;
    for (const hook of observers) isolate(`node.${node}.start`, () => hook(baseContext, 'start'));
    let ended = false;
    const end = (endInput: NodeEndInput<N> = {}): void => {
      if (ended) return;
      ended = true;
      const endedAt = clock();
      const endContext = Object.freeze({
        ...baseContext,
        payload: Object.freeze({ ...payload, ...(endInput.payload ?? {}) }),
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        status: endInput.status ?? 'ok',
        ...(endInput.errorCode === undefined ? {} : { errorCode: endInput.errorCode }),
        ...(endInput.failureClass === undefined ? {} : { failureClass: endInput.failureClass }),
      }) as NodeHookContext<N>;
      for (const hook of observers) isolate(`node.${node}.end`, () => hook(endContext, 'end'));
    };
    return Object.freeze({ node, spanId, startedAt, end });
  };

  const runIntercept = async <IN, OUT>(
    hook: string,
    ctx: PromptInterceptContext,
    invoke: () => IN,
    normalize: (value: unknown, strict: boolean) => Normalized<OUT>,
  ): Promise<OUT | undefined> => {
    if (ctx.signal?.aborted === true) return undefined;
    const timeoutMs = callbacks?.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
    const strict = callbacks?.validateResults !== false;
    const source = new Promise<IN>((resolve) => {
      resolve(invoke());
    });
    const outcome = await raceWithTimeout(source, timeoutMs, ctx.signal);
    if (outcome.state === 'timeout') {
      reportCallbackError(hook, 'TimeoutError', { timeout: true });
      return undefined;
    }
    if (outcome.state === 'aborted') {
      reportCallbackError(hook, 'AbortError');
      return undefined;
    }
    if (outcome.state === 'error') {
      reportCallbackError(hook, errorNameOf(outcome.error), {
        ...(errorCodeOf(outcome.error) === undefined ? {} : { errorCode: errorCodeOf(outcome.error) as ErrorCode }),
      });
      return undefined;
    }
    const normalized = normalize(outcome.value, strict);
    if (!normalized.valid) {
      reportCallbackError(hook, 'TypeError', { errorCode: 'NL2C_E_CONTRACT_VIOLATION' });
      return undefined;
    }
    return normalized.value;
  };

  return {
    traceId,
    enabled: true,
    observer,
    get surface() {
      return currentSurface;
    },
    dimensions,
    startTrace,
    startNode,
    validation: (input) => {
      observer.validation(input);
    },
    runPromptAugment: async (ctx) => {
      const augment = callbacks?.prompt?.augment;
      if (augment === undefined) return undefined;
      return runIntercept('prompt.augment', ctx, () => augment(ctx), normalizeAugment);
    },
    runRepairHint: async (ctx) => {
      const hint = callbacks?.repair?.hint;
      if (hint === undefined) return undefined;
      return runIntercept('repair.hint', ctx, () => hint(ctx), normalizeRepairHint);
    },
    finishTrace,
  };
}
