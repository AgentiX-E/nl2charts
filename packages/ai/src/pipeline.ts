import { attemptsStatement, inspectSql } from '@agentix-e/nl2charts-core';
import { schemaDigest } from '@agentix-e/nl2charts-core/conversation';
import { createCallbackRuntime, isNl2ChartsError, mergeDimensions, renderPromptBlock, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type {
  Dimensions,
  ErrorCode,
  ExecutionStage,
  ObservabilityOptions,
  ObservationSpan,
  PipelineCallbacks,
  PromptBlock,
  ValidationIssue,
  ValidationTarget,
  ValidationValidator,
} from '@agentix-e/nl2charts-spec';
import { errorCodeOf, failureFieldsOf, observedComplete, withObservedStage } from './observe.js';
import type { LlmMessage, LlmProvider } from './provider.js';
import { turnTemperature } from './provider.js';
import { withEmbeddingCache, type EmbeddingProvider } from './embedding.js';
import { resolveExtraLinked } from './columnRecall.js';
import type { RecallOptions } from './columnRecall.js';
import { buildInterpretationPrompt, parseInterpretation } from './interpret.js';
import { diagnoseFailure } from './diagnose.js';
import type { Diagnosis, FailureClass } from './diagnose.js';
import { buildPlanPrompt, parsePlan } from './plan.js';
import { DECOMPOSE_RULES, parseDecomposed } from './decompose.js';
import { emptyRetryMessages } from './empty.js';
import { groundLiterals } from './ground.js';
import { SQL_LIKE_RULES } from './sql-like.js';
import { stripUnfoundedCap } from './unfounded-cap.js';
import { guardNullOrder } from './null-order.js';
import { findNonNumericAggregate } from './aggregate-type.js';
import type { ColumnValues } from './ground.js';
import { auditMessages, countNamedConditions } from './audit.js';
import { replyShape } from './format.js';
import type { ReplyShape } from './format.js';
import { linkSchema, mergeLinkedColumns, renderSchemaCard } from './linking.js';
import type { LinkedColumn, Recaller, SchemaCardOptions, SchemaTable } from './linking.js';
import { assertTemplateCarries, renderMacSqlBirdPrompt } from './template.js';
import type { PromptTemplate, SyntheticExample } from './template.js';

export interface PromptOptions extends SchemaCardOptions {
  /** Dialect the statement must be written in, e.g. 'SQLite'. */
  readonly dialect?: string;
  /** Dataset hint that explains business terms (BIRD calls this "evidence"). */
  readonly evidence?: string;
  /** Structural semantics: grain, keys, join direction, column roles. */
  readonly definitions?: string;
  /** A reading of this question, produced before the SQL attempt. */
  readonly interpretation?: string;
  /**
   * Worked examples retrieved from another database, statements included.
   *
   * The heading states that the tables are not the ones above, because a statement
   * written for another schema is a shape to imitate and an identifier to avoid —
   * and which of the two a model takes is a measured question, not an assumption.
   */
  readonly demonstrations?: string;
  /**
   * Column values this question names, resolved against the database under test.
   *
   * Distinct from `evidence`, which is the dataset's hint: this block is derived from
   * the data, so it is available on a database nobody documented.
   */
  readonly values?: string;
  /**
   * Recalled experience to place in front of the model as its own block, above the question.
   *
   * The block is appended near the end of the context, after the data-derived hints, because
   * the consumer that fills it (a memory flywheel) measured that context placed *after* a
   * failure is the placement that does not cost accuracy: the rules-naming-the-case block put
   * before a first answer lost 3.7pp on BIRD Mini-Dev, the same block after a failed answer
   * lost nothing. An empty or whitespace-only value adds no heading and leaves the prompt
   * byte-identical to the one without this field, which is what lets a host forward a pack
   * unconditionally and pay only when it has something to say.
   */
  readonly knowledge?: string;
  /**
   * Additional host-supplied prompt blocks, rendered as quoted sections before the question.
   *
   * Each block goes through `renderPromptBlock`; a block whose heading or text is blank renders
   * to nothing, so an empty list leaves the prompt byte-identical to one without this field.
   * The pipeline fills it from `callbacks.prompt.augment`; a caller may also set it directly.
   */
  readonly blocks?: readonly PromptBlock[];
  /**
   * The bounded dialogue card a follow-up prompt may carry, rendered by `renderDialogueCard`.
   * Resolved values only, never a transcript. An empty or whitespace-only value adds no heading,
   * so a single-turn prompt stays byte-identical.
   */
  readonly dialogue?: string;
  /**
   * A few stored rows per table, as text.
   *
   * The other data-derived block, and the one that carries something `values` cannot: a value's
   * domain is a column property, while the fact that `status = 'Banned'` occurs on the same row as
   * `currency = 'EUR'` is a property of the row and of nothing smaller. RSL-SQL's prompt asks for
   * "the first three rows of values in the table" five times; this is that block, rendered by the
   * caller because the pipeline has no engine.
   *
   * Priced before it was added: three rows of the text columns of every table a gold statement
   * reads costs 1,058 characters at the mean and 483 at the median on 1,534 dev questions, against
   * a prompt of about 2,700. The caller owns the budget for that reason.
   */
  readonly rowSamples?: string;
  /**
   * A query plan written before the statement: scan, filter, join, group, answer.
   * Distinct from `interpretation`, which says what the question means rather than how
   * the engine would answer it.
   */
  readonly plan?: string;
  /**
   * Ask for a decomposition: sub-questions with their own statements, then the answer.
   *
   * Different from `plan`, which is written in an earlier call and carried in: this
   * instruction is part of the SQL prompt, so the decomposition happens inside the same
   * reply and costs no extra call. Set through `PipelineOptions.decompose` as well, which
   * keeps the reader and the prompt from disagreeing.
   */
  readonly decompose?: boolean;
  /**
   * Ask for the labelled step block before the statement.
   *
   * Different from `decompose` in what it constrains. `decompose` asks for free step sentences
   * and measured at a loss; this asks for eight named lines whose labels a demonstration also
   * carries, so the instruction and the examples describe one format. The mechanism is
   * OpenSearch-SQL's SQL-Like intermediate language, one of the two components that system
   * credits for reaching 69.3% on BIRD without training a single weight.
   */
  readonly reasoning?: 'sql-like';
  /**
   * Ordered foreign-key join paths between the tables a question names.
   *
   * The hint SchemaGraphSQL (EACL 2026 Findings) injects before generation: a compact block
   * derived by the caller from the database's own FK graph, placed after the evidence so the
   * cached card prefix is unchanged. A template that cannot render the slot refuses it.
   */
  readonly joinPaths?: string;
  /** Maximum schema-card lines. Large schemas need more than the default 40. */
  readonly schemaLines?: number;
  /** Extra rule lines for a question shape, appended after the base rules. */
  readonly notes?: readonly string[];
  /**
   * Replace the assembled prompt with a whole one.
   *
   * Not a lever: every other field in this interface adds a block or a rule to a skeleton this
   * module owns, and this field *is* the skeleton. It exists because the difference between this
   * project's prompt and a competitor's has to be measurable as one object rather than as a
   * sentence added to a list — see `template.ts` for why the first such object is MAC-SQL's BIRD
   * prompt and what is reproduced from it.
   *
   * Asking for a template and a block the template has no slot for throws rather than ignoring
   * the block: an option a caller believes is on and that nothing reads is the failure this
   * repository has paid for twice.
   */
  readonly template?: PromptTemplate;
  /**
   * Examples written for this database, for the one template that renders them.
   *
   * A separate field from `demonstrations`, which is retrieved from the corpus: these are
   * generated from the schema the question is asked against, so they carry values and joins of
   * *this* database rather than of a neighbour's. The distinction is the whole finding behind
   * CHASE-SQL's online synthetic generator, and it is why the two are priced as different arms.
   */
  readonly examples?: readonly SyntheticExample[];
  /**
   * Send only the fixed lead in the user turn; the template's 【Question】 block is the one place
   * the question appears.
   *
   * The shipped request repeats the question verbatim in the user message after the lead. The
   * repeat sits after the cached prefix, so every case bills it at list price and the model reads
   * the same question twice. `true` keeps the lead (`Use the schema above.`) and drops the
   * repeat. Requires a template prompt and `linking: false` — the lead must be fixed text rather
   * than a per-question column hint — and absent leaves the shipped request byte-identical.
   */
  readonly userLeadOnly?: boolean;
  /**
   * Render the template's closing instruction before the 【Question】 block.
   *
   * The closing sentence is fixed text that repeats every case; in the shipped order it follows
   * the question, outside the shared cached prefix. `true` moves it in front of the question so
   * the prefix cache can serve it. Template-only and absent by default, so the shipped prompt
   * stays byte-identical until a paired run prices the reorder.
   */
  readonly closingFirst?: boolean;
}

export interface PromptProfile extends SchemaCardOptions {
  readonly notes: readonly string[];
}

/**
 * The two prompt components that help on one question shape and hurt on another.
 *
 * Measured on BIRD Mini-Dev (239 cases) and on 32 hand-written cases: column
 * descriptions are worth +12.6pp on filter-and-aggregate questions, but -9.4pp on
 * window and ratio questions, where the longer card invites hallucinated columns
 * and expensive correlated subqueries. A per-shape profile is the only way to
 * keep both, so the choice is explicit and testable rather than always-on.
 */
export function choosePromptProfile(question: string): PromptProfile {
  const text = question.toLowerCase();
  const windowShape = /\b(rank|ranking|ranked|dense_rank|row_number|running total|cumulative|previous|next|lag|lead|top \w+ per|per (each|group))\b/.test(text);
  const ratioShape = /\b(ratio|fraction|proportion|share|percentage|percent of)\b/.test(text);
  if (windowShape) {
    return {
      descriptions: false,
      foreignKeys: false,
      notes: [
        'This question needs a window function. Rank with RANK when ties share a rank, and DENSE_RANK when they do not consume a position.',
        'A previous/next comparison leaves the first or last row empty; do not invent a value for it.',
        'Order the window explicitly; an unordered window is not reproducible.',
      ],
    };
  }
  if (ratioShape) {
    return {
      descriptions: false,
      foreignKeys: false,
      notes: [
        'A ratio divides two aggregates. Guard the denominator with NULLIF instead of relying on the engine to return null.',
        'Count rows where the question counts rows, and count a column where it counts values; NULLs make the two differ.',
      ],
    };
  }
  return { descriptions: true, foreignKeys: true, notes: [] };
}

/** Request context handed to a host connector when a trace opens. */
export interface TraceStart {
  /** Empty when no observability callbacks are configured, because no trace id was allocated. */
  readonly traceId: string;
  readonly question: string;
  readonly schema: readonly SchemaTable[];
}

/** What a failed, repairable attempt hands to `recallOnFailure`. */
export interface RepairFailure {
  readonly traceId: string;
  readonly question: string;
  /** The attempt that just failed, 1-based. */
  readonly attempt: number;
  readonly failureClass: FailureClass;
  readonly errorCode?: ErrorCode;
  /** One-line diagnosis the repair turn receives. */
  readonly diagnosis: string;
  /** The statement that was rejected, before any repair. */
  readonly sql: string;
}

export interface PipelineOptions {
  readonly provider: LlmProvider;
  readonly maxRepairs?: number;
  readonly topK?: number;
  /** Include enum sample values in the schema card. */
  readonly samples?: boolean;
  /** Dialect, evidence and metadata switches for the system prompt. */
  readonly prompt?: PromptOptions;
  /** Ask the three-recaller linker for a column hint. Defaults to true. */
  readonly linking?: boolean;
  /**
   * Which recallers the linker may use. Absent means its default set.
   *
   * A caller that has measured a recaller on its own corpus can turn it on here; nothing in
   * the product does, so the hint every shipped prompt carries is the one that was measured.
   */
  readonly recallers?: readonly Recaller[];
  /**
   * Opt-in zero-LLM column recall, injected into the same "Likely columns" hint the linker
   * renders. When absent, `ask` makes no embed call and the prompt is byte-identical to the
   * lexical-only one — so no shipped arm changes. When present, this provider drives the exact
   * `vectorLinkedColumns` path the measured union arm (guide 20-22) uses, which is what closes
   * the experiment/product split: one recaller, one index text, one injection point. Any
   * `EmbeddingProvider` is accepted — the deterministic hash provider (zero cost) or a
   * user-supplied hosted one — and no LLM call is added. The provider is wrapped with
   * `withEmbeddingCache` for the lifetime of the pipeline: the schema side of the recall is
   * identical on every question, so its vectors are paid once instead of on every ask.
   */
  readonly recallProvider?: EmbeddingProvider;
  /** Options for the injected recall (`topK`, `threshold`); absent means its own defaults. */
  readonly recallOptions?: RecallOptions;
  /**
   * Let the linker read the evidence line as well as the question.
   *
   * The hint is a list of columns placed above the question, and it is built from the question
   * alone — which is the smaller half of the text the model is about to read. RSL-SQL's
   * "bidirectional" linking is a union of three sources: the columns its preliminary statement
   * named, the columns the dataset's hint named, and an LLM's own list. The middle one is a text
   * scan of the hint, and this repository puts the same hint in the prompt while never showing it
   * to the linker.
   *
   * Measured offline on 500 Mini-Dev questions with no model calls: the shipped hint names 7.4
   * columns a question, of which 29.8% are columns the gold statement uses, and covers 39.3% of
   * them. Reading the evidence at the same twelve slots covers 55.2%; at thirty, 68.3%. Precision
   * moves 29.8% → 31.4%, so the extra names are not noise on average — they are the columns the
   * hint was missing.
   */
  readonly linkEvidence?: boolean;
  /** Ask for a one-sentence reading of the question before writing SQL. */
  readonly interpret?: boolean;
  /** Ask for a query plan (scan, filter, join, group, answer) before writing SQL. */
  readonly plan?: boolean;
  /**
   * Who writes that plan, when `plan` is on. Absent means the pipeline's own provider.
   *
   * A pipeline is otherwise one endpoint end to end, which is right for every lever measured so
   * far and wrong for the one that matters now. The stronger model is not worse at reading a
   * question — it is worse at *projecting* it, and the widening happens inside a trace the next
   * call never sees. Splitting the two halves needs the plan and the statement to be written by
   * different endpoints, and that is a property of the call site, not of the prompt: the plan
   * turn asks one provider, the generation turn asks another, and both are metered where they
   * are billed.
   */
  readonly planProvider?: LlmProvider;
  /**
   * Generate by decomposition: sub-questions with their own statements, then the answer.
   *
   * One switch for two halves that must agree — the prompt gains the instruction and the
   * reply is read from its last block instead of its first. Set separately, the two drift
   * into a pipeline whose prompt asks for steps and whose reader takes step one.
   */
  readonly decompose?: boolean;
  /**
   * Generate with the labelled step block in front of the statement.
   *
   * One switch, one half: unlike `decompose` the reader does not change, because the statement
   * still arrives in its own fenced block and every reader in this package already looks for
   * that block. What changes is what the prompt asks the model to write down first.
   */
  readonly reasoning?: 'sql-like';
  /**
   * Sampling temperature for every call this pipeline makes.
   *
   * `undefined` sends zero — the value every reading in `docs/benchmarks.md` was taken at, and
   * above zero enables self-consistency when the caller draws more than one sample. `null`
   * sends no temperature at all, for an endpoint that refuses the field instead of ignoring
   * it: a reasoning model that only accepts its own default answers a `temperature: 0` with a
   * 400, and before this the failure arrived as "the endpoint is unreachable".
   *
   * It reaches every turn, not just the statement — the repair turn, the audit turn, the
   * empty-result turn and the selector all go to the same endpoint, and a policy that stopped
   * at the first would fail on the turn a weak model depends on most.
   */
  readonly temperature?: number | null;
  /**
   * Ask for a thinking or a non-thinking decode, where the endpoint serves the choice.
   *
   * Absent by default, which sends nothing — the arrangement every published reading was taken
   * under, because the mode used to be chosen by picking a model name. Names are aliases and
   * aliases are re-pointed; a request that names the mode is the only form that survives that.
   * The endpoint must declare `thinkingSwitch`, or `adaptRequest` removes the field and counts it,
   * so a deployment that guesses wrong sees `samplingOmitted.thinking` rather than a wrong score.
   */
  readonly thinking?: boolean;
  /** When provided, a candidate is executed before it is accepted; failures
   *  become repair turns (syntax and binding errors, not wrong answers). Returning
   *  a row count opts the pipeline into the empty-result turn; returning nothing
   *  says the caller does not measure it. */
  readonly execute?: (sql: string) => Promise<{ readonly rows: number } | void>;
  /**
   * What each column stores, for the one rewrite the data proves before anything is executed.
   *
   * A statement that compares a column with a literal the column does not hold returns nothing,
   * and the prompt cannot prevent it: no schema card says which case a value is written in. Given
   * a reader, the pipeline asks the column and rewrites the literal to the spelling it stores —
   * one query, no call, applied to the statement the model wrote and to every statement a repair
   * writes. Measured on 1,532 dev questions at one 300 s ceiling, the ungated edit won 14 and lost
   * 0; the gated form (only after an empty result) won 7, which is what the extra condition cost.
   *
   * The reader returns `undefined` rather than an empty list when it could not read the column:
   * "this column holds nothing" and "I did not look" must not be the same answer, or the rule goes
   * silently inert on a broken connection.
   */
  readonly readColumnValues?: ColumnValues;
  /**
   * One more turn when an accepted statement returns no rows.
   *
   * Distinct from `maxRepairs`, which is budgeted for statements the engine refused:
   * this turn answers a statement the engine accepted and the question did not. It is
   * budgeted separately because a repair and an empty result are different failures
   * and folding them into one counter would make the cost of each unreadable.
   *
   * `diagnosed` sends what the result says; `blind` sends nothing about it, which is
   * the control that prices the information rather than the extra call.
   */
  readonly emptyRetry?: 'diagnosed' | 'blind';
  /**
   * What a repair turn says: the diagnosed message (default) or the engine's raw error.
   *
   * The raw mode is not a fallback; it is the control. Diagnosed repair costs the same
   * number of calls either way, so the only way to know whether the diagnosis earns them
   * is to run both on the same cases.
   */
  readonly repairFeedback?: 'diagnosed' | 'raw';
  /**
   * One more turn after a statement is accepted: ask the model which of the question's
   * conditions it failed to write, and keep the statement it writes next.
   *
   * This is aimed at the failure class no result-based trigger can see — the statement runs,
   * returns rows and is still wrong because a filter is missing (16.1-18.8pp of Mini-Dev).
   * The turn fires on the accepted statement, before any execution: a mechanism that waited
   * for the engine to complain would be blind to exactly the cases it exists for. It costs
   * one call and re-sends the conversation, which is what `audit` in the meter prices.
   */
  readonly audit?: 'conditions';
  /**
   * Real-time stage events, failure callbacks and the shared metrics contract.
   *
   * Every stage this pipeline owns (`prompt`, `interpret`, `plan`, `generate`, `guard`,
   * `execute`, `repair`, `rewrite`, `ground`, `audit`, `retry`) and every provider call is
   * reported through this sink; a handler that throws is swallowed. Absent means no observer is
   * allocated and the query path is byte-for-byte unchanged.
   */
  readonly observability?: ObservabilityOptions;
  /**
   * Pipeline node callbacks, trace lifecycle hooks and the two async prompt seams.
   *
   * Observation callbacks run where each node starts and ends; `prompt.augment` may return
   * quoted blocks for the generation prompt and `repair.hint` text for a repair turn. Empty,
   * failing or timed-out interceptors leave the prompt byte-identical. Absent with no
   * `observability` handler means the shared no-op runtime and no trace id.
   */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions applied to every request this pipeline handles; a request may add its own. */
  readonly dimensions?: Dimensions;
  /**
   * Called once per `ask`, immediately after the trace opens and before the first stage.
   *
   * A host connector (memory, tracing) binds the request's text and schema to the trace here;
   * without it the observability events carry only the trace id. Isolated like the observers: a
   * throwing handler never reaches the query. Only a hook, no behaviour change when absent.
   */
  readonly onTraceStart?: (start: TraceStart) => void;
  /**
   * Called on a failed, repairable attempt before the next turn is assembled.
   *
   * Its resolved text is appended to the repair user message under the diagnosis, and only then
   * — an absent hook, a throwing hook, or an empty return leave the message byte-identical.
   * This is the injection point a memory flywheel uses to recall after failure rather than
   * before the first answer.
   */
  readonly recallOnFailure?: (failure: RepairFailure) => Promise<string | undefined> | string | undefined;
}

export interface AskRequest {
  readonly question: string;
  readonly schema: readonly SchemaTable[];
  /** Per-call bounded dialogue card; absent or empty leaves the prompt byte-identical. */
  readonly dialogue?: string;
  /** Per-request host dimensions, merged over the pipeline's and sanitised by the runtime. */
  readonly dimensions?: Dimensions;
  /** Inbound W3C `traceparent` header; a valid value makes this request a child of that trace. */
  readonly traceparent?: string;
}

export interface AskResult {
  readonly sql: string;
  readonly attempts: number;
  readonly linked: readonly LinkedColumn[];
  /**
   * Why each rejected attempt was rejected, in order.
   *
   * Recorded so a repair can be priced: `attempts` alone cannot tell a run where the
   * first statement was refused for a reason the schema could have prevented from one
   * where three different mistakes were made.
   */
  readonly failures: readonly FailureClass[];
  /** One-line diagnoses, for artifacts and logs. */
  readonly diagnoses: readonly string[];
  /**
   * What the empty-result turn did, when the pipeline was allowed one.
   *
   * `fired` is the reach of the mechanism and `recovered` is its yield; a run that
   * reports the first without the second cannot say whether the call was worth it.
   */
  readonly emptyRetry?: { readonly fired: boolean; readonly recovered: boolean };
  /**
   * What the audit turn found and did.
   *
   * `named` is the reach — how many conditions the model said were missing — and
   * `rewritten` is the yield. An arm whose audit names nothing on most cases is not a
   * mechanism that failed; it is evidence about where the missing filters are decided,
   * and without the count the two readings look the same.
   */
  readonly audit?: { readonly fired: boolean; readonly named: number; readonly rewritten: boolean };
  /**
   * How many literals the data settled, and how many it had an opinion about.
   *
   * `substitutions` is the reach of the rewrite. `refused` is what the rewrite could not settle —
   * a value the column does not hold, two spellings of it, or a column that could not be read —
   * and reporting it is what keeps a silent no-op from reading like a mechanism that fired.
   */
  readonly grounding?: { readonly substitutions: number; readonly refused: number };
  /**
   * The row cap this turn removed, when the statement could not justify it.
   *
   * Reported rather than inferred from the statement, for the reason `grounding` is: an edit that
   * fires and an edit that silently does nothing leave the same SQL shape here, and only one of
   * them is a mechanism. `cap` is the clause as the model wrote it.
   */
  readonly capStripped?: string;
  /**
   * The sort key a null guard was placed in front of, as the statement wrote it.
   *
   * Reported for the same reason the stripped cap is: the edit exists to stop an unknown value from
   * winning an extreme, and a case whose key was already guarded, whose dialect is unknown, or
   * whose statement carried no row cap looks identical in the result. `key` is the expression the
   * statement sorted by; `undefined` means the rule declined, not that it failed.
   */
  readonly nullOrderGuarded?: string;
  /**
   * How many sub-statements the reply wrote, when the pipeline asked for a decomposition.
   *
   * Reported rather than assumed: an instruction a model ignores leaves an arm that is
   * the plain generator with a longer prompt, and without this count the two are
   * indistinguishable in the artifact.
   */
  readonly decomposedSteps?: number;
  /**
   * The shape of the reply the prompt produced, read at the moment the guard accepted it.
   *
   * Reported for the same reason `decomposedSteps` is, one level up: an arm is a prompt, and
   * a prompt's first failure on an unfamiliar model is not a wrong statement but an unreadable
   * one. Reading the shape here — before any execution, before the audit and the empty-result
   * turn — keeps the profile a property of this arm's prompt rather than of every lever the
   * arm also carries.
   */
  readonly shape?: ReplyShape;
  /**
   * The endpoint stopped at the token cap, and the statement still parsed.
   *
   * Present only when both are true, which is the only case that needs saying: a truncated reply
   * with no statement in it already fails as `shape`, and an untruncated reply has nothing to
   * report. Reporting the pair keeps a cap from being invisible — an arm with a tight cap and an
   * arm with a generous one score differently, and without this column the difference reads as a
   * difference in the model.
   */
  readonly truncated?: boolean;
  /**
   * The observability trace this request ran under, present only when a trace was allocated.
   *
   * A host connector uses it to file the answer against the attempt records the observer
   * opened; without callbacks the field is absent, so an unobserved result is unchanged.
   */
  readonly traceId?: string;
}

const SQL_FENCE = /```(?:sql)?\s*([\s\S]*?)```/gi;

/**
 * The statement in a reply, read from the first fence unless the prompt asked for a shape whose
 * answer is the last one.
 *
 * The default is the first fence because that is what a one-statement prompt produces, and a
 * reader that went looking for the end of a reply would return the model's afterthought on the
 * replies that carry one. `last` exists for the two prompts whose *format* is a sequence — the
 * decomposition and the whole-prompt templates — where the first fence is a sub-question that
 * runs, returns rows and answers something else. `readStatement` is the function callers should
 * use: it takes the prompt rather than a flag, so a reader cannot disagree with the prompt that
 * produced the reply.
 */
export function extractSql(text: string, options: { readonly last?: boolean } = {}): string {
  const blocks = [...text.matchAll(SQL_FENCE)].map((match) => (match[1] ?? '').trim()).filter((block) => block.length > 0);
  const candidate = blocks.length === 0 ? text.trim() : options.last === true ? (blocks[blocks.length - 1] as string) : (blocks[0] as string);
  const withoutPrefix = candidate.replace(/^sql:\s*/i, '');
  return withoutPrefix.trim();
}

/** What a caller knows about the prompt that produced a reply. */
export interface StatementReaderOptions {
  /** The prompt asked for sub-statements before the answer. */
  readonly decompose?: boolean;
  /** The prompt is a whole template whose answer is its last statement. */
  readonly template?: PromptTemplate;
  /** The prompt asked for one fence, but models fence each step anyway. */
  readonly last?: boolean;
}

/**
 * Read the statement a prompt asked for, by the prompt rather than by the caller's memory.
 *
 * Written after a reader and its own comment disagreed: `eval/bird/run.ts`'s reconcile turn called
 * `extractSql` under a comment that said it took the last fenced statement, and the function it
 * called took the first. The reply the reconcile prompt asks for is a line per result group
 * followed by the statement, and a model that fences each group's statement — several do — had its
 * correction read off group one, which is a candidate's own statement: the turn then looks like a
 * restatement and the funnel counts it as one. A caller that passes the prompt it sent cannot make
 * that mistake, and there is one place where "which block" is decided.
 *
 * `steps` is reported only for a decomposition, because that is the only prompt that asks for
 * them: a template's `Sub question:` lines are its own format, and counting nothing there is a
 * reading about this project's marker, not about the reply.
 */
export function readStatement(text: string, options: StatementReaderOptions = {}): { sql: string; steps: number } {
  const last = options.last === true || options.decompose === true || options.template !== undefined;
  if (!last) return { sql: extractSql(text), steps: 0 };
  const parsed = parseDecomposed(text);
  return { sql: parsed.sql, steps: options.decompose === true ? parsed.steps : 0 };
}

export function buildSqlPrompt(
  question: string,
  schema: readonly SchemaTable[],
  options: boolean | PromptOptions = false,
): string {
  const resolved: PromptOptions = typeof options === 'boolean' ? { samples: options } : options;
  if (resolved.template === undefined && (resolved.userLeadOnly === true || resolved.closingFirst === true)) {
    throw new Error('userLeadOnly and closingFirst act on a template prompt; name a template or drop the option');
  }
  if (resolved.template !== undefined) {
    // Before anything is assembled: a template is the whole prompt, so a block it cannot carry
    // must stop the call rather than be dropped. `assertTemplateCarries` is the same rule the
    // harness applies to an arm, which is how the product and the measurement stay one thing.
    assertTemplateCarries({ ...resolved, template: resolved.template });
    return renderMacSqlBirdPrompt({
      question,
      schema,
      template: resolved.template,
      ...(resolved.evidence === undefined ? {} : { evidence: resolved.evidence }),
      ...(resolved.descriptions === undefined ? {} : { descriptions: resolved.descriptions }),
      ...(resolved.samples === undefined ? {} : { samples: resolved.samples }),
      ...(resolved.schemaLines === undefined ? {} : { schemaLines: resolved.schemaLines }),
      ...(resolved.tokenBudget === undefined ? {} : { tokenBudget: resolved.tokenBudget }),
      ...(resolved.examples === undefined ? {} : { examples: resolved.examples }),
      ...(resolved.demonstrations === undefined ? {} : { demonstrations: resolved.demonstrations }),
      ...(resolved.reasoning === undefined ? {} : { reasoning: resolved.reasoning }),
      ...(resolved.joinPaths === undefined ? {} : { joinPaths: resolved.joinPaths }),
      ...(resolved.closingFirst === true ? { closingFirst: true } : {}),
    });
  }
  const rules = [
    'You translate questions into one read-only SQL statement.',
    // The plain rule says "one statement", which contradicts a reply that also carries
    // step statements. Replacing it rather than appending to it keeps one instruction
    // about statements in the prompt; two would be read as permission by whichever the
    // model prefers.
    // The reasoning shape gets its own sentence for the same reason: it is a second shape of
    // reply, and a prompt carrying both "one statement" and "write these lines first" is a
    // prompt whose last instruction wins by accident rather than by design.
    resolved.reasoning === 'sql-like'
      ? 'Rules: SELECT only, no DDL or DML. The labelled lines are working notes and are not executed; the statement in the ```sql block must be a single SELECT with no comments.'
      : resolved.decompose === true
        ? 'Rules: SELECT only, no DDL or DML. The STEP lines are working notes and are not executed; the statement in the final block must be a single SELECT with no comments.'
        : 'Rules: SELECT only, no DDL or DML, one statement, no comments.',
    'Use only the filters the question states. Sample values are examples, not defaults.',
  ];
  if (resolved.dialect !== undefined) {
    rules.push(`Write ${resolved.dialect} SQL. Use only functions and syntax that ${resolved.dialect} supports.`);
  }
  for (const note of resolved.notes ?? []) rules.push(note);
  // Last, after any per-shape notes: the format instruction has to be the final word on
  // what the reply looks like, or a note about window functions reads as the ending.
  if (resolved.decompose === true) rules.push(...DECOMPOSE_RULES);
  if (resolved.reasoning === 'sql-like') rules.push(...SQL_LIKE_RULES);
  const context: string[] = [];
  if (resolved.rowSamples !== undefined && resolved.rowSamples.trim().length > 0) {
    // First among the data blocks, and immediately after the schema it describes: the rows are a
    // property of the tables above, and a block that arrived after the evidence would read as
    // counter-evidence to a hint rather than as the same database's contents.
    context.push(['Rows in this database:', resolved.rowSamples.trim()].join('\n'));
  }
  if (resolved.definitions !== undefined && resolved.definitions.trim().length > 0) {
    // The block arrives without its heading so that a caller cannot add a
    // heading for an empty block; the prompt owns the heading.
    context.push(['Semantics:', resolved.definitions.trim()].join('\n'));
  }
  if (resolved.evidence !== undefined && resolved.evidence.trim().length > 0) {
    context.push(`Evidence: ${resolved.evidence.trim()}`);
  }
  if (resolved.joinPaths !== undefined && resolved.joinPaths.trim().length > 0) {
    context.push(['Join paths:', resolved.joinPaths.trim()].join('\n'));
  }
  if (resolved.interpretation !== undefined && resolved.interpretation.trim().length > 0) {
    context.push(`Interpretation: ${resolved.interpretation.trim()}`);
  }
  if (resolved.plan !== undefined && resolved.plan.trim().length > 0) {
    context.push(['Plan:', resolved.plan.trim()].join('\n'));
  }
  if (resolved.values !== undefined && resolved.values.trim().length > 0) {
    context.push(['Values in this database named by the question:', resolved.values.trim()].join('\n'));
  }
  if (resolved.demonstrations !== undefined && resolved.demonstrations.trim().length > 0) {
    context.push(
      [
        'Examples from other databases (their tables and columns are not the ones above; imitate the shape, not the identifiers):',
        resolved.demonstrations.trim(),
      ].join('\n'),
    );
  }
  if (resolved.knowledge !== undefined && resolved.knowledge.trim().length > 0) {
    // Data, not a rule: the heading is a section label, so a remembered case reads as
    // something observed rather than as an instruction that overrides the question.
    context.push(['Recalled knowledge:', resolved.knowledge.trim()].join('\n'));
  }
  if (resolved.dialogue !== undefined && resolved.dialogue.trim().length > 0) {
    // Resolved values only: the card carries the standalone questions, the resolved requests
    // and the observed shapes. The heading keeps it distinct from recalled knowledge.
    context.push(['Resolved dialogue:', resolved.dialogue.trim()].join('\n'));
  }
  for (const block of resolved.blocks ?? []) {
    // Host blocks keep their own heading and are rendered by the shared renderer, so the same
    // block produces the same bytes wherever it is injected. An empty block adds nothing.
    const rendered = renderPromptBlock(block);
    if (rendered.length > 0) context.push(rendered);
  }
  return [
    ...rules,
    'Schema:',
    renderSchemaCard(schema, resolved.schemaLines ?? 40, resolved),
    ...context,
    `Question: ${question}`,
  ].join('\n');
}

/**
 * The error a caller sees when the repair budget is spent.
 *
 * It carries the last diagnosis, the classes of every failure and the statement that
 * was rejected, because "the model could not produce a statement" is a fact the caller
 * can do nothing with.
 */
function exhaustedCodeOf(failureClass: FailureClass): ErrorCode {
  return failureClass === 'guard' || failureClass === 'permission' ? 'NL2C_E_GUARD_REJECTED' : 'NL2C_E_ENGINE_FAILED';
}

function exhausted(
  diagnosis: Diagnosis,
  attempts: number,
  sql: string,
  failures: readonly FailureClass[],
  diagnoses: readonly string[],
  shape: ReplyShape | undefined,
): Error {
  const code = exhaustedCodeOf(diagnosis.failureClass);
  return toNl2ChartsError(
    code,
    diagnosis.failureClass === 'guard' ? 'model could not produce a safe statement' : 'model could not produce an executable statement',
    undefined,
    // The shape travels with the failure, not only with the success: an arm where every reply
    // was unreadable is the case a profile is most needed for, and it is the one a caller can
    // otherwise only report as a zero.
    { attempts, lastError: diagnosis.summary, lastSql: sql, failureClasses: failures, diagnoses, ...(shape === undefined ? {} : { lastShape: shape }) },
  );
}

export interface AskMessagesInput {
  readonly question: string;
  readonly schema: readonly SchemaTable[];
  readonly prompt?: PromptOptions;
  /** Per-call dialogue card; overrides `prompt.dialogue` when both are present. */
  readonly dialogue?: string;
  readonly linking?: boolean;
  /** Which recallers the linker may use; absent means its default set. */
  readonly recallers?: readonly Recaller[];
  /**
   * Columns recalled by an external recaller (e.g. the zero-LLM vector recaller) to union
   * into the "Likely columns" hint. Opt-in and byte-absent by default: when omitted or empty
   * the prompt is identical to the lexical-only one, so no shipped arm changes. A column that
   * both arms found is merged, never duplicated, and its `recalledBy` reports both sources.
   */
  readonly extraLinked?: readonly LinkedColumn[];
  /** Let the linker read `prompt.evidence` as well as the question. */
  readonly linkEvidence?: boolean;
  readonly samples?: boolean;
  readonly interpretation?: string;
  readonly plan?: string;
  /** Ask for a decomposition inside the same reply; the reader follows this switch. */
  readonly decompose?: boolean;
  /** Ask for the labelled step block; the reader is unchanged, because the block is not one. */
  readonly reasoning?: 'sql-like';
  readonly topK?: number;
  /** Host prompt blocks rendered before the question; absent leaves the prompt byte-identical. */
  readonly blocks?: readonly PromptBlock[];
}

/**
 * The two messages the SQL call sees, built in one place.
 *
 * Extracted so a caller that needs to continue the same conversation — the empty-result
 * turn does — can reproduce the first two messages byte for byte. A second builder that
 * drifted would make the extra turn a different prompt, and the arm that spends it would
 * be measuring the drift.
 */
export function buildAskMessages(input: AskMessagesInput): {
  messages: readonly [LlmMessage, LlmMessage];
  linked: readonly LinkedColumn[];
} {
  // The linker reads text, not a question, so a caller that wants the dataset's hint read too
  // hands it the same string the model will see. The evidence is trimmed and joined with one
  // space: it is a second sentence about the same question, and a separator the tokenizer drops
  // anyway would only make the two call sites differ by a character.
  const evidenceText = input.linkEvidence === true ? (input.prompt?.evidence ?? '').trim() : '';
  const linkText = evidenceText === '' ? input.question : `${input.question} ${evidenceText}`;
  const lexical = input.linking === false ? [] : linkSchema(linkText, input.schema, input.topK ?? 12, input.recallers);
  // The injected recaller is opt-in. When it is absent or empty the union returns the lexical
  // list in the same order and with the same object identity, so every shipped arm's prompt is
  // byte-for-byte what it was before this field existed. Non-empty, the two arms are unioned by
  // `table.column` with first-seen order and score — never summed across scales. `linking=false`
  // is the explicit "no hint" switch and wins over an injected recaller.
  const linked =
    input.linking === false || input.extraLinked === undefined || input.extraLinked.length === 0
      ? lexical
      : mergeLinkedColumns(lexical, input.extraLinked);
  const schemaHint =
    input.linking === false
      ? 'Use the schema above.'
      : linked.length > 0
        ? `Likely columns: ${linked.map((column) => `${column.table}.${column.column}`).join(', ')}`
        : 'No column matched; use the schema above.';
  const leadOnly = input.prompt?.userLeadOnly === true;
  if (leadOnly && input.linking !== false) {
    throw new Error('userLeadOnly sends only the fixed lead in the user turn and requires linking: false');
  }
  return {
    linked,
    messages: [
      {
        role: 'system',
        content: buildSqlPrompt(input.question, input.schema, {
          samples: input.samples === true,
          ...input.prompt,
          ...(input.dialogue === undefined ? {} : { dialogue: input.dialogue }),
          ...(input.interpretation === undefined ? {} : { interpretation: input.interpretation }),
          ...(input.plan === undefined ? {} : { plan: input.plan }),
          // After the spread: a caller that supplies `prompt.decompose` and a pipeline
          // switch that disagrees resolves to the pipeline's switch, which is the one the
          // reader obeys.
          decompose: input.decompose === true || input.prompt?.decompose === true,
          // After the spread for the same reason, and one level over: a prompt profile that
          // asks for the block and a pipeline switch that does not is a disagreement the
          // reader cannot see either.
          ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
          ...(input.blocks === undefined ? {} : { blocks: input.blocks }),
        }),
      },
      { role: 'user', content: leadOnly ? `${schemaHint}\n` : `${schemaHint}\n${input.question}` },
    ],
  };
}

/**
 * Question -> guarded SQL. The guard is applied to every candidate, including
 * repairs: a model that "fixes" a query by dropping a table is refused.
 */
export function createPipeline(options: PipelineOptions): {
  ask(request: AskRequest): Promise<AskResult>;
} {
  // Three, not two. Two is MAC-SQL's and CHASE-SQL's choice, but both stop after a
  // second failure and ours did so with a single generic sentence; with a diagnosis
  // that names the invented identifier, the third turn is the one that can act on it.
  // The value is configurable because a caller with a slow endpoint pays for it.
  const maxRepairs = options.maxRepairs ?? 3;
  const topK = options.topK ?? 12;
  // Resolved once, so every turn sends the same answer and `null` survives: `??` would
  // turn "do not name a value" into "hold the model at zero" and the endpoint that refuses
  // the field would still refuse it.
  const temperature = turnTemperature(options.temperature);
  // One cache per pipeline, not per ask: the schema side of the vector recall is identical across
  // questions, so the first ask embeds the columns and every later ask reuses those vectors instead
  // of paying the endpoint for a recomputation that cannot change the ranking.
  const recallProvider =
    options.recallProvider === undefined ? undefined : withEmbeddingCache(options.recallProvider);

  return {
    async ask(request) {
      const runtime = createCallbackRuntime({
        ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
        ...(options.observability === undefined ? {} : { observability: options.observability }),
        ...(options.dimensions === undefined && request.dimensions === undefined
          ? {}
          : { dimensions: mergeDimensions(options.dimensions, request.dimensions) }),
        ...(request.traceparent === undefined ? {} : { traceContext: { traceparent: request.traceparent } }),
        surface: 'ask',
      });
      const observer = runtime.observer;
      const digest = schemaDigest(request.schema);
      const traceIdField = runtime.traceId === '' ? {} : { traceId: runtime.traceId };
      if (options.onTraceStart !== undefined) {
        try {
          options.onTraceStart({ traceId: runtime.traceId, question: request.question, schema: request.schema });
        } catch {
          // A host connector callback is isolated on the same rule as the observers.
        }
      }
      const trace = runtime.startTrace('ask', { question: request.question, schemaDigest: digest });
      const requestNode = runtime.startNode('request', {
        surface: 'ask',
        question: request.question,
        schemaDigest: digest,
        model: options.provider.model,
      });
      const reportValidation = (
        stage: ExecutionStage,
        validator: ValidationValidator,
        target: ValidationTarget,
        ok: boolean,
        extra: {
          readonly reason?: string;
          readonly issues?: readonly ValidationIssue[];
          readonly attempt?: number;
          readonly durationMs?: number;
        } = {},
      ): void => {
        const node = runtime.startNode(
          'validate',
          { validator, target },
          extra.attempt === undefined ? {} : { attempt: extra.attempt },
        );
        runtime.validation({
          stage,
          validator,
          target,
          ok,
          ...(extra.reason === undefined ? {} : { reason: extra.reason }),
          ...(extra.issues === undefined ? {} : { issues: extra.issues }),
          ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
          ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
        });
        node.end({
          payload: {
            ok,
            ...(extra.reason === undefined ? {} : { reason: extra.reason }),
            ...(extra.issues === undefined ? {} : { issues: extra.issues.map((issue) => issue.code) }),
          },
          status: ok ? 'ok' : 'skipped',
        });
      };
      let attempts = 0;
      const run = async (): Promise<AskResult> => {
      // One extra call, only when asked: a reading of the question, written with
      // the column semantics in view, then carried into the SQL prompt.
      let interpretation: string | undefined;
      if (options.interpret === true) {
        const interpretSpan = observer.start('interpret');
        const interpretNode = runtime.startNode('interpret', { attempt: 1, model: options.provider.model });
        try {
          const parsed = await withObservedStage(interpretSpan, async () => {
            const reading = await observedComplete(
              interpretSpan,
              options.provider,
              {
                messages: [
                  { role: 'system', content: buildInterpretationPrompt(request.question, request.schema) },
                  { role: 'user', content: request.question },
                ],
                temperature,
                ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
                // Named for the meter: this call exists only on an arm that asked for a reading, and
                // a cost table that folded it into generation would make it look like part of the
                // statement's price.
                purpose: 'interpret',
              },
              { purpose: 'interpret' },
            );
            return parseInterpretation(reading.text);
          });
          if (parsed.length > 0) interpretation = parsed;
          interpretSpan.end({ status: 'ok', attrs: { 'nl2charts.interpret.found': parsed.length > 0 } });
          interpretNode.end({ payload: { ok: parsed.length > 0, chars: parsed.length } });
          reportValidation('interpret', 'llm.interpret', 'llm_reply', parsed.length > 0, {
            ...(parsed.length > 0 ? {} : { reason: 'empty-interpretation' }),
            attempt: 1,
          });
        } catch (error) {
          interpretNode.end({ payload: { ok: false }, status: 'error', ...failureFieldsOf(error) });
          throw error;
        }
      }
      // One extra call, only when asked: the plan is written with the schema in view
      // and then carried into the SQL prompt as its own block.
      let plan: string | undefined;
      if (options.plan === true) {
        const planSpan = observer.start('plan');
        const planner = options.planProvider ?? options.provider;
        const planNode = runtime.startNode('plan', { attempt: 1, model: planner.model });
        try {
          const parsed = await withObservedStage(planSpan, async () => {
            const planned = await observedComplete(
              planSpan,
              planner,
              {
                messages: [{ role: 'user', content: buildPlanPrompt(request.question, request.schema) }],
                temperature,
                ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
                purpose: 'plan',
              },
              { purpose: 'plan' },
            );
            return parsePlan(planned.text);
          });
          if (parsed.length > 0) plan = parsed;
          planSpan.end({ status: 'ok', attrs: { 'nl2charts.plan.found': parsed.length > 0 } });
          planNode.end({ payload: { ok: parsed.length > 0, chars: parsed.length } });
          reportValidation('plan', 'llm.plan', 'llm_reply', parsed.length > 0, {
            ...(parsed.length > 0 ? {} : { reason: 'empty-plan' }),
            attempt: 1,
          });
        } catch (error) {
          planNode.end({ payload: { ok: false }, status: 'error', ...failureFieldsOf(error) });
          throw error;
        }
      }
      // The opt-in recall is resolved before the builder so the experiment arm and the product
      // arm take one path. Skip the embed entirely when the hint is switched off — paying for
      // vectors `buildAskMessages` will discard is a cost with no effect. Absent provider or
      // empty schema both resolve to a value the builder treats as byte-absent.
      const promptSpan = observer.start('prompt', {
        'nl2charts.linking': options.linking !== false,
        'nl2charts.schema.tables': request.schema.length,
      });
      const promptNode = runtime.startNode('prompt', { attempt: 1, model: options.provider.model });
      let built: ReturnType<typeof buildAskMessages>;
      try {
        const augment = await runtime.runPromptAugment({
          surface: 'ask',
          traceId: runtime.traceId,
          question: request.question,
          schemaDigest: digest,
          attempt: 1,
          phase: 'generate',
          dimensions: runtime.dimensions,
        });
        const blocks = augment?.blocks ?? [];
        built = await withObservedStage(promptSpan, async () => {
          const extraLinked =
            options.linking === false
              ? undefined
              : await resolveExtraLinked(
                  request.question,
                  request.schema,
                  recallProvider,
                  options.recallOptions,
                );
          return buildAskMessages({
            question: request.question,
            schema: request.schema,
            ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
            ...(request.dialogue === undefined ? {} : { dialogue: request.dialogue }),
            ...(options.linking === undefined ? {} : { linking: options.linking }),
            ...(options.recallers === undefined ? {} : { recallers: options.recallers }),
            ...(extraLinked === undefined ? {} : { extraLinked }),
            ...(options.linkEvidence === undefined ? {} : { linkEvidence: options.linkEvidence }),
            ...(options.samples === undefined ? {} : { samples: options.samples }),
            ...(interpretation === undefined ? {} : { interpretation }),
            ...(plan === undefined ? {} : { plan }),
            decompose: options.decompose === true,
            ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
            ...(blocks.length === 0 ? {} : { blocks }),
            topK,
          });
        });
        promptSpan.end({ status: 'ok', attrs: { 'nl2charts.linked': built.linked.length } });
        promptNode.end({ payload: { ok: true, chars: built.messages[0].content.length } });
      } catch (error) {
        promptNode.end({ payload: { ok: false }, status: 'error', ...failureFieldsOf(error) });
        throw error;
      }
      // The builder returns a pair; the repair loop appends to a copy of it.
      const messages: LlmMessage[] = [...built.messages];
      const linked = built.linked;

      let lastFailureClass: FailureClass | undefined;
      let lastErrorCode: ErrorCode | undefined;
      const failures: FailureClass[] = [];
      const diagnoses: string[] = [];
      // The first reply, kept across repair turns: the profile describes what the prompt
      // produced before any feedback was in front of the model, and the same reading is taken
      // for a sampling arm, so an arm's profile does not depend on how many turns it spent.
      let firstShape: ReplyShape | undefined;
      // One reader for every reply, including repairs and the empty-result turn: a
      // statement written under the decomposition prompt is read from its last block each
      // time, so a repair cannot silently fall back to reading step one. The reader is chosen by
      // the prompt that produced the reply, because that is the only place the answer's position
      // is decided: a template whose format is sub-question-after-sub-question puts the answer
      // last for the same reason a decomposition does.
      const readReply = (text: string): { sql: string; steps: number } =>
        readStatement(text, {
          ...(options.decompose === true ? { decompose: true } : {}),
          ...(options.prompt?.template === undefined ? {} : { template: options.prompt.template }),
        });
      for (;;) {
        attempts += 1;
        const turnStage = attempts === 1 ? 'generate' : 'repair';
        const turnSpan = observer.start(turnStage, { 'nl2charts.attempt': attempts }, { attempt: attempts });
        const promptChars = messages.reduce((total, message) => total + message.content.length, 0);
        let endTurnNode: (outcome: { readonly sql?: string; readonly ok: boolean; readonly truncated?: boolean }) => void;
        if (attempts === 1) {
          const generateNode = runtime.startNode(
            'generate',
            {
              attempt: attempts,
              provider: options.provider.id,
              model: options.provider.model,
              promptChars,
            },
            { attempt: attempts },
          );
          endTurnNode = (outcome) => {
            generateNode.end({
              payload: {
                ...(outcome.sql === undefined ? {} : { sql: outcome.sql }),
                ...(outcome.truncated === undefined ? {} : { truncated: outcome.truncated }),
                ...(outcome.sql === undefined ? {} : { shape: outcome.sql.length === 0 ? 'empty' : 'statement' }),
              },
              status: outcome.ok ? 'ok' : 'error',
            });
          };
        } else {
          const repairNode = runtime.startNode(
            'repair',
            {
              attempt: attempts,
              ...(lastFailureClass === undefined ? {} : { failureClass: lastFailureClass }),
              ...(lastErrorCode === undefined ? {} : { errorCode: lastErrorCode }),
            },
            { attempt: attempts },
          );
          endTurnNode = (outcome) => {
            repairNode.end({
              payload: { ...(outcome.sql === undefined ? {} : { sql: outcome.sql }), ok: outcome.ok },
              status: outcome.ok ? 'ok' : 'error',
            });
          };
        }
        let response: Awaited<ReturnType<typeof observedComplete>>;
        try {
          response = await withObservedStage(turnSpan, () =>
            observedComplete(
              turnSpan,
              options.provider,
              {
                messages,
                temperature,
                ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
                // The first turn is the statement the arm is named for; every later turn is a repair,
                // and a repair's price is the thing a repair arm is judged on. One label would make
                // "three attempts cost three times one attempt" an assumption instead of a column.
                purpose: attempts === 1 ? 'generate' : 'retry',
              },
              { purpose: attempts === 1 ? 'generate' : 'retry', attempt: attempts },
            ),
          );
        } catch (error) {
          endTurnNode({ ok: false });
          throw error;
        }
        turnSpan.end({
          status: 'ok',
          attrs: {
            'nl2charts.reply.chars': response.text.length,
            ...(response.finishReason === undefined ? {} : { 'nl2charts.reply.finish': response.finishReason }),
          },
        });
        const recordFailure = async (
          diagnosis: Diagnosis,
          span: ObservationSpan,
          sqlForError: string,
          errorCode: ErrorCode | undefined,
        ): Promise<void> => {
          failures.push(diagnosis.failureClass);
          diagnoses.push(diagnosis.summary);
          const diagnoseNode = runtime.startNode(
            'diagnose',
            {
              attempt: attempts,
              failureClass: diagnosis.failureClass,
              ...(errorCode === undefined ? {} : { errorCode }),
            },
            { attempt: attempts },
          );
          diagnoseNode.end({ payload: { failureClass: diagnosis.failureClass }, status: 'ok' });
          const terminal = attempts > maxRepairs;
          span.end({
            status: 'error',
            failureClass: diagnosis.failureClass,
            ...(terminal
              ? { errorCode: exhaustedCodeOf(diagnosis.failureClass) }
              : errorCode === undefined
                ? {}
                : { errorCode }),
            terminal,
            attrs: { 'nl2charts.attempt': attempts },
          });
          if (terminal) throw exhausted(diagnosis, attempts, sqlForError, failures, diagnoses, firstShape);
          lastFailureClass = diagnosis.failureClass;
          lastErrorCode = errorCode;
          let recalled: string | undefined;
          if (options.recallOnFailure !== undefined) {
            try {
              recalled = await options.recallOnFailure({
                traceId: runtime.traceId,
                question: request.question,
                attempt: attempts,
                failureClass: diagnosis.failureClass,
                ...(errorCode === undefined ? {} : { errorCode }),
                diagnosis: diagnosis.summary,
                sql,
              });
            } catch {
              // A host connector that fails to recall must not fail the repair turn.
              recalled = undefined;
            }
          }
          const hint = await runtime.runRepairHint({
            surface: 'ask',
            traceId: runtime.traceId,
            question: request.question,
            schemaDigest: digest,
            attempt: attempts,
            phase: 'repair',
            failureClass: diagnosis.failureClass,
            ...(errorCode === undefined ? {} : { errorCode }),
            diagnosis: diagnosis.summary,
            dimensions: runtime.dimensions,
          });
          const memory = [recalled ?? '', hint ?? '']
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
            .join('\n\n');
          messages.push({ role: 'assistant', content: response.text });
          messages.push({
            role: 'user',
            content: memory.length === 0 ? diagnosis.feedback : `${diagnosis.feedback}\n\n${memory}`,
          });
        };
        const read = readReply(response.text);
        if (firstShape === undefined) firstShape = replyShape(response.text);
        const sql = read.sql;
        const steps = options.decompose === true ? { decomposedSteps: read.steps } : {};
        // Two facts about the channel, read before the guard sees anything, because both of
        // them decide *whether this is a statement* rather than whether it is a safe one.
        //
        // `truncated` is the endpoint saying it stopped at the cap. `attempted` is whether the
        // reply opens with a word the guard's policy names as SQL. A reply that is neither is
        // prose, and prose must not reach `inspectSql`: the gate would reject it for whichever
        // character it happened to trip on and the report would call that reason a safety
        // finding. Sending a model "your statement was unsafe" about a paragraph it wrote instead
        // of a statement spends the repair turn on a defect it does not have.
        const truncated = response.finishReason === 'length';
        const attempted = attemptsStatement(sql);
        // A cut-off reply is never diagnosed as an unsafe one, even when it opens with `select`:
        // the bytes are a prefix of what the model meant to write, so whatever the gate objects
        // to is a property of the cut. `shaped` is therefore `truncated || !attempted`, and the
        // guard speaks only for an untruncated reply that tried to be a statement.
        const shaped = truncated || !attempted;
        reportValidation(turnStage, 'llm.reply_shape', 'llm_reply', !shaped, {
          ...(shaped ? { reason: truncated ? 'truncated' : 'no-statement' } : {}),
          attempt: attempts,
        });
        const verdict = inspectSql(sql);
        reportValidation('guard', 'sql.guard', 'sql', verdict.ok, {
          ...(verdict.ok ? {} : { reason: verdict.reason }),
          attempt: attempts,
        });
        endTurnNode({ sql, ok: !shaped && verdict.ok, truncated });
        const guardSpan = observer.start('guard', { 'nl2charts.attempt': attempts }, { attempt: attempts });
        const guardNode = runtime.startNode(
          'guard',
          { attempt: attempts, sqlChars: sql.length },
          { attempt: attempts },
        );
        // Reported on the answer as well as refused when there is nothing to report on: a reply
        // the cap cut, whose statement still parsed, is a statement the caller should know is a
        // prefix. Counting these is how a cap gets priced — `truncated && passed` is the cost of
        // a cap too tight, and `truncated && !passed` is the cost of a reply too long.
        const cut = truncated ? { truncated: true as const } : {};
        if (verdict.ok) {
          guardSpan.end({ status: 'ok', attrs: { 'nl2charts.guard': 'accepted' } });
          guardNode.end({ payload: { ok: true } });
          // Read once, where the guard says yes: this is the reply the arm's own prompt
          // produced, and the turns appended below belong to levers the arm may or may not
          // carry. A profile that included them would make `inline+evidence` and
          // `inline+evidence+audit` differ on a dimension neither of them changed.
          const shape = firstShape === undefined ? {} : { shape: firstShape };
          // The audit turn, when the arm asked for it: the statement the guard accepted goes
          // back in front of the model with the question, and the statement it writes next is
          // the one executed. It runs *before* any execution on purpose — the failure class it
          // targets is the one that runs and returns rows, so a trigger keyed on the engine's
          // answer would never fire on it.
          let audited: { readonly sql: string; readonly named: number } | undefined;
          if (options.audit === 'conditions') {
            const auditSpan = observer.start('audit', { 'nl2charts.attempt': attempts }, { attempt: attempts });
            const auditNode = runtime.startNode('audit', { attempt: attempts }, { attempt: attempts });
            try {
              const checked = await withObservedStage(auditSpan, () =>
                auditStatement({
                  provider: options.provider,
                  question: request.question,
                  messages,
                  previous: response.text,
                  statement: sql,
                  temperature,
                  ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
                  read: (text: string) => readReply(text).sql,
                  span: auditSpan,
                }),
              );
              audited = checked;
              auditSpan.end({
                status: 'ok',
                attrs: { 'nl2charts.audit.named': checked.named, 'nl2charts.audit.rewritten': checked.sql !== sql },
              });
              auditNode.end({ payload: { fired: true, changedCount: checked.sql !== sql ? 1 : 0 } });
            } catch (error) {
              auditNode.end({ payload: { fired: true }, status: 'error', ...failureFieldsOf(error) });
              throw error;
            }
          }
          const written = audited === undefined ? sql : audited.sql;
          const spent = audited === undefined ? attempts : attempts + 1;
          const audit = audited === undefined ? {} : { audit: { fired: true, named: audited.named, rewritten: written !== sql } };
          // The one rewrite the data proves, applied to whatever statement is about to run — the
          // generation's, a repair's, or the audit turn's. It sits here rather than on the first
          // `sql` because every one of those is a statement the model wrote from the same prompt,
          // and a rule that only reached the first would price itself on the turns it never saw.
          let grounded: Awaited<ReturnType<typeof groundLiterals>> | undefined;
          const readColumnValues = options.readColumnValues;
          if (readColumnValues !== undefined) {
            const groundSpan = observer.start('ground', { 'nl2charts.attempt': attempts }, { attempt: attempts });
            const groundNode = runtime.startNode('ground', { attempt: attempts }, { attempt: attempts });
            try {
              grounded = await withObservedStage(groundSpan, () => groundLiterals(written, readColumnValues));
              groundSpan.end({
                status: 'ok',
                attrs: {
                  'nl2charts.ground.substitutions': grounded.substitutions.length,
                  'nl2charts.ground.refused': grounded.refused.length,
                },
              });
              groundNode.end({ payload: { fired: true, changedCount: grounded.substitutions.length } });
            } catch (error) {
              groundNode.end({ payload: { fired: true }, status: 'error', ...failureFieldsOf(error) });
              throw error;
            }
          }
          const substituted = grounded === undefined || grounded.substitutions.length === 0 ? written : grounded.sql;
          const grounding =
            grounded === undefined
              ? {}
              : { grounding: { substitutions: grounded.substitutions.length, refused: grounded.refused.length } };
          // The second engine-level rewrite, and the one that needs no data: a statement that keeps
          // the first k rows of an unordered relation is not answering the question it was asked,
          // and the clause it keeps the rows with is the only part of it that says so. It runs on
          // the statement that is about to execute, after the literals are grounded, because the two
          // edits touch different spans and a rule that ran before grounding would be measured on a
          // statement the run did not execute.
          const capNode = runtime.startNode('rewrite', { attempt: attempts }, { attempt: attempts });
          const capped = stripUnfoundedCap(substituted, request.question);
          if (capped !== undefined) {
            const rewriteSpan = observer.start('rewrite', { 'nl2charts.rewrite': 'cap-strip' });
            rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.fired': true } });
          }
          capNode.end({ payload: { fired: capped !== undefined, changedCount: capped === undefined ? 0 : 1 } });
          const stated = capped === undefined ? substituted : capped.sql;
          const cap = capped === undefined ? {} : { capStripped: capped.cap };
          // The third engine-level rewrite, and the second one that needs no data. It runs after the
          // cap strip rather than before it, and the order is load-bearing: a cap this pipeline just
          // decided the statement could not justify is gone by the time the guard looks for one, and
          // without a cap the sort order is unobservable — so the guard declines instead of prefixing
          // a key nothing will read. On the statements that keep their cap, `ORDER BY x ASC LIMIT 1`
          // becomes `ORDER BY x IS NULL, x ASC LIMIT 1`, which is the statement the question meant in
          // every engine that sorts an unknown value first.
          //
          // The dialect is the caller's, not a default. `guardNullOrder` declines an engine it has no
          // row for, which is why a caller that declared nothing gets the statement it wrote back
          // unchanged rather than a rewrite made on SQLite's behalf.
          const nullOrderNode = runtime.startNode('rewrite', { attempt: attempts }, { attempt: attempts });
          const guarded = guardNullOrder(stated, options.prompt?.dialect);
          if (guarded !== undefined) {
            const rewriteSpan = observer.start('rewrite', { 'nl2charts.rewrite': 'null-order' });
            rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.fired': true } });
          }
          nullOrderNode.end({ payload: { fired: guarded !== undefined, changedCount: guarded === undefined ? 0 : 1 } });
          const final = guarded === undefined ? stated : guarded.sql;
          const nullOrder = guarded === undefined ? {} : { nullOrderGuarded: guarded.key };
          const invalidAggregate = findNonNumericAggregate(final, request.schema);
          if (invalidAggregate !== undefined) {
            reportValidation('guard', 'sql.guard', 'sql', false, {
              reason: 'non-numeric-aggregate',
              attempt: attempts,
            });
            const aggregateSpan = observer.start(
              'guard',
              { 'nl2charts.attempt': attempts, 'nl2charts.guard.kind': 'aggregate' },
              { attempt: attempts },
            );
            const aggregateNode = runtime.startNode(
              'guard',
              { attempt: attempts, sqlChars: final.length },
              { attempt: attempts },
            );
            aggregateSpan.end({
              status: 'error',
              errorCode: 'NL2C_E_GUARD_REJECTED',
              failureClass: 'guard',
              terminal: true,
              attrs: {
                'nl2charts.guard.reason': 'non-numeric-aggregate',
                'nl2charts.guard.function': invalidAggregate.fn,
                'nl2charts.guard.column': `${invalidAggregate.table}.${invalidAggregate.column}`,
              },
            });
            aggregateNode.end({
              payload: { ok: false, reason: 'non-numeric-aggregate', sql: final },
              status: 'error',
              errorCode: 'NL2C_E_GUARD_REJECTED',
              failureClass: 'guard',
            });
            throw toNl2ChartsError(
              'NL2C_E_GUARD_REJECTED',
              `SQL guard refused ${invalidAggregate.fn.toUpperCase()}(${invalidAggregate.column}): ` +
                `${invalidAggregate.table}.${invalidAggregate.column} is declared ${invalidAggregate.type}, not numeric`,
              undefined,
              {
                reason: 'non-numeric-aggregate',
                function: invalidAggregate.fn,
                table: invalidAggregate.table,
                column: invalidAggregate.column,
                type: invalidAggregate.type,
              },
            );
          }
          if (!options.execute) {
            return {
              sql: final,
              attempts: spent,
              linked,
              failures,
              diagnoses,
              ...audit,
              ...grounding,
              ...cap,
              ...nullOrder,
              ...steps,
              ...shape,
              ...cut,
              ...traceIdField,
            };
          }
          const executeSpan = observer.start('execute', { 'nl2charts.attempt': attempts }, { attempt: attempts });
          const executeStartedAt = Date.now();
          const executeNode = runtime.startNode(
            'execute',
            {
              attempt: attempts,
              ...(options.prompt?.dialect === undefined ? {} : { dialect: options.prompt.dialect }),
            },
            { attempt: attempts },
          );
          let outcome: { readonly rows: number } | void;
          try {
            outcome = await options.execute(final);
          } catch (error) {
            executeNode.end({
              payload: { ok: false, durationMs: Date.now() - executeStartedAt },
              status: 'error',
              ...failureFieldsOf(error),
            });
            const diagnosis = diagnoseFailure({
              sql: final,
              schema: request.schema,
              ...(options.prompt?.dialect === undefined ? {} : { dialect: options.prompt.dialect }),
              ...(options.repairFeedback === undefined ? {} : { mode: options.repairFeedback }),
              error,
            });
            await recordFailure(diagnosis, executeSpan, final, errorCodeOf(error));
            continue;
          }
          const rows = rowCountOf(outcome);
          executeSpan.end({
            status: 'ok',
            attrs:
              rows === undefined
                ? { 'nl2charts.rows.measured': false }
                : { 'nl2charts.rows.measured': true, 'nl2charts.rows': rows },
          });
          executeNode.end({
            payload: {
              ok: true,
              ...(rows === undefined ? {} : { rowCount: rows }),
              truncated: false,
              durationMs: Date.now() - executeStartedAt,
            },
          });
          if (rows === 0 && options.emptyRetry !== undefined) {
            const retrySpan = observer.start(
              'retry',
              { 'nl2charts.attempt': attempts + 1, 'nl2charts.retry.mode': options.emptyRetry },
              { attempt: attempts + 1 },
            );
            const retryNode = runtime.startNode(
              'retry',
              { attempt: attempts + 1, reason: options.emptyRetry },
              { attempt: attempts + 1 },
            );
            let retried: { readonly sql: string; readonly recovered: boolean };
            try {
              retried = await retryEmpty({
                provider: options.provider,
                mode: options.emptyRetry,
                execute: options.execute,
                messages,
                previous: response.text,
                sql: final,
                temperature,
                read: (text: string) => readReply(text).sql,
                span: retrySpan,
              });
            } catch (error) {
              retryNode.end({ payload: { willRetry: false }, status: 'error', ...failureFieldsOf(error) });
              const diagnosis = diagnoseFailure({
                sql: final,
                schema: request.schema,
                ...(options.prompt?.dialect === undefined ? {} : { dialect: options.prompt.dialect }),
                ...(options.repairFeedback === undefined ? {} : { mode: options.repairFeedback }),
                error,
              });
              await recordFailure(diagnosis, retrySpan, final, errorCodeOf(error));
              continue;
            }
            retrySpan.end({
              status: 'ok',
              attrs: { 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': retried.recovered },
            });
            retryNode.end({ payload: { willRetry: true } });
            return {
              sql: retried.sql,
              attempts: spent + 1,
              linked,
              failures,
              diagnoses,
              emptyRetry: { fired: true, recovered: retried.recovered },
              ...audit,
              ...grounding,
              ...cap,
              ...nullOrder,
              ...steps,
              ...shape,
              ...traceIdField,
            };
          }
          return {
            sql: final,
            attempts: spent,
            linked,
            failures,
            diagnoses,
            ...audit,
            ...grounding,
            ...cap,
            ...nullOrder,
            ...steps,
            ...shape,
            ...cut,
            ...traceIdField,
          };
        }
        const diagnosis = diagnoseFailure({
          sql,
          schema: request.schema,
          ...(options.prompt?.dialect === undefined ? {} : { dialect: options.prompt.dialect }),
          ...(shaped
            ? {
                replyShape: {
                  kind: truncated ? ('truncated' as const) : ('no-statement' as const),
                  chars: response.text.trim().length,
                  ...(response.finishReason === undefined ? {} : { finishReason: response.finishReason }),
                },
              }
            : { guard: { reason: verdict.reason, detail: verdict.detail } }),
        });
        guardNode.end({
          payload: { ok: false, ...(shaped ? {} : { reason: verdict.reason }), sql },
          status: 'error',
        });
        await recordFailure(diagnosis, guardSpan, sql, undefined);
      }
      };
      try {
        const result = await run();
        runtime.finishTrace(trace, {
          status: 'ok',
          sql: result.sql,
          attempts: result.attempts,
          stage: 'generate',
        });
        requestNode.end({
          payload: { status: 'ok', attempts: result.attempts, traceId: runtime.traceId },
        });
        return result;
      } catch (error) {
        const code = isNl2ChartsError(error) ? error.code : undefined;
        const failure = failureFieldsOf(error).failureClass;
        const status = code === 'NL2C_E_GUARD_REJECTED' ? 'refused' : code === 'NL2C_E_TIMEOUT' ? 'aborted' : 'error';
        runtime.finishTrace(trace, {
          status,
          ...(code === undefined ? {} : { errorCode: code }),
          ...(failure === undefined ? {} : { failureClass: failure }),
        });
        requestNode.end({
          payload: { status, attempts, traceId: runtime.traceId },
          status: 'error',
          ...(code === undefined ? {} : { errorCode: code }),
          ...(failure === undefined ? {} : { failureClass: failure }),
        });
        throw error;
      }
    },
  };
}

/**
 * The row count an execution hook reported, or `undefined` when it reported none.
 *
 * A hook that returns nothing is not saying "zero rows"; it is saying it does not
 * measure them. Reading absence as emptiness would fire the retry on every case of
 * every caller that only wanted execution feedback.
 */
function rowCountOf(outcome: { readonly rows: number } | void): number | undefined {
  if (outcome === undefined || outcome === null || typeof outcome !== 'object') return undefined;
  return typeof outcome.rows === 'number' ? outcome.rows : undefined;
}

/**
 * One extra call that asks the model what its own statement left out.
 *
 * The turn is not a retry: it never sees a result, and the statement it is given was already
 * accepted by the guard. What it adds is a comparison the model did not make — the question's
 * conditions against the ones the statement wrote — and the reply is read for both halves,
 * the count of conditions it names (`named`) and the statement it writes (`sql`).
 *
 * A reply whose statement fails the guard is discarded and the original kept, for the same
 * reason a failed repair is discarded: the first statement is known to be safe, and a
 * second one that is not cannot be executed at all. The count still stands — the model did
 * say what it thought was missing, and dropping that reading because the statement was bad
 * would lose the only part of the turn that is evidence.
 */
async function auditStatement(input: {
  readonly provider: LlmProvider;
  readonly question: string;
  readonly messages: readonly LlmMessage[];
  readonly previous: string;
  readonly statement: string;
  readonly temperature: number | null;
  /**
   * The decode mode, carried through so that the audit turn runs in the same mode as the turn
   * it audits.
   *
   * This field was missing on the first attempt at this change, and the spread at the call site
   * made the omission compile: an object literal with a `...spread` does not get TypeScript's
   * excess-property check, so the audit call would have silently ignored a mode the rest of the
   * pipeline honoured — the exact shape of D49, where a declaration that never reaches the
   * mechanism reports as a mechanism that ran.
   */
  readonly thinking?: boolean;
  readonly read: (text: string) => string;
  /** The audit stage span, which parents the LLM call event. */
  readonly span: ObservationSpan;
}): Promise<{ readonly sql: string; readonly named: number }> {
  const response = await observedComplete(
    input.span,
    input.provider,
    {
      messages: [...input.messages, ...auditMessages(input.question, input.statement, input.previous)],
      temperature: input.temperature,
      ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
      // Its own purpose, so the price table can say what the check cost rather than folding it
      // into generation: on a one-call arm this turn doubles the characters billed.
      purpose: 'audit',
    },
    { purpose: 'audit' },
  );
  const named = countNamedConditions(response.text);
  const candidate = input.read(response.text);
  if (!inspectSql(candidate).ok) return { sql: input.statement, named };
  return { sql: candidate, named };
}

/**
 * One more turn after a statement ran and returned nothing.
 *
 * The replacement is adopted when it returns rows; a replacement that fails to run is
 * discarded, because the statement it would replace at least produced a result. A
 * replacement that also returns nothing is kept — both are wrong on a split whose gold
 * results are never empty, and the later one is the one written with the extra fact.
 */
async function retryEmpty(input: {
  readonly provider: LlmProvider;
  readonly mode: 'diagnosed' | 'blind';
  readonly execute: (sql: string) => Promise<{ readonly rows: number } | void>;
  readonly messages: readonly LlmMessage[];
  readonly previous: string;
  readonly sql: string;
  readonly temperature: number | null;
  /** How a reply is read: the last block under a decomposition, the first otherwise. */
  readonly read: (text: string) => string;
  /** The retry stage span, which parents the retry call and its probe execution. */
  readonly span: ObservationSpan;
}): Promise<{ readonly sql: string; readonly recovered: boolean }> {
  const response = await observedComplete(
    input.span,
    input.provider,
    {
      messages: [...input.messages, ...emptyRetryMessages(input.mode, input.sql, input.previous)],
      temperature: input.temperature,
      purpose: 'retry',
    },
    { purpose: 'retry' },
  );
  const candidate = input.read(response.text);
  const verdict = inspectSql(candidate);
  if (!verdict.ok) {
    const guardSpan = input.span.start('guard', { 'nl2charts.retry': 'empty' });
    guardSpan.end({
      status: 'error',
      failureClass: 'guard',
      terminal: false,
      attrs: { 'nl2charts.guard.reason': verdict.reason, 'nl2charts.guard.detail': verdict.detail },
    });
    return { sql: input.sql, recovered: false };
  }
  const probeSpan = input.span.start('execute', { 'nl2charts.retry': 'empty' });
  try {
    const rows = rowCountOf(await input.execute(candidate));
    probeSpan.end({
      status: 'ok',
      attrs:
        rows === undefined
          ? { 'nl2charts.rows.measured': false }
          : { 'nl2charts.rows.measured': true, 'nl2charts.rows': rows },
    });
    return { sql: candidate, recovered: rows !== undefined && rows > 0 };
  } catch (error) {
    probeSpan.end({ status: 'error', ...failureFieldsOf(error), terminal: false });
    return { sql: input.sql, recovered: false };
  }
}
