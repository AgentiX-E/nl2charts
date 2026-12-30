/**
 * Host-side connector fixture: a memory flywheel driven by nl2charts observability.
 *
 * ## Where this lives, and why not in a package
 *
 * This file is **not** shipped. It is a host-side fixture under `test/fixtures/microglia/`, next
 * to the compatibility test that runs it against the real linked `@agentix-e/microglia` package
 * in the CI gate suite. The product packages expose only the generic seams it consumes — the
 * observability callbacks, `PipelineOptions.onTraceStart`, `PipelineOptions.recallOnFailure`,
 * `PromptOptions.knowledge` and `AskResult.traceId` — and know nothing about microglia. A host
 * that embeds a memory flywheel owns this connector: copy the fixture, or write your own against
 * the same seams, in the host repository where the choice of memory product belongs.
 *
 * ## What this connector is, and what it deliberately is not
 *
 * `nl2charts` already emits every fact a memory layer needs through its observability
 * contract: the attempt a stage belongs to, whether a failure ended the operation
 * (`terminal`), the failure class, the error code, and the trace a request runs under.
 * What a host still needs is a way to turn those facts into the lifecycle a feedback
 * flywheel consumes — an immutable run per attempt, a task per request, an outcome per
 * run — and a way to put a recalled rule in front of the model at the one moment it
 * helps. This fixture is that adapter and occupies neither side's domain:
 *
 *  - It imports **no** part of microglia. `MicrogliaHost` is a structural contract that
 *    the real package satisfies, so a host can run today while microglia is still
 *    pre-release and link the built package locally. The moment the package is published
 *    on npm, the same object is passed without a code change.
 *  - It teaches microglia **no** SQL or chart vocabulary. Domain knowledge stays in the
 *    host (scope fields, interpreter, edit semantics); the bridge only forwards request
 *    context and failure classes.
 *  - It never throws into a query. Observability callbacks, recall and persistence are
 *    isolated on the same rule the rest of the observability contract follows: a memory
 *    layer that fails changes a log line, not a statement.
 *
 * ## The lifecycle it writes
 *
 * One `ask` (one trace) opens one microglia task; every generation attempt (`generate`,
 * then each `repair`) is one attempt run under that task. Failed attempts are completed
 * with their failure class as the outcome code — the cheapest and strongest label
 * microglia has, and the one the rule interpreter turns into a negative scoped by
 * `reasonCode`. A terminal failure decides the task `abandoned`; a recorded answer
 * completes the final run with the SQL text and decides the task `accepted`. A user
 * correction, rating or clarification is recorded against that final run through the
 * bridge's feedback methods.
 *
 * ## Why recall happens after a failure
 *
 * The public text-to-SQL measurement microglia documents is explicit: a pack placed
 * before the first answer costs accuracy (-3.7pp on BIRD Mini-Dev, four significant
 * runs), while the same pack placed after a failed answer costs nothing (0.0pp across six
 * runs). The bridge therefore exposes `recallOnFailure`, wired to
 * `PipelineOptions.recallOnFailure`: the pipeline calls it for a non-terminal failure,
 * the bridge recalls keyed by the failure class (`scope.reasonCode`), and the returned
 * block is appended to the repair turn only. A pack that is empty — or a store that
 * cannot corroborate anything — returns `undefined`, so the repair prompt is then
 * byte-identical to the one without memory.
 */
import type {
  Dimensions,
  ErrorCode,
  ErrorCallbackContext,
  FailureClass,
  FailureEvent,
  NodeHookContext,
  ObservabilityEvent,
  ObservabilityOptions,
  PipelineCallbacks,
  ResultCallbackContext,
  TraceCallbackContext,
} from '@agentix-e/nl2charts-spec';
import type { RepairFailure, SchemaTable, TraceStart } from '@agentix-e/nl2charts-ai';

/** The JSON shape microglia's public contract accepts, declared locally so nothing is imported. */
export type MicrogliaJson =
  | null
  | boolean
  | number
  | string
  | MicrogliaJson[]
  | { [key: string]: MicrogliaJson };

export type MicrogliaJsonObject = { [key: string]: MicrogliaJson };

/** The subset of a rendered pack the bridge reads. */
export interface MicrogliaKnowledgePack {
  readonly rendered: string;
  readonly ids: readonly string[];
  readonly hash: string;
  readonly tokens: number;
  readonly truncated?: number;
  readonly suppressed?: string;
}

/** Scope dimensions a host fills; every present key must match on both sides. */
export interface MicrogliaKnowledgeScope {
  readonly task: string;
  readonly domain?: string;
  readonly schemaDigest?: string;
  readonly intent?: string;
  readonly field?: string;
  readonly reasonCode?: string;
}

export interface MicrogliaRecallQuery {
  readonly task: string;
  readonly text: string;
  readonly scope?: Omit<MicrogliaKnowledgeScope, 'task'>;
  readonly budget?: number;
  readonly limit?: number;
  readonly minCoverage?: number;
  readonly anchoring?: 'lexical' | 'scope';
  readonly minEvidence?: number;
}

export interface MicrogliaFeedbackOptions {
  readonly actor?: { readonly type: 'user' | 'system' | 'evaluator' | 'verifier'; readonly idHash?: string };
  readonly at?: number;
  readonly trustCeiling?: number;
}

export interface MicrogliaRunHandle {
  readonly id: string;
  complete(output: MicrogliaJson, meta?: MicrogliaJsonObject): Promise<unknown>;
  outcome(ok: boolean, code?: string, detail?: string, options?: MicrogliaFeedbackOptions): Promise<unknown>;
  edit(after: MicrogliaJson, options?: MicrogliaFeedbackOptions & { readonly note?: string }): Promise<unknown>;
  rate(
    value: 'up' | 'down',
    reasons?: readonly string[],
    options?: MicrogliaFeedbackOptions & { readonly comment?: string },
  ): Promise<unknown>;
  clarify(question: string, answer: string, options?: MicrogliaFeedbackOptions): Promise<unknown>;
  abstain(reason: string, options?: MicrogliaFeedbackOptions): Promise<unknown>;
}

export interface MicrogliaAttemptStart {
  readonly attempt: number;
  readonly input: MicrogliaJsonObject;
  readonly pack?: MicrogliaKnowledgePack;
  readonly metadata?: MicrogliaJsonObject;
  readonly model?: string;
  readonly promptVersion?: string;
  readonly appVersion?: string;
  readonly domainPack?: string;
  readonly schemaDigest?: string;
}

export interface MicrogliaTaskHandle {
  readonly id: string;
  readonly taskType: string;
  begin(start: MicrogliaAttemptStart): MicrogliaRunHandle;
  complete(decision: {
    readonly status: 'accepted' | 'abandoned' | 'escalated';
    readonly finalRunId?: string;
    readonly reasonCode?: string;
  }): Promise<unknown>;
}

/** The slice of the microglia facade the bridge calls. The real `Microglia` satisfies it structurally. */
export interface MicrogliaHost {
  recall(query: MicrogliaRecallQuery): Promise<MicrogliaKnowledgePack>;
  openTask(open: { readonly taskId: string; readonly taskType: string; readonly sessionId?: string }): MicrogliaTaskHandle;
}

/** What a host may derive from the request when recall is keyed by a failure. */
export interface MicrogliaScopeInput {
  readonly question: string;
  readonly schemaDigest?: string;
  readonly failureClass?: FailureClass;
  readonly errorCode?: ErrorCode;
  /**
   * Host dimensions of the request, passed only so an explicit `scopeOf` may map the low-cardinality
   * keys it wants. The bridge never copies them into a recall scope on its own.
   */
  readonly dimensions?: Dimensions;
}

export interface MicrogliaBridgeOptions {
  /** The microglia facade (or the linked package's `Microglia` instance). */
  readonly microglia: MicrogliaHost;
  /** Task type recorded in microglia; defaults to `'query'`. */
  readonly task?: string;
  /** Session id passed to `openTask`, when the host has one. */
  readonly sessionId?: string;
  /** Provenance fields recorded on every run. */
  readonly model?: string;
  readonly promptVersion?: string;
  readonly appVersion?: string;
  /** Domain scope derived from the request; `task` and `reasonCode` are filled by the bridge. */
  readonly scopeOf?: (input: MicrogliaScopeInput) => Omit<MicrogliaKnowledgeScope, 'task' | 'reasonCode'> | undefined;
  /** Recall query options forwarded on every failure-driven recall (budget, limit, minCoverage, …). */
  readonly recall?: Omit<MicrogliaRecallQuery, 'task' | 'text' | 'scope'>;
  /** Turn failure-driven recall off while still recording runs and outcomes. Defaults to true. */
  readonly recallOnFailure?: boolean;
  /**
   * Called when a bridge operation fails. Absent means failures are swallowed silently, which is
   * the safe default for a query path; a host that wants visibility logs them here.
   */
  readonly onError?: (error: unknown, operation: 'start' | 'event' | 'recall' | 'record' | 'feedback') => void;
}

export interface MicrogliaBridge {
  /** Pass to `PipelineOptions.observability` (or any surface's `observability`). */
  readonly observability: ObservabilityOptions;
  /**
   * Pass to `PipelineOptions.callbacks` to drive the same task/attempt/result lifecycle from the
   * v2 callback contract. The legacy observability path stays available; a host uses one or the
   * other for a given trace.
   */
  readonly callbacks: PipelineCallbacks;
  /** Pass to `PipelineOptions.onTraceStart` to bind the request's text and schema to its trace. */
  readonly onTraceStart: (start: TraceStart) => void;
  /** Pass to `PipelineOptions.recallOnFailure`; resolves to the repair block or `undefined`. */
  readonly recallOnFailure: (failure: RepairFailure) => Promise<string | undefined>;
  /**
   * Recall a pack for a host-assigned reason code outside the pipeline's failure classes.
   *
   * A post-execution verifier can file a down-rating with its own reason (for example
   * `values` or `column-count`) that no `recallOnFailure` can ask for, because no stage failure
   * carries that code. The host calls this method to recall the lesson learned from those
   * ratings and decides where the block goes in its own repair turn. An empty or suppressed
   * pack resolves to `undefined`, and a failing recall is reported and returns `undefined`.
   */
  recallForReason(traceId: string, reason: string, question: string): Promise<string | undefined>;
  /** Complete the final attempt with the answer and accept the task. */
  record(traceId: string, output: MicrogliaJson, meta?: MicrogliaJsonObject): Promise<void>;
  /** Record a user's correction to a recorded answer. */
  edit(
    traceId: string,
    after: MicrogliaJson,
    options?: MicrogliaFeedbackOptions & { readonly note?: string },
  ): Promise<void>;
  /** Record a thumbs up/down, optionally with reason codes. */
  rate(
    traceId: string,
    value: 'up' | 'down',
    reasons?: readonly string[],
    options?: MicrogliaFeedbackOptions & { readonly comment?: string },
  ): Promise<void>;
  /** Record a user's answer to a question about a term used in the request. */
  clarify(traceId: string, question: string, answer: string, options?: MicrogliaFeedbackOptions): Promise<void>;
  /** Record that the request cannot be answered here. */
  abstain(traceId: string, reason: string, options?: MicrogliaFeedbackOptions): Promise<void>;
  /** Record an explicit execution outcome for a recorded answer. */
  outcome(
    traceId: string,
    ok: boolean,
    code?: string,
    detail?: string,
    options?: MicrogliaFeedbackOptions,
  ): Promise<void>;
  /** Await every queued write. */
  flush(): Promise<void>;
}

interface FailureMark {
  readonly failureClass: FailureClass;
  readonly errorCode?: ErrorCode;
  readonly stage: string;
}

interface AttemptState {
  readonly number: number;
  readonly handle: MicrogliaRunHandle;
  lastStage: string;
}

interface TraceState {
  readonly traceId: string;
  readonly task: MicrogliaTaskHandle;
  question?: string;
  schemaDigest?: string;
  attempts: number;
  current?: AttemptState;
  pendingPack?: MicrogliaKnowledgePack;
  finalRun?: MicrogliaRunHandle;
  closed: boolean;
  lastFailure?: FailureMark;
  dimensions?: Dimensions;
  tail: Promise<void>;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}`;
}

function schemaDigestOf(schema: readonly SchemaTable[]): string {
  const tables = schema.map((table) => ({
    table: table.table,
    columns: table.columns.map((column) => `${column.name}:${column.type}`),
  }));
  return fnv1a(JSON.stringify(tables));
}

/**
 * Create the host connector over one microglia facade.
 *
 * The returned callbacks are safe to install unconditionally: with a store that returns no pack
 * the repair prompt is unchanged, and a throwing host is swallowed or reported through `onError`
 * without touching the query.
 */
export function createMicrogliaBridge(options: MicrogliaBridgeOptions): MicrogliaBridge {
  const host = options.microglia;
  const taskType = options.task ?? 'query';
  const recallEnabled = options.recallOnFailure !== false;
  const states = new Map<string, TraceState>();

  const report = (
    error: unknown,
    operation: 'start' | 'event' | 'recall' | 'record' | 'feedback',
  ): void => {
    if (options.onError === undefined) return;
    try {
      options.onError(error, operation);
    } catch {
      // The error reporter is a host callback on the same isolation rule.
    }
  };

  const enqueue = (state: TraceState, work: () => Promise<void>): Promise<void> => {
    const run = state.tail.then(work, work);
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const ensureState = (traceId: string): TraceState => {
    const existing = states.get(traceId);
    if (existing !== undefined) return existing;
    const handle = host.openTask({
      taskId: traceId,
      taskType,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    });
    const state: TraceState = {
      traceId,
      task: handle,
      attempts: 0,
      closed: false,
      tail: Promise.resolve(),
    };
    states.set(traceId, state);
    return state;
  };

  const inputOf = (state: TraceState): MicrogliaJsonObject => ({
    ...(state.question === undefined ? {} : { question: state.question }),
    ...(state.schemaDigest === undefined ? {} : { schemaDigest: state.schemaDigest }),
  });

  const openAttempt = (state: TraceState, stage: string): AttemptState => {
    const number = state.attempts + 1;
    const pack = state.pendingPack;
    const handle = state.task.begin({
      attempt: number,
      input: inputOf(state),
      ...(pack === undefined ? {} : { pack }),
      metadata: { traceId: state.traceId },
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.promptVersion === undefined ? {} : { promptVersion: options.promptVersion }),
      ...(options.appVersion === undefined ? {} : { appVersion: options.appVersion }),
      ...(state.schemaDigest === undefined ? {} : { schemaDigest: state.schemaDigest }),
    });
    state.attempts = number;
    state.pendingPack = undefined;
    const current: AttemptState = { number, handle, lastStage: stage };
    state.current = current;
    return current;
  };

  const failureMarkOf = (failure: FailureEvent): FailureMark => ({
    failureClass: failure.failureClass ?? 'unknown',
    ...(failure.errorCode === undefined ? {} : { errorCode: failure.errorCode }),
    stage: failure.stage,
  });

  const outputOfFailure = (mark: FailureMark): MicrogliaJsonObject => ({
    failed: true,
    stage: mark.stage,
    failureClass: mark.failureClass,
    ...(mark.errorCode === undefined ? {} : { errorCode: mark.errorCode }),
  });

  /** Close the open attempt as failed: complete its run, then record the negative outcome. */
  const closeFailedAttempt = (
    state: TraceState,
    current: AttemptState,
    mark: FailureMark,
    thenAbandonTask: boolean,
  ): Promise<void> => {
    state.current = undefined;
    return enqueue(state, async () => {
      await current.handle.complete(outputOfFailure(mark), {
        traceId: state.traceId,
        attempt: current.number,
        stage: mark.stage,
      });
      if (thenAbandonTask) {
        await state.task.complete({ status: 'abandoned', reasonCode: mark.failureClass });
      } else {
        await current.handle.outcome(
          false,
          mark.failureClass,
          mark.errorCode === undefined ? mark.stage : `${mark.stage}:${mark.errorCode}`,
        );
      }
    });
  };

  const onStageStart = (state: TraceState, event: ObservabilityEvent): void => {
    if (event.kind !== 'stage' || event.phase !== 'start') return;
    const previous = state.current;
    if (
      previous !== undefined &&
      (event.stage === 'generate' || event.stage === 'repair') &&
      event.attempt !== undefined &&
      event.attempt > state.attempts
    ) {
      // The pipeline advanced to a new generation attempt; the previous one failed with the
      // last failure event this trace saw.
      const mark: FailureMark = state.lastFailure ?? {
        failureClass: 'unknown',
        stage: 'generate',
      };
      void closeFailedAttempt(state, previous, mark, false).catch((error: unknown) => report(error, 'event'));
    }
    if (state.current === undefined && !state.closed) {
      openAttempt(state, event.stage);
      return;
    }
    if (state.current !== undefined) state.current.lastStage = event.stage;
  };

  const onFailure = (failure: FailureEvent): void => {
    try {
      if (failure.traceId === '') return;
      const state = ensureState(failure.traceId);
      const mark = failureMarkOf(failure);
      state.lastFailure = mark;
      if (state.current === undefined && !state.closed) openAttempt(state, failure.stage);
      if (failure.terminal) {
        state.closed = true;
        const current = state.current;
        if (current !== undefined) {
          void closeFailedAttempt(state, current, mark, true).catch((error: unknown) => report(error, 'event'));
        }
      }
    } catch (error) {
      report(error, 'event');
    }
  };

  const onEvent = (event: ObservabilityEvent): void => {
    try {
      if (event.traceId === '') return;
      if (event.kind !== 'stage') return;
      const state = ensureState(event.traceId);
      onStageStart(state, event);
    } catch (error) {
      report(error, 'event');
    }
  };

  const onTraceStart = (start: TraceStart): void => {
    try {
      if (start.traceId === '') return;
      const state = ensureState(start.traceId);
      state.question = start.question;
      state.schemaDigest = schemaDigestOf(start.schema);
    } catch (error) {
      report(error, 'start');
    }
  };

  const recallOnFailure = async (failure: RepairFailure): Promise<string | undefined> => {
    if (!recallEnabled) return undefined;
    try {
      const state = failure.traceId === '' ? undefined : ensureState(failure.traceId);
      const scopeOf = options.scopeOf;
      const extra =
        scopeOf === undefined
          ? undefined
          : scopeOf({
              question: failure.question,
              ...(state?.schemaDigest === undefined ? {} : { schemaDigest: state.schemaDigest }),
              failureClass: failure.failureClass,
              ...(failure.errorCode === undefined ? {} : { errorCode: failure.errorCode }),
              ...(state?.dimensions === undefined ? {} : { dimensions: state.dimensions }),
            });
      const scope: Omit<MicrogliaKnowledgeScope, 'task'> = {
        ...(extra ?? {}),
        ...(state?.schemaDigest === undefined || extra?.schemaDigest !== undefined
          ? {}
          : { schemaDigest: state.schemaDigest }),
        reasonCode: failure.failureClass,
      };
      const pack = await host.recall({
        task: taskType,
        text: failure.question,
        scope,
        ...(options.recall ?? {}),
      });
      if (state !== undefined) state.pendingPack = pack;
      // An empty and a suppressed pack both render as the empty string, so one check covers both:
      // the repair prompt is then byte-identical to the one without memory.
      if (pack.rendered.trim().length === 0) return undefined;
      return pack.rendered;
    } catch (error) {
      report(error, 'recall');
      return undefined;
    }
  };

  const recallForReason = async (
    traceId: string,
    reason: string,
    question: string,
  ): Promise<string | undefined> => {
    if (!recallEnabled) return undefined;
    try {
      const state = traceId === '' ? undefined : ensureState(traceId);
      const scopeOf = options.scopeOf;
      const extra =
        scopeOf === undefined
          ? undefined
          : scopeOf({
              question,
              ...(state?.schemaDigest === undefined ? {} : { schemaDigest: state.schemaDigest }),
              ...(state?.dimensions === undefined ? {} : { dimensions: state.dimensions }),
            });
      const scope: Omit<MicrogliaKnowledgeScope, 'task'> = {
        ...(extra ?? {}),
        ...(state?.schemaDigest === undefined || extra?.schemaDigest !== undefined
          ? {}
          : { schemaDigest: state.schemaDigest }),
        reasonCode: reason,
      };
      const pack = await host.recall({
        task: taskType,
        text: question,
        scope,
        ...(options.recall ?? {}),
      });
      if (state !== undefined) state.pendingPack = pack;
      if (pack.rendered.trim().length === 0) return undefined;
      return pack.rendered;
    } catch (error) {
      report(error, 'recall');
      return undefined;
    }
  };

  const recorded = (traceId: string, operation: 'record' | 'feedback'): TraceState => {
    const state = states.get(traceId);
    if (state === undefined) throw new Error(`microglia bridge: no trace '${traceId}' to ${operation}`);
    return state;
  };

  const requireFinal = (traceId: string): { state: TraceState; run: MicrogliaRunHandle } => {
    const state = recorded(traceId, 'feedback');
    if (state.finalRun === undefined) {
      throw new Error(`microglia bridge: record the answer for trace '${traceId}' before feedback`);
    }
    return { state, run: state.finalRun };
  };

  const record = async (
    traceId: string,
    output: MicrogliaJson,
    meta?: MicrogliaJsonObject,
  ): Promise<void> => {
    const state = recorded(traceId, 'record');
    if (state.closed) throw new Error(`microglia bridge: trace '${traceId}' is already closed`);
    const current = state.current ?? openAttempt(state, 'record');
    state.closed = true;
    const work = enqueue(state, async () => {
      await current.handle.complete(output, {
        ...(meta ?? {}),
        traceId,
        attempt: current.number,
      });
      await state.task.complete({ status: 'accepted' });
      state.finalRun = current.handle;
    });
    await work;
  };

  const withFinal = async (
    traceId: string,
    work: (run: MicrogliaRunHandle) => Promise<unknown>,
  ): Promise<void> => {
    const { state, run } = requireFinal(traceId);
    await enqueue(state, async () => {
      await work(run);
    });
  };

  const edit: MicrogliaBridge['edit'] = (traceId, after, feedback) =>
    withFinal(traceId, (run) => run.edit(after, feedback));

  const rate: MicrogliaBridge['rate'] = (traceId, value, reasons, feedback) =>
    withFinal(traceId, (run) => run.rate(value, reasons, feedback));

  const clarify: MicrogliaBridge['clarify'] = (traceId, question, answer, feedback) =>
    withFinal(traceId, (run) => run.clarify(question, answer, feedback));

  const abstain: MicrogliaBridge['abstain'] = (traceId, reason, feedback) =>
    withFinal(traceId, (run) => run.abstain(reason, feedback));

  const outcome: MicrogliaBridge['outcome'] = (traceId, ok, code, detail, feedback) =>
    withFinal(traceId, (run) => run.outcome(ok, code, detail, feedback));

  const rememberDimensions = (state: TraceState, dimensions: Dimensions): void => {
    if (Object.keys(dimensions).length > 0) state.dimensions = dimensions;
  };

  const callbackTraceStart = (ctx: TraceCallbackContext): void => {
    try {
      if (ctx.traceId === '') return;
      const state = ensureState(ctx.traceId);
      if (ctx.question !== undefined) state.question = ctx.question;
      if (ctx.schemaDigest !== undefined) state.schemaDigest = ctx.schemaDigest;
      rememberDimensions(state, ctx.dimensions);
    } catch (error) {
      report(error, 'start');
    }
  };

  const callbackStageNode = (ctx: NodeHookContext): void => {
    try {
      if (ctx.traceId === '') return;
      const state = ensureState(ctx.traceId);
      rememberDimensions(state, ctx.dimensions);
      if (state.current !== undefined) state.current.lastStage = ctx.node;
    } catch (error) {
      report(error, 'event');
    }
  };

  const callbackAttemptNode = (ctx: NodeHookContext, phase: 'start' | 'end'): void => {
    try {
      if (ctx.traceId === '') return;
      const state = ensureState(ctx.traceId);
      rememberDimensions(state, ctx.dimensions);
      if (phase === 'start') {
        if (state.closed) return;
        const previous = state.current;
        if (previous !== undefined) {
          const mark: FailureMark = state.lastFailure ?? {
            failureClass: 'unknown',
            stage: previous.lastStage,
          };
          void closeFailedAttempt(state, previous, mark, false).catch((error: unknown) => report(error, 'event'));
        }
        openAttempt(state, ctx.node);
        state.lastFailure = undefined;
        return;
      }
      if (state.current !== undefined) state.current.lastStage = ctx.node;
    } catch (error) {
      report(error, 'event');
    }
  };

  const callbackDiagnoseNode = (ctx: NodeHookContext, phase: 'start' | 'end'): void => {
    try {
      if (phase !== 'end' || ctx.traceId === '') return;
      const state = ensureState(ctx.traceId);
      rememberDimensions(state, ctx.dimensions);
      const payload = ctx.payload as {
        readonly failureClass?: FailureClass;
        readonly errorCode?: ErrorCode;
      };
      const failureClass = payload.failureClass ?? ctx.failureClass;
      if (failureClass === undefined) return;
      const errorCode = payload.errorCode ?? ctx.errorCode;
      state.lastFailure = {
        failureClass,
        ...(errorCode === undefined ? {} : { errorCode }),
        stage: state.current?.lastStage ?? 'generate',
      };
    } catch (error) {
      report(error, 'event');
    }
  };

  const callbackResult = (ctx: ResultCallbackContext): void => {
    try {
      if (ctx.traceId === '') return;
      const state = ensureState(ctx.traceId);
      if (state.closed) return;
      rememberDimensions(state, ctx.dimensions);
      const current = state.current ?? openAttempt(state, 'record');
      const meta: MicrogliaJsonObject = {
        ...(ctx.attempts === undefined ? {} : { attempts: ctx.attempts }),
        ...(ctx.rowCount === undefined ? {} : { rowCount: ctx.rowCount }),
        ...(ctx.columns === undefined ? {} : { columns: [...ctx.columns] }),
      };
      state.closed = true;
      state.finalRun = current.handle;
      void completeAccepted(state, current, ctx.sql ?? '', meta).catch((error: unknown) => report(error, 'record'));
    } catch (error) {
      report(error, 'record');
    }
  };

  const callbackError = (ctx: ErrorCallbackContext): void => {
    try {
      if (ctx.traceId === '') return;
      const state = ensureState(ctx.traceId);
      if (state.closed) return;
      rememberDimensions(state, ctx.dimensions);
      const last = state.lastFailure;
      const mark: FailureMark = last ?? {
        failureClass: ctx.failureClass ?? 'unknown',
        ...(ctx.errorCode === undefined ? {} : { errorCode: ctx.errorCode }),
        stage: ctx.stage ?? state.current?.lastStage ?? 'generate',
      };
      if (state.current === undefined) openAttempt(state, mark.stage);
      state.closed = true;
      const current = state.current;
      if (current !== undefined) {
        void closeFailedAttempt(state, current, mark, true).catch((error: unknown) => report(error, 'event'));
      }
    } catch (error) {
      report(error, 'event');
    }
  };

  const completeAccepted = (
    state: TraceState,
    current: AttemptState,
    output: MicrogliaJson,
    meta?: MicrogliaJsonObject,
  ): Promise<void> =>
    enqueue(state, async () => {
      await current.handle.complete(output, {
        ...(meta ?? {}),
        traceId: state.traceId,
        attempt: current.number,
      });
      await state.task.complete({ status: 'accepted' });
      state.finalRun = current.handle;
    });

  const callbacks: PipelineCallbacks = {
    trace: { start: callbackTraceStart },
    observe: {
      node: {
        generate: [callbackAttemptNode],
        repair: [callbackAttemptNode],
        diagnose: [callbackDiagnoseNode],
        guard: [callbackStageNode],
        execute: [callbackStageNode],
        retry: [callbackStageNode],
      },
      result: callbackResult,
      error: callbackError,
    },
  };

  const flush = async (): Promise<void> => {
    await Promise.all([...states.values()].map((state) => state.tail));
  };

  return {
    observability: { onEvent, onFailure },
    callbacks,
    onTraceStart,
    recallOnFailure,
    recallForReason,
    record,
    edit,
    rate,
    clarify,
    abstain,
    outcome,
    flush,
  };
}
