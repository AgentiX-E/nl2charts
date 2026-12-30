/**
 * Multi-turn sessions over the SQL pipeline and the semantic layer.
 *
 * A session is a fold over resolved turns (core's `conversation` subpath), never a transcript.
 * A follow-up resolves in two paths that share one output:
 *
 * 1. A deterministic semantic edit — zero model calls — classified from the closed set in core,
 *    applied with `applyEdit` and compiled by `compileQuery`.
 * 2. A bounded rewrite through a `FollowUpResolver` (the heuristic default, or one LLM call for
 *    `createLlmFollowUpResolver`), carrying the bounded dialogue card and never the transcript.
 *
 * A refusal is an answer: an ambiguous or unresolved follow-up fails with a named detail code
 * rather than being answered against a guess.
 */
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import {
  applyEdit,
  applyEdits,
  classifyFollowUp,
  conversationRefusal,
  createMemoryConversationStore,
  describeMetricQuery,
  dialogueStateOf,
  renderDialogueCard,
  schemaDigest,
  semanticModelDigest,
} from '@agentix-e/nl2charts-core/conversation';
import type {
  ConversationStore,
  ConversationTurn,
  DialogueState,
  FollowUpInput,
  FollowUpResolution,
  FollowUpResolver,
  MetricQueryEdit,
  ResolvedRequest,
  TurnOutcome,
} from '@agentix-e/nl2charts-core/conversation';
import { createCallbackRuntime, formatTraceparent, isNl2ChartsError, mergeDimensions, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Dimensions, ObservabilityOptions, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import type { SchemaTable } from './linking.js';
import type { AskRequest, AskResult } from './pipeline.js';
import type { LlmProvider } from './provider.js';

export interface AskPipeline {
  ask(request: AskRequest): Promise<AskResult>;
}

export type ResolvedBy = 'edit' | 'rewrite' | 'standalone';

/** What a `DialogueContextPort` is asked for: the folded state and the card bounds. */
export interface DialogueContextRequest {
  readonly state: DialogueState;
  /** Card turns, default 4. */
  readonly depth?: number;
  /** Card characters, default 1200. */
  readonly maxChars?: number;
}

/**
 * The optional seam where a host memory chooses which turns enter the prompt.
 *
 * The default port is `renderDialogueCard` over the last N turns. A host adapter (for example one
 * over a session-aware memory system) may override it to select or summarise turns, but the
 * result is still prompt text only: a card cannot edit the query, bypass the compiler or change a
 * result, and an empty card leaves the prompt byte-identical to a run without dialogue.
 */
export interface DialogueContextPort {
  render(request: DialogueContextRequest): string;
}

/** The default port: the bounded card over the last `depth` turns. */
export function createDialogueContextPort(): DialogueContextPort {
  return {
    render: ({ state, depth, maxChars }) =>
      renderDialogueCard(state, {
        ...(depth === undefined ? {} : { maxTurns: depth }),
        ...(maxChars === undefined ? {} : { maxChars }),
      }),
  };
}

export interface ConversationOptions {
  /** The single-turn pipeline this session composes; it is never forked. */
  readonly pipeline: AskPipeline;
  /** Session storage; defaults to an in-memory store bounded at 20 turns. */
  readonly store?: ConversationStore;
  /** Follow-up rewrite port; defaults to the deterministic heuristic only (no model call). */
  readonly resolver?: FollowUpResolver;
  /** Card turns, default 4. */
  readonly depth?: number;
  /** Card characters, default 1200. */
  readonly maxChars?: number;
  /** Semantic model for deterministic edits; may also be passed per ask. */
  readonly model?: SemanticModel;
  /**
   * The dialogue-context port; defaults to the bounded card over the last `depth` turns.
   *
   * A port that throws or returns a non-string is treated as an empty card, the same isolation
   * rule the recall contracts follow: a memory layer that fails changes context, not an answer.
   */
  readonly dialogueContext?: DialogueContextPort;
  /** Pipeline node callbacks and trace lifecycle hooks for the session surface. */
  readonly callbacks?: PipelineCallbacks;
  /** Observability options for the session surface; the pipeline keeps its own. */
  readonly observability?: ObservabilityOptions;
  /** Host dimensions forwarded to every turn and to the wrapped pipeline when it accepts them. */
  readonly dimensions?: Dimensions;
}

export interface ConversationAskRequest {
  readonly sessionId: string;
  readonly question: string;
  readonly schema: readonly SchemaTable[];
  /** Explicit structured query for a semantic turn (zero model calls). */
  readonly query?: MetricQuery;
  /** Per-call semantic model override. */
  readonly model?: SemanticModel;
  /** Per-request host dimensions. */
  readonly dimensions?: Dimensions;
  /** Inbound W3C `traceparent` for the session trace. */
  readonly traceparent?: string;
}

export interface ConversationAskResult extends AskResult {
  readonly standaloneQuestion: string;
  readonly turn: ConversationTurn;
  readonly resolvedBy: ResolvedBy;
}

export interface Conversation {
  ask(request: ConversationAskRequest): Promise<ConversationAskResult>;
  history(sessionId: string): Promise<readonly ConversationTurn[]>;
  clear(sessionId: string): Promise<void>;
}

function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[?!,，。;；:：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Whether an utterance depends on the previous turn. Used only when no resolver produced an
 * answer: a question that looks dependent is refused as unresolved rather than sent to the
 * single-turn pipeline with the pronoun still in it.
 */
export function looksLikeFollowUp(question: string): boolean {
  const text = normalizeQuestion(question);
  if (text.length === 0) return false;
  if (/^(?:and|but|also|then|so|same|that|those|it|only|excluding|except|without|drop|remove|by|per|what about|how about|start over|clear|reset)\b/.test(text)) {
    return true;
  }
  return /^(?:那|那如果|还有|另外|同样|一样|再|换成|改为|只看|排除|除了|按|去掉|不要)/.test(text) || /呢$/.test(text);
}

function semanticResult(query: MetricQuery, model: SemanticModel): { readonly result: AskResult; readonly outcome: TurnOutcome } {
  const compiled = compileQuery(query, model);
  const result: AskResult = {
    sql: compiled.statement,
    attempts: 0,
    linked: [],
    failures: [],
    diagnoses: [],
  };
  return { result, outcome: { status: 'ok', columns: compiled.columns, rows: 0 } };
}


/**
 * The deterministic resolver: it resolves only a repeated question, and returns `undefined` for
 * everything else so the caller can treat an independent question as standalone.
 */
export function createHeuristicFollowUpResolver(): FollowUpResolver {
  return {
    async resolve(input: FollowUpInput): Promise<FollowUpResolution | undefined> {
      const standalone = input.focus?.standalone?.trim();
      if (standalone === undefined || standalone.length === 0) return undefined;
      const text = normalizeQuestion(input.question);
      if (/^(?:same(?:\s+(?:question|thing|as\s+before))?|repeat(?:\s+that|\s+it)?|again|the\s+same)$/.test(text)) {
        return { standalone };
      }
      if (/^(?:同样(?:的问题)?|一样|同上|重复(?:一下)?)$/.test(text)) {
        return { standalone };
      }
      return undefined;
    },
  };
}

const EDIT_KINDS = new Set([
  'setMetric',
  'addMetric',
  'removeMetric',
  'groupBy',
  'addDimension',
  'removeDimension',
  'filter',
  'removeFilter',
  'timeGrain',
  'orderBy',
  'limit',
]);

const PREDICATE_OPS = new Set(['=', '!=', '>', '>=', '<', '<=', 'in', 'is null', 'is not null']);
const HAVING_OPS = new Set(['=', '!=', '>', '>=', '<', '<=']);
const GRAINS = new Set(['day', 'week', 'month', 'quarter', 'year']);

function invalidResolution(message: string): never {
  throw toNl2ChartsError('NL2C_E_LLM_INVALID_RESPONSE', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkPredicate(value: unknown, field: string): void {
  if (!isRecord(value)) invalidResolution(`${field} must be an object`);
  if (typeof value.column !== 'string' || value.column.trim() === '') invalidResolution(`${field}.column must be a non-empty string`);
  if (typeof value.op !== 'string' || !PREDICATE_OPS.has(value.op)) invalidResolution(`${field}.op is not a predicate operator`);
  if (value.kind === 'aggregate') {
    if (typeof value.aggregation !== 'string' || typeof value.against !== 'string' || typeof value.value !== 'number') {
      invalidResolution(`${field} is not an aggregate predicate`);
    }
    if (typeof value.op !== 'string' || !HAVING_OPS.has(value.op)) invalidResolution(`${field}.op is not a comparison operator`);
  }
}

/** Parse and validate one edit returned by a model. Throws `NL2C_E_LLM_INVALID_RESPONSE` on a malformed shape. */
export function parseMetricQueryEdit(value: unknown): MetricQueryEdit {
  if (!isRecord(value) || typeof value.kind !== 'string' || !EDIT_KINDS.has(value.kind)) {
    invalidResolution('edit.kind is not a MetricQueryEdit kind');
  }
  const kind = value.kind as MetricQueryEdit['kind'];
  const nonEmpty = (field: string): string => {
    const item = value[field];
    if (typeof item !== 'string' || item.trim() === '') invalidResolution(`edit.${field} must be a non-empty string`);
    return item.trim();
  };
  switch (kind) {
    case 'setMetric':
    case 'addMetric':
    case 'removeMetric':
      return { kind, metric: nonEmpty('metric') };
    case 'groupBy': {
      if (!Array.isArray(value.dimensions) || !value.dimensions.every((item) => typeof item === 'string' && item.trim() !== '')) {
        invalidResolution('edit.dimensions must be a list of non-empty strings');
      }
      return { kind, dimensions: value.dimensions.map((item) => (item as string).trim()) };
    }
    case 'addDimension':
    case 'removeDimension':
      return { kind, dimension: nonEmpty('dimension') };
    case 'filter': {
      checkPredicate(value.predicate, 'edit.predicate');
      return {
        kind,
        predicate: value.predicate as Extract<MetricQueryEdit, { kind: 'filter' }>['predicate'],
        ...(typeof value.replace === 'boolean' ? { replace: value.replace } : {}),
      };
    }
    case 'removeFilter':
      return { kind, column: nonEmpty('column') };
    case 'timeGrain': {
      const dimension = nonEmpty('dimension');
      if (typeof value.grain !== 'string' || !GRAINS.has(value.grain)) invalidResolution('edit.grain is not a time grain');
      return { kind, dimension, grain: value.grain as Extract<MetricQueryEdit, { kind: 'timeGrain' }>['grain'] };
    }
    case 'orderBy': {
      const field = nonEmpty('field');
      if (value.direction !== undefined && value.direction !== 'asc' && value.direction !== 'desc') {
        invalidResolution('edit.direction must be asc or desc');
      }
      return { kind, field, ...(value.direction === undefined ? {} : { direction: value.direction }) };
    }
    case 'limit': {
      if (typeof value.limit !== 'number' || !Number.isInteger(value.limit) || value.limit < 0) {
        invalidResolution('edit.limit must be a non-negative integer');
      }
      return { kind, limit: value.limit };
    }
  }
}

function jsonObjectIn(reply: string): Record<string, unknown> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(reply)?.[1] ?? reply;
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start === -1 || end < start) invalidResolution('follow-up resolution is not a JSON object');
  try {
    // The slice starts at `{` and ends at `}`, so a successful parse is always an object.
    return JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_LLM_INVALID_RESPONSE', 'follow-up resolution is not JSON', error);
  }
}

/** Build the one prompt a rewrite sees: bounded card, focus query, model vocabulary, follow-up. */
export function buildFollowUpPrompt(input: FollowUpInput, model?: SemanticModel): string {
  const lines: string[] = [
    'Resolve one follow-up question against the last resolved turn.',
    'Reply with one JSON object and nothing else: {"standalone":"...","edit":<MetricQueryEdit or null>}.',
    '"standalone" is always a self-contained question. "edit" is optional and may be used only for a semantic query change.',
    'Edit kinds: setMetric {metric}; addMetric {metric}; removeMetric {metric}; groupBy {dimensions}; addDimension {dimension}; removeDimension {dimension}; filter {predicate:{column,op,value}, replace?}; removeFilter {column}; timeGrain {dimension, grain}; orderBy {field, direction?}; limit {limit}.',
    'Never invent a metric, dimension or column; use only names in the semantic model.',
  ];
  if (model !== undefined) {
    const metrics = model.metrics.map((metric) => metric.name).join(', ');
    const dimensions = model.dimensions.map((dimension) => dimension.name).join(', ');
    lines.push('', `Metrics: ${metrics}`, `Dimensions: ${dimensions}`);
  }
  const card = input.dialogue?.trim();
  if (card !== undefined && card.length > 0) {
    lines.push('', 'Resolved dialogue:', card);
  } else if (input.focus !== undefined) {
    lines.push('', `Last resolved question: ${input.focus.standalone ?? ''}`);
  }
  if (input.focus?.query !== undefined) {
    lines.push(`Last semantic query: ${describeMetricQuery(input.focus.query)}`);
  }
  if (input.schema !== undefined && input.schema.length > 0) {
    lines.push(`Tables: ${input.schema.map((table) => table.table).join(', ')}`);
  }
  return `${lines.join('\n')}\n\nFollow-up: ${input.question}`;
}

/** Parse the model's JSON resolution, validating the edit shape and checking it applies when the model is known. */
export function parseFollowUpResolution(reply: string, input: FollowUpInput, model?: SemanticModel): FollowUpResolution {
  const parsed = jsonObjectIn(reply);
  const rawStandalone = parsed.standalone;
  if (rawStandalone !== undefined && rawStandalone !== null && (typeof rawStandalone !== 'string' || rawStandalone.trim() === '')) {
    invalidResolution('standalone must be a non-empty string');
  }
  const standalone = typeof rawStandalone === 'string' ? rawStandalone.trim() : '';
  const rawEdit = parsed.edit;
  if (rawEdit === undefined || rawEdit === null) {
    if (standalone.length === 0) invalidResolution('resolution carries neither standalone nor edit');
    return { standalone };
  }
  const edit = parseMetricQueryEdit(rawEdit);
  if (model !== undefined && input.focus?.query !== undefined) {
    try {
      applyEdit(input.focus.query, edit, model);
    } catch {
      // A valid edit that cannot be applied to the focus is dropped; with no standalone left the
      // turn is unresolved rather than guessed.
      if (standalone.length === 0) invalidResolution('edit does not apply to the focus query');
      return { standalone };
    }
  }
  return { standalone: standalone.length > 0 ? standalone : (input.focus?.standalone ?? ''), edit };
}

export interface LlmFollowUpResolverOptions {
  readonly provider: LlmProvider;
  /** Semantic model used to validate edits and list the vocabulary; may also come per input. */
  readonly model?: SemanticModel;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

/**
 * One optional model call per follow-up. The prompt carries the bounded dialogue card, not the
 * transcript; the reply is validated as JSON and as a `MetricQueryEdit` before it can be used.
 */
export function createLlmFollowUpResolver(options: LlmFollowUpResolverOptions): FollowUpResolver {
  return {
    async resolve(input: FollowUpInput): Promise<FollowUpResolution | undefined> {
      const model = input.model ?? options.model;
      const prompt = buildFollowUpPrompt(input, model);
      const response = await options.provider.complete({
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: input.question },
        ],
        temperature: options.temperature ?? 0,
        maxTokens: options.maxTokens ?? 400,
        purpose: 'resolve',
      });
      return parseFollowUpResolution(response.text, input, model);
    },
  };
}

/**
 * Build a conversation over the single-turn pipeline. No fork of the prompt or the guard: a
 * standalone or rewritten question is answered by `pipeline.ask`, while a deterministic semantic
 * edit is applied and compiled with zero model calls.
 */
export function createConversation(options: ConversationOptions): Conversation {
  const store = options.store ?? createMemoryConversationStore();
  const resolver = options.resolver ?? createHeuristicFollowUpResolver();
  const depth = options.depth;
  const maxChars = options.maxChars;
  // Validate the card bounds at construction rather than on the first follow-up.
  renderDialogueCard({ turns: [] }, {
    ...(depth === undefined ? {} : { maxTurns: depth }),
    ...(maxChars === undefined ? {} : { maxChars }),
  });
  const dialogueContext = options.dialogueContext ?? createDialogueContextPort();
  const renderCard = (state: DialogueState): string => {
    try {
      const rendered = dialogueContext.render({
        state,
        ...(depth === undefined ? {} : { depth }),
        ...(maxChars === undefined ? {} : { maxChars }),
      });
      return typeof rendered === 'string' ? rendered : '';
    } catch {
      return '';
    }
  };

  const askPipeline = async (
    request: ConversationAskRequest,
    question: string,
    dialogue: string | undefined,
    traceparent: string | undefined,
  ): Promise<AskResult> =>
    options.pipeline.ask({
      question,
      schema: request.schema,
      ...(dialogue === undefined ? {} : { dialogue }),
      ...(options.dimensions === undefined && request.dimensions === undefined
        ? {}
        : { dimensions: mergeDimensions(options.dimensions, request.dimensions) }),
      ...(traceparent === undefined ? {} : { traceparent }),
    });

  return {
    async ask(request) {
      const digest = schemaDigest(request.schema);
      const runtime = createCallbackRuntime({
        ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
        ...(options.observability === undefined ? {} : { observability: options.observability }),
        ...(options.dimensions === undefined && request.dimensions === undefined
          ? {}
          : { dimensions: mergeDimensions(options.dimensions, request.dimensions) }),
        ...(request.traceparent === undefined ? {} : { traceContext: { traceparent: request.traceparent } }),
        surface: 'conversation',
      });
      const trace = runtime.startTrace('conversation', { question: request.question, schemaDigest: digest });
      const resolveNode = runtime.startNode('conversation.resolve', {
        sessionId: request.sessionId,
        hasQuery: request.query !== undefined,
      });
      const childTraceparent =
        runtime.traceId === '' ? undefined : formatTraceparent(trace.traceId, trace.spanId);
      const run = async (): Promise<ConversationAskResult> => {
      const turns = await store.load(request.sessionId);
      const lastTurn = turns[turns.length - 1];
      if (lastTurn !== undefined && lastTurn.schemaDigest !== digest) {
        throw conversationRefusal('SESSION_SCOPE_CHANGED', 'the session was started over a different schema', {
          expected: lastTurn.schemaDigest,
          got: digest,
        });
      }
      const model = request.model ?? options.model;
      const state = dialogueStateOf(turns, depth === undefined ? {} : { maxTurns: depth });
      const focus = state.focus;
      const card = renderCard(state);

      const append = async (
        standalone: string,
        resolvedRequest: ResolvedRequest,
        outcome: TurnOutcome,
        resolvedBy: ResolvedBy,
        result: AskResult,
      ): Promise<ConversationAskResult> => {
        const index = lastTurn === undefined ? 0 : lastTurn.index + 1;
        const turn: ConversationTurn = {
          index,
          question: request.question,
          standalone,
          request: resolvedRequest,
          outcome,
          schemaDigest: digest,
        };
        await store.append(request.sessionId, turn);
        return { ...result, standaloneQuestion: standalone, turn, resolvedBy };
      };

      const semanticTurn = async (query: MetricQuery, standalone: string, resolvedBy: ResolvedBy): Promise<ConversationAskResult> => {
        if (model === undefined) {
          throw conversationRefusal('EDIT_NOT_APPLICABLE', 'a semantic turn needs a semantic model', {});
        }
        const { result, outcome } = semanticResult(query, model);
        return append(
          standalone,
          { language: 'semantic', query, modelDigest: semanticModelDigest(model) },
          outcome,
          resolvedBy,
          result,
        );
      };

      const standaloneTurn = async (
        standalone: string,
        dialogue: string | undefined,
        resolvedBy: ResolvedBy,
      ): Promise<ConversationAskResult> => {
        const result = await askPipeline(request, standalone, dialogue, childTraceparent);
        return append(standalone, { language: 'sql', sql: result.sql }, { status: 'ok', columns: [], rows: 0 }, resolvedBy, result);
      };

      if (request.query !== undefined) {
        return semanticTurn(request.query, request.question, 'standalone');
      }

      if (focus !== undefined) {
        if (focus.language === 'semantic' && focus.query !== undefined && model !== undefined) {
          const classification = classifyFollowUp(request.question, focus, model);
          if (classification?.kind === 'ambiguous') {
            throw conversationRefusal('AMBIGUOUS_FOLLOWUP', 'the follow-up matches more than one candidate', {
              candidates: classification.candidates,
            });
          }
          if (classification?.kind === 'standalone') {
            if (classification.standalone.trim() === '') {
              throw conversationRefusal('UNRESOLVED_FOLLOWUP', 'a start-over turn still needs a question', {});
            }
            return standaloneTurn(classification.standalone, undefined, 'standalone');
          }
          if (classification?.kind === 'edit') {
            const next = applyEdits(focus.query, classification.edits, model);
            const description = describeMetricQuery(next);
            return semanticTurn(next, description, 'edit');
          }
        }

        const input: FollowUpInput = {
          question: request.question,
          focus,
          schema: request.schema,
          ...(model === undefined ? {} : { model }),
          ...(card.length === 0 ? {} : { dialogue: card }),
        };
        const resolution: FollowUpResolution | undefined = await resolver.resolve(input);
        if (resolution !== undefined) {
          if (resolution.edit !== undefined) {
            if (focus.language !== 'semantic' || focus.query === undefined || model === undefined) {
              throw conversationRefusal('EDIT_NOT_APPLICABLE', 'an edit needs a previous semantic query and a model', {});
            }
            const next = applyEdit(focus.query, resolution.edit, model);
            const standalone = resolution.standalone.trim().length > 0 ? resolution.standalone.trim() : describeMetricQuery(next);
            return semanticTurn(next, standalone, 'edit');
          }
          if (resolution.standalone.trim().length > 0) {
            return standaloneTurn(resolution.standalone.trim(), card.length === 0 ? undefined : card, 'rewrite');
          }
        }
        if (looksLikeFollowUp(request.question)) {
          throw conversationRefusal('UNRESOLVED_FOLLOWUP', 'the follow-up could not be resolved', {});
        }
        return standaloneTurn(request.question, undefined, 'standalone');
      }

      return standaloneTurn(request.question, undefined, 'standalone');
      };
      try {
        const result = await run();
        runtime.finishTrace(trace, {
          status: 'ok',
          sql: result.sql,
          attempts: result.attempts,
        });
        resolveNode.end({
          payload: {
            resolvedBy: result.resolvedBy,
            standaloneQuestion: result.standaloneQuestion,
          },
        });
        return result;
      } catch (error) {
        const code = isNl2ChartsError(error) ? error.code : undefined;
        runtime.finishTrace(trace, {
          status: code === 'NL2C_E_GUARD_REJECTED' ? 'refused' : 'error',
          ...(code === undefined ? {} : { errorCode: code }),
        });
        resolveNode.end({
          payload: {},
          status: 'error',
          ...(code === undefined ? {} : { errorCode: code }),
        });
        throw error;
      }
    },

    async history(sessionId) {
      return store.load(sessionId);
    },

    async clear(sessionId) {
      await store.clear(sessionId);
    },
  };
}
