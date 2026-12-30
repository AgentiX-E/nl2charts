/**
 * L5 orchestration: one `ask()` entry point over generate → execute → classify → render.
 *
 * The five layers are transparent to a caller. What is not transparent is how the answer
 * was reached, so the `Answer` carries `evidence` naming the generator rule, the rule that
 * classified the result, the kind the generator *declared* and the kind the result was
 * *observed* to be. Those last two are kept apart because agreement between them is a fact
 * about this answer, not a property of the design: a declared SERIES that executes to one
 * boolean cell is answered as a boolean and the disagreement stays on the record.
 *
 * Three decisions are load-bearing:
 *
 * 1. **A refusal is an answer.** An unsupported question, an empty result, a port that is
 *    not a port — each returns `status: 'REJECTED'` with a code from the closed set. A tool
 *    that threw would make every caller wrap the same try/catch, and the difference between
 *    "no rows" and "did not understand" would be lost in prose.
 * 2. **The kind is observed, never declared.** Classification reads the envelope. `EMPTY` is
 *    decided before any column arithmetic, so a two-column result with no rows is a refusal
 *    rather than an empty chart.
 * 3. **Rendering is a port, not a dependency.** `ai` may not import `chart` (the presentation
 *    stack is not part of a pure-logic package), so an image is drawn only when the host
 *    injects a renderer. Without one the answer is still complete: the text card is what
 *    every kind gets, and the image is the optional second form.
 */
import { createCallbackRuntime, isImageKind, isNl2ChartsError, portShapeProblems } from '@agentix-e/nl2charts-spec';
import type {
  AnswerEvidence,
  Classification,
  Dimensions,
  ErrorCode,
  EventAttrs,
  ExecutionStage,
  GraphAnswer,
  GraphAnswerRefused,
  GraphDbPort,
  GraphPlan,
  GraphSchema,
  ObservabilityOptions,
  ObservationSpan,
  Observer,
  OntologyDbPort,
  OntologySchema,
  PipelineCallbacks,
  ResultEnvelope,
  ResultKind,
} from '@agentix-e/nl2charts-spec';
import { failureFieldsOf } from './observe.js';
import { generateCypherPlan, generateSparqlPlan } from './graph-generate.js';
import { repairVocabulary, vocabularyOfSchema, type VocabularyRenaming } from './sparql-vocabulary.js';
import { reverseDirectedArrows } from './graph-repair.js';
import type { GraphLlmGenerator } from './graph-llm.js';

/** The ceiling on rows an answer may return when the host names none. */
const DEFAULT_MAX_ROWS = 1000;

/**
 * Classify an executed result.
 *
 * Order is the contract: the wire form first, then triples, then entities, then emptiness,
 * then shape. `no-columns` precedes any width arithmetic so a malformed envelope is an
 * empty answer rather than a table of nothing, and a single boolean cell is a BOOLEAN even
 * though its shape is indistinguishable from a SCALAR — the value decides, not the width.
 */
export function classifyEnvelope(envelope: ResultEnvelope): Classification {
  if (envelope.form === 'boolean') return { kind: 'BOOLEAN', rule: 'boolean-form' };
  if (envelope.triples !== undefined && envelope.triples.length > 0) return { kind: 'GRAPH', rule: 'graph-triples' };
  if (envelope.rows.length === 0 && envelope.entities !== undefined && envelope.entities.length > 0) {
    return { kind: 'GRAPH', rule: 'graph-entities' };
  }
  if (envelope.rows.length === 0) return { kind: 'EMPTY', rule: 'empty-rows' };
  if (envelope.columns.length === 0) return { kind: 'EMPTY', rule: 'no-columns' };
  if (envelope.rows.length === 1 && envelope.columns.length === 1) {
    const booleanCell = envelope.rows.some((row) => typeof row[0] === 'boolean');
    return booleanCell ? { kind: 'BOOLEAN', rule: 'boolean-cell' } : { kind: 'SCALAR', rule: 'scalar-cell' };
  }
  if (envelope.columns.length === 2) return { kind: 'SERIES', rule: 'series-two-columns' };
  if (envelope.columns.length > 2) return { kind: 'TABLE', rule: 'table-multi-column' };
  return { kind: 'TABLE', rule: 'table-single-column' };
}

/** `3 rows`, `1 row` — a count is read by a person, so the noun agrees with it. */
function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/**
 * The number as a reader should see it: an integer stays an integer, a decimal keeps three
 * places, and a `bigint` becomes digits rather than throwing (the classic way a graph answer
 * dies is a count that arrived as `BigInt` and met `JSON.stringify`).
 */
function formatScalar(value: unknown): string {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  return 'unknown';
}

/**
 * The text card for every kind. This is the part of an answer that always exists: a SERIES
 * with no renderer still tells the reader how many points came back and over which columns.
 */
export function renderText(kind: ResultKind, envelope: ResultEnvelope): string {
  const cells = envelope.rows.map((row) => row[0]);
  switch (kind) {
    case 'BOOLEAN':
      return cells[0] ? 'The answer is yes.' : 'The answer is no.';
    case 'SCALAR':
      return `The answer is ${formatScalar(cells[0])}.`;
    case 'SERIES':
      return `Chart of ${plural(envelope.rows.length, 'point')} across ${envelope.columns.join(' and ')}.`;
    case 'TABLE':
      return `Table of ${plural(envelope.rows.length, 'row')} and ${plural(envelope.columns.length, 'column')}: ${envelope.columns.join(', ')}.`;
    case 'GRAPH': {
      // Three ways a graph arrives, and the count must be about the one it arrived as. Triples have
      // no rows, so counting rows would report "0 nodes and 5 edges"; a list of entities has no
      // triples, so counting subjects would report "0 nodes" about the exact shape the classifier
      // read as a graph. Only when both are absent are the rows themselves the nodes.
      const entities = envelope.entities ?? [];
      let nodes = envelope.rows.length;
      if (nodes === 0) {
        nodes = entities.length > 0 ? entities.length : new Set((envelope.triples ?? []).map((triple) => triple[0])).size;
      }
      return `Graph of ${plural(nodes, 'node')} and ${plural(envelope.triples?.length ?? 0, 'edge')}.`;
    }
    case 'EMPTY':
      return 'The query ran and returned no rows.';
  }
}

/** A host-supplied image step. Returning nothing is allowed: not every SERIES is drawable. */
export interface GraphRenderer {
  render(kind: ResultKind, envelope: ResultEnvelope): string | undefined;
}

export interface GraphAskOptions {
  /** The backends this deployment may reach. Only an allow-list: a port carries no privilege. */
  readonly ports: readonly (GraphDbPort | OntologyDbPort)[];
  /** Row ceiling for the returned answer. Defaults to 1000. */
  readonly maxRows?: number;
  readonly render?: GraphRenderer;
  /**
   * A model that can write the statement a rule could not place — or, by default, every statement.
   *
   * `llm-first` is the default because it was measured, three samples per arm on the twenty LDBC
   * questions in `eval/graph/`: **`rules-first` agreed 7.00 times, `llm-first` 16.67**, and the
   * seven were the model's, not the table's — every question the table placed on its own was wrong
   * (0.00/20, ten answered, ten refused). The rule table does not only fail to place the questions
   * it cannot read: it places some of them and answers a different question with a table the store
   * will happily bind, and a generator that answers rather than refuses cannot be corrected by the
   * model behind it.
   *
   * Per correct answer `rules-first` is also the more expensive of the two — ¥0.0028 against
   * ¥0.0024 — so "cheap" was never the argument for it, only the arithmetic of a call not made.
   * It remains a supported strategy for a deployment that cannot spend a call at all, which is a
   * deployment that would otherwise refuse every question; the docstring on `choosePlan` says what
   * that deployment should expect.
   *
   * Without a delegate the two strategies are the same, so a SQL-only or model-free deployment is
   * unaffected by this default.
   */
  readonly delegate?: GraphLlmGenerator;
  /** `llm-first` (default) or `rules-first`. Without a delegate the two are the same. */
  readonly strategy?: 'llm-first' | 'rules-first';
  /**
   * Whether a statement that ran and returned no rows is given one more turn.
   *
   * `diagnosed` shows the model its own statement and names the three causes that produce an empty
   * result on a schema it has just read; `blind` says only "write it again", so a pair of readings
   * that differ in this option separates what the diagnosis bought from a second roll of the dice.
   *
   * `'diagnosed'` is the default **because it was measured**, and `'off'` is the ablation.
   *
   * Three samples per arm on the cinema graph, `master@65ecde2e`: **19.00 [19, 19] with the turn
   * against 18.33 [18, 19] without**, and the difference is one question that nothing else in this
   * capability can reach — `hop-directors-two-countries`, 0/3 without the turn and 3/3 with it,
   * where the recovered statement is the gold query's grouping (`WITH d, COUNT(DISTINCT c)`)
   * rather than the per-film one the first turn wrote every time.
   *
   * The cost is exactly one call on the questions that would otherwise have been refused: a
   * refusal is worth nothing to a reader, so a corpus-wide +9.7% (8729 → 9574 tokens a sample here)
   * is really "one extra call per refusal" — a price that scales with the failure rate rather than
   * with the traffic.
   *
   * It cannot fire on a correct answer of the two shapes a store returns for a boolean: `ASK`, and a
   * one-cell row that carries `false`. `classifyEnvelope` orders `boolean-form` and `boolean-cell`
   * before `empty-rows` precisely because "no" is an answer and not a failure, and the turn is
   * entered only from the `EMPTY` branch. Two tests in `graph-retry.test.ts` measure that order from
   * the outside, and deleting the `boolean-cell` rule fails one of them.
   *
   * The one shape that is *not* covered, stated here because a claim of safety is worth only what it
   * excludes: a yes/no question answered by a statement that lists rows — `MATCH … RETURN f.title` —
   * returns nothing when the answer is no, and that is `EMPTY`. The turn then fires on a question
   * that had already been answered, and the risk is that the second statement returns rows and
   * reverses a correct "no". No such case is in the readings: of the 12 yes/no questions in the two
   * corpora (81 case-readings across arms and samples), none returned zero rows and none of the 3
   * turns the arms took was on one — the model answers these with `RETURN … = …` rather than with a
   * list. Nothing in the request tells the pipeline that a question is yes/no, so the turn cannot
   * guard it, and the residual is recorded rather than papered over with a sentence in the prompt.
   *
   * The blind control is what makes the *effect* attributable: on the same corpus it recovered 0 of 3
   * samples with the three-cause message and the diagnosis recovered 1 of 3, then 3 of 3 once the
   * cause was named — a second roll of the dice does not do that.
   *
   * It needs a statement a model wrote. Under `rules-first` a rule-placed question has no reply to
   * show back, so no turn is taken — not because the option is ignored, but because its content is
   * "here is the query you wrote", and there is no one to show it to. A deployment that wants the
   * turn on every question is a deployment running `llm-first`.
   */
  readonly emptyRetry?: 'off' | 'diagnosed' | 'blind';
  /**
   * Whether a statement the engine refused to run is given one more turn with the engine's own
   * sentence fed back to the model.
   *
   * `'diagnosed'` shows the model its previous reply and the parser or binder message clipped to
   * 300 characters; `'off'` is the default and is the ablation. Off by default because the shipped
   * arm has never measured this turn live, and a default that spends a second call on every engine
   * failure is a claim a reading has to earn first. The frozen 2,348-question CypherBench arm has
   * seven engine failures in total, so even a perfect recovery is +0.30pp against a +1.0pp bar;
   * the wiring exists for that measurement, not as a shipped behaviour.
   *
   * It needs a statement a model wrote: under `rules-first` a rule-placed question has no reply to
   * show back, so no turn is taken. A second turn that fails as well is still marked `fired` with
   * `recovered: false`, and a later refusal is kept over the first only when it is the engine's or
   * the store's verdict on a statement — a contract violation or an unreadable reply keeps the
   * first engine sentence.
   */
  readonly failureRetry?: 'off' | 'diagnosed';
  /**
   * Whether a Cypher statement that ran and returned no rows is first retried with every directed
   * relationship pattern reversed, before any second model turn.
   *
   * The adoption rule is the replay's: the reversed statement replaces the first only when it
   * returns a usable envelope that is not EMPTY. It runs only from the EMPTY branch, so a boolean
   * answer — `ASK` or a one-cell `false` — is never touched, and it never spends a model call.
   *
   * **Off by default in the library**, because the defaults are not the measured arm. The replay
   * over the frozen 2,348-question artifacts (round 363) measured 12 fixed of 33 covered empties
   * (+0.51pp, exact McNemar p = 0.000488), and the live arm `llm-link-exemplar-mask-resolve-retry-arrow`
   * earned the default in round 364 (1,978/2,348 = 84.24% against 80.88%, 151 won and 72 lost,
   * exact McNemar p = 1.31e-7). `GRAPH_RECIPE.arrowProbe` is therefore `true`; a caller running the
   * shipped combination passes `shippedGraphOptions().arrowProbe` here.
   */
  readonly arrowProbe?: boolean;
  /**
   * Real-time stage events, failure callbacks and the shared metrics contract.
   *
   * Every graph stage (`validate`, `plan`, `execute`, `rewrite`, `classify`, `retry`, `render`)
   * is reported here, with each retry turn nested beneath its `retry` span. A model generator
   * reports its own `llm` events when it was built with the same callbacks
   * (`GraphLlmOptions.observability`; `GraphToolOptions.observability` wires both).
   */
  readonly observability?: ObservabilityOptions;
  /** Pipeline node callbacks for the graph asker's nodes and trace lifecycle. */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions attached to every event and node of this asker. */
  readonly dimensions?: Dimensions;
}

export interface GraphAskRequest {
  /** Which port to use. Required only when more than one is registered. */
  readonly backend?: string;
  /** Bounded dialogue card for a follow-up; empty or absent leaves the prompt unchanged. */
  readonly dialogue?: string;
  /** Per-request host dimensions. */
  readonly dimensions?: Dimensions;
  /** Inbound W3C `traceparent` for this question's trace. */
  readonly traceparent?: string;
}

export interface GraphAsk {
  ask(question: string, request?: GraphAskRequest): Promise<GraphAnswer>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A refusal, built in one place so every rejected answer is shaped the same way. */
function refuse(
  question: string,
  backend: string,
  errorCode: ErrorCode,
  text: string,
  reached: { query?: string; kind?: ResultKind; evidence?: Partial<AnswerEvidence> } = {},
): GraphAnswerRefused {
  return {
    status: 'REJECTED',
    question,
    backend,
    errorCode,
    text,
    ...(reached.query === undefined ? {} : { query: reached.query }),
    ...(reached.kind === undefined ? {} : { kind: reached.kind }),
    evidence: { question, backend, ...reached.evidence },
  };
}

/** Which port to run against, or a refusal naming the ones that exist. */
function selectPort(
  ports: readonly (GraphDbPort | OntologyDbPort)[],
  backend: string | undefined,
  question: string,
): GraphDbPort | OntologyDbPort | GraphAnswerRefused {
  const available = ports.map((candidate) => candidate.name).join(', ');
  if (backend === undefined) {
    // One port needs no name; two ports with no name would be a coin flip, and a coin flip is
    // how two deployments end up disagreeing about the same question.
    if (ports.length === 1) return ports[0] as GraphDbPort | OntologyDbPort;
    return refuse(question, '', 'NL2C_E_INVALID_INPUT', `name a backend: this deployment has ${available || 'none'}`);
  }
  const match = ports.find((candidate) => candidate.name === backend);
  if (match === undefined) {
    return refuse(question, backend, 'NL2C_E_INVALID_INPUT', `no backend named ${backend}; available: ${available}`);
  }
  return match;
}

function isRefused(value: unknown): value is GraphAnswerRefused {
  return typeof value === 'object' && value !== null && 'status' in value && value.status === 'REJECTED';
}

/** Whether a port returned something an envelope can be read from at all. */
function envelopeProblems(value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null) return ['envelope is not an object'];
  const record = value as Partial<ResultEnvelope>;
  const problems: string[] = [];
  if (!Array.isArray(record.columns)) problems.push('columns');
  if (!Array.isArray(record.rows)) problems.push('rows');
  return problems;
}

/** The plan for a port, chosen by the executor the port exposes. */
function rulePlan(port: GraphDbPort | OntologyDbPort, question: string): GraphPlan {
  return typeof (port as GraphDbPort).cypher === 'function'
    ? generateCypherPlan(question, port.schema as GraphSchema)
    : generateSparqlPlan(question, (port as OntologyDbPort).schema as OntologySchema);
}

/** The dialect a port speaks, read from the executor it exposes rather than from a flag. */
function dialectOf(port: GraphDbPort | OntologyDbPort): 'cypher' | 'sparql' {
  return typeof (port as GraphDbPort).cypher === 'function' ? 'cypher' : 'sparql';
}

/** A plan plus the provenance the answer must carry: which generator wrote it, and at what price. */
interface ChosenPlan {
  readonly plan: GraphPlan;
  readonly generation: NonNullable<AnswerEvidence['generation']>;
  /**
   * What the model wrote, when a model wrote it.
   *
   * The empty-result turn is a conversation, and this is its assistant half. Absent for a rule plan,
   * which is what makes "no model saw this question" a fact the retry can check rather than assume.
   */
  readonly reply?: string;
  /**
   * The rewrites that edited the statement, by mechanism, in the order they ran.
   *
   * Carried into `evidence` so the artifact a run writes can attribute a question to a mechanism
   * without re-deriving it: the stored statement is already post-rewrite, and `IN x.p` or `_u` in it
   * is the rewrite's spelling rather than the model's. Absent when the statement is the model's own,
   * the way every other rewrite signal in this package is.
   */
  readonly rewrites?: readonly string[];
}

/**
 * Which generator writes the statement.
 *
 * `llm-first` is the default and `rules-first` is the alternative, not the other way round: the
 * default was moved by a reading (7.00/20 against 16.67/20, and dearer per correct answer), and a
 * comment that still called the cheap arm the default would be a claim about this code that the
 * code no longer makes.
 *
 * Under `rules-first` the delegate is reached only on the error the generator uses for "this
 * question names nothing in my schema" — any other failure is the caller's schema being malformed,
 * and asking a model to paper over it would hide the mistake in a plausible query. That is also the
 * limit of what the strategy can promise: the ten questions the rule table *does* place are placed
 * wrongly, and the model never sees them. A deployment that chooses it is choosing an offline
 * generator with a known ceiling, not a cheaper path to the same answers.
 *
 * Both strategies fall back to the rules when no delegate is injected, because a deployment that
 * named the strategy but supplied no model is a configuration mistake that should not turn every
 * question into a refusal.
 */
async function choosePlan(
  port: GraphDbPort | OntologyDbPort,
  question: string,
  delegate: GraphLlmGenerator | undefined,
  strategy: 'rules-first' | 'llm-first',
  dialogue?: string,
): Promise<ChosenPlan> {
  const delegated = async (): Promise<ChosenPlan> => {
    // `delegate` is proven non-undefined by every call site below, which is the branch that would
    // otherwise be unreachable.
    const result = await (delegate as GraphLlmGenerator).plan(
      dialectOf(port),
      question,
      port.schema,
      undefined,
      dialogue,
    );
    return {
      plan: result.plan,
      ...(result.rewrites === undefined ? {} : { rewrites: result.rewrites }),
      generation: {
        source: 'llm',
        ...(result.usage === undefined
          ? {}
          : {
              promptTokens: result.usage.promptTokens,
              completionTokens: result.usage.completionTokens,
              ...(result.usage.cachedPromptTokens === undefined ? {} : { cachedPromptTokens: result.usage.cachedPromptTokens }),
            }),
      },
      reply: result.reply,
    };
  };
  if (delegate !== undefined && strategy === 'llm-first') return delegated();
  try {
    return { plan: rulePlan(port, question), generation: { source: 'rule' } };
  } catch (error) {
    if (delegate === undefined || !(isNl2ChartsError(error) && error.code === 'NL2C_E_NOT_SUPPORTED')) throw error;
    return delegated();
  }
}

type StageOwner = Observer | ObservationSpan;

function startOn(owner: StageOwner, stage: ExecutionStage, attrs?: EventAttrs, attempt?: number): ObservationSpan {
  return owner.start(stage, attrs, attempt === undefined ? undefined : { attempt });
}

/**
 * Build the single entry point.
 *
 * `ask()` never throws: a generator that cannot place the question, an engine that fails, a
 * port that is not a port and an envelope that is not an envelope all come back as refusals
 * with codes from the closed set, which is what lets an MCP tool return a result instead of
 * an error response.
 */
export function createGraphAsk(options: GraphAskOptions): GraphAsk {
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  return {
    async ask(question, request = {}) {
      const runtime = createCallbackRuntime({
        ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
        ...(options.observability === undefined ? {} : { observability: options.observability }),
        ...(options.dimensions === undefined && request.dimensions === undefined
          ? {}
          : { dimensions: { ...(options.dimensions ?? {}), ...(request.dimensions ?? {}) } }),
        ...(request.traceparent === undefined ? {} : { traceContext: { traceparent: request.traceparent } }),
        surface: 'graph_ask',
      });
      const observer = runtime.observer;
      const trace = runtime.startTrace('graph_ask', { question });
      const requestNode = runtime.startNode('request', { surface: 'graph_ask', question });
      const runAsk = async (question: string, request: GraphAskRequest): Promise<GraphAnswer> => {
      const validateSpan = observer.start('validate');
      const chosen = selectPort(options.ports, request.backend, question);
      if (isRefused(chosen)) {
        validateSpan.end({ status: 'error', errorCode: chosen.errorCode, terminal: true });
        return chosen;
      }
      const backend = chosen.name;

      // The boundary allow-list, first gate: a port that is not exactly
      // `{ name, schema, one executor }` is refused before any statement exists.
      const portProblems = portShapeProblems(chosen);
      if (portProblems.length > 0) {
        validateSpan.end({
          status: 'error',
          errorCode: 'NL2C_E_CONTRACT_VIOLATION',
          terminal: true,
          attrs: { 'nl2charts.problem.count': portProblems.length },
        });
        return refuse(
          question,
          backend,
          'NL2C_E_CONTRACT_VIOLATION',
          `the ${backend} port is not a graph port: ${portProblems.join(', ')}`,
        );
      }
      validateSpan.end({ status: 'ok', attrs: { 'nl2charts.backend': backend } });

      const strategy = options.strategy ?? 'llm-first';
      const planSpan = observer.start('plan', { 'nl2charts.strategy': strategy });
      const planNode = runtime.startNode('plan', { attempt: 1 });
      let chosenPlan: ChosenPlan;
      try {
        chosenPlan = await choosePlan(chosen, question, options.delegate, strategy, request.dialogue);
      } catch (error) {
        // A question the vocabulary cannot place is this capability's normal negative outcome,
        // so it is reported as such rather than as a failure of the deployment. Anything else
        // thrown while reading the schema is the caller's mistake — the schema is their data.
        const unsupported = isNl2ChartsError(error) && error.code === 'NL2C_E_NOT_SUPPORTED';
        const code: ErrorCode = unsupported ? 'NL2C_E_UNSUPPORTED_QUESTION' : isNl2ChartsError(error) ? error.code : 'NL2C_E_INVALID_INPUT';
        planSpan.end({ status: 'error', errorCode: code, terminal: true });
        planNode.end({ payload: { ok: false }, status: 'error', errorCode: code });
        return refuse(question, backend, code, messageOf(error));
      }
      planSpan.end({
        status: 'ok',
        attrs: {
          'nl2charts.generation.source': chosenPlan.generation.source,
          'nl2charts.rewrites': chosenPlan.rewrites?.length ?? 0,
        },
      });
      planNode.end({ payload: { ok: true } });
      /**
       * Run one chosen plan and turn what came back into an answer.
       *
       * A closure rather than a loop because the empty-result turn is the same work one layer
       * deeper: the second statement is executed, classified, capped and rendered by exactly this
       * code, and a copy of it for the retry would be a second place for "an empty result is a
       * refusal" to be true or false.
       */
      const runTurn = async (chosenPlan: ChosenPlan, retried: boolean, parent?: ObservationSpan): Promise<GraphAnswer> => {
        const owner: StageOwner = parent ?? observer;
        const plan = chosenPlan.plan;
        // A failure on the second turn is still a turn that was spent: the refusal says `fired`
        // without `recovered`, which is what lets a reading price the mechanism on the cases it
        // did not save.
        // Everything an answer says about *how* its statement came to be, in one object, so a new
        // fact about provenance is added once rather than at each of the six `evidence:` sites
        // below. A rewrite that fired is a fact about the statement, not about the question, and it
        // is the only record of it: the statement on the answer has already been edited.
        const provenance = {
          ...(retried ? { retry: { fired: true as const, recovered: false as const } } : {}),
          ...(chosenPlan.rewrites === undefined ? {} : { rewrites: chosenPlan.rewrites }),
        };
        // The statement the answer was produced from: the plan's own, until a repair replaces it.
        // Every reader below takes this rather than `plan.query`, so the one place that can change
        // the text is the one place that reports having changed it.
        let statement = plan.query;
        let vocabularyRepair: readonly VocabularyRenaming[] | undefined;
        let arrowProbe = false;
        const execute = (query: string): Promise<ResultEnvelope> =>
          typeof (chosen as GraphDbPort).cypher === 'function'
            ? (chosen as GraphDbPort).cypher(query)
            : (chosen as OntologyDbPort).sparql(query);
        const willRetryFailure =
          !retried && options.failureRetry === 'diagnosed' && options.delegate !== undefined && chosenPlan.reply !== undefined;
        const executeQuery = async (
          query: string,
          mechanism: string,
          terminalOnError: boolean,
          spanOwner: StageOwner = owner,
        ): Promise<ResultEnvelope> => {
          const executeSpan = startOn(spanOwner, 'execute', {
            'nl2charts.mechanism': mechanism,
            ...(retried ? { 'nl2charts.retry': true } : {}),
          });
          const executeNode = runtime.startNode(
            'execute',
            { attempt: retried ? 2 : 1, ...(plan.dialect === undefined ? {} : { dialect: plan.dialect }) },
            { attempt: retried ? 2 : 1 },
          );
          try {
            const answer = await execute(query);
            executeSpan.end({ status: 'ok' });
            executeNode.end({ payload: { ok: true } });
            return answer;
          } catch (error) {
            executeNode.end({
              payload: { ok: false },
              status: 'error',
              ...(isNl2ChartsError(error) ? { errorCode: error.code } : { errorCode: 'NL2C_E_ENGINE_FAILED' as const }),
            });
            executeSpan.end({
              status: 'error',
              errorCode: isNl2ChartsError(error) ? error.code : 'NL2C_E_ENGINE_FAILED',
              failureClass: 'unknown',
              terminal: terminalOnError,
              attrs: { 'nl2charts.mechanism': mechanism },
            });
            throw error;
          }
        };
        let envelope: ResultEnvelope;
        try {
          envelope = await executeQuery(statement, 'initial', !retried && !willRetryFailure);
          // An empty result on a Cypher store, answered before any model turn: reverse every
          // directed arrow and adopt the reversed statement only when it answers. Deterministic,
          // free, and restricted to EMPTY so a boolean answer is never turned into rows.
          if (
            options.arrowProbe === true
            && typeof (chosen as GraphDbPort).cypher === 'function'
            && envelopeProblems(envelope).length === 0
            && classifyEnvelope(envelope).kind === 'EMPTY'
          ) {
            const reversed = reverseDirectedArrows(statement);
            if (reversed !== undefined) {
              const rewriteSpan = owner.start('rewrite', { 'nl2charts.rewrite': 'arrow-probe' });
              try {
                const probed = await executeQuery(reversed, 'arrow-probe', false, rewriteSpan);
                if (envelopeProblems(probed).length === 0 && classifyEnvelope(probed).kind !== 'EMPTY') {
                  statement = reversed;
                  arrowProbe = true;
                  envelope = probed;
                  rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.adopted': true } });
                } else {
                  rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.adopted': false } });
                }
              } catch {
                // A reversed statement the engine refuses says nothing about the question; the
                // first statement and the turn after it stand exactly as they were.
                rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.adopted': false } });
              }
            }
          }
          // An empty result, read before the turn that would be spent on it. A statement that names
          // a class the graph does not hold — the published ontology's `…/concert#concert` for a
          // graph whose class is `…/concert` — matches nothing, and the store does not call that an
          // error: it returns the empty table a genuinely answerless question returns. The schema
          // the prompt was built from already lists the real spelling, so it is looked up here
          // rather than asked for again: of the 63 empty answers on the shipped board, 11 came back
          // correct when only the names were changed, for no tokens at all.
          // The shape is checked before the kind, because a port that broke the contract must be
          // reported as that: reading `kind` off a malformed envelope throws, and a throw would
          // reach the catch below and turn a contract violation into an engine failure.
          if (
            envelopeProblems(envelope).length === 0
            && classifyEnvelope(envelope).kind === 'EMPTY'
            && typeof (chosen as GraphDbPort).cypher !== 'function'
          ) {
            const repair = repairVocabulary(statement, vocabularyOfSchema((chosen as OntologyDbPort).schema));
            if (repair !== undefined) {
              const rewriteSpan = owner.start('rewrite', { 'nl2charts.rewrite': 'vocabulary-repair' });
              try {
                const mended = await executeQuery(repair.query, 'vocabulary-repair', false, rewriteSpan);
                // Adopted only when it answers the question *and* the answer is usable: a repair
                // that returns nothing leaves the first statement, and the turn after it, exactly
                // as they were. The shape is checked here rather than only downstream because a
                // malformed envelope from our own second statement is a fault of this probe, not an
                // answer to the caller's question — surfacing it would refuse a question with a
                // contract violation about a statement the caller never wrote.
                if (envelopeProblems(mended).length === 0 && classifyEnvelope(mended).kind !== 'EMPTY') {
                  statement = repair.query;
                  vocabularyRepair = repair.renamed;
                  envelope = mended;
                  rewriteSpan.end({
                    status: 'ok',
                    attrs: { 'nl2charts.rewrite.adopted': true, 'nl2charts.rewrite.renamed': repair.renamed.length },
                  });
                } else {
                  rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.adopted': false } });
                }
              } catch {
                // A repaired statement the engine refuses is a suggestion that was wrong. The empty
                // answer stands, and the turn after it is still available.
                rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrite.adopted': false } });
              }
            }
          }
        } catch (error) {
          // The reader must be able to tell "the engine timed out" from "the question is out of
          // scope": the engine's own code is carried through when it has one.
          const first = refuse(
            question,
            backend,
            isNl2ChartsError(error) ? error.code : 'NL2C_E_ENGINE_FAILED',
            messageOf(error),
            { query: statement, evidence: { generation: chosenPlan.generation, ...provenance } },
          );
          if (
            retried
            || options.failureRetry !== 'diagnosed'
            || options.delegate === undefined
            || chosenPlan.reply === undefined
          ) {
            return first;
          }
          return retryAfterFailure({
            chosenPlan,
            previous: chosenPlan.reply,
            first,
            failure: messageOf(error),
            delegate: options.delegate,
            port: chosen,
            runTurn,
            owner,
          });
        }

        const malformed = envelopeProblems(envelope);
        const classifySpan = owner.start('classify');
        if (malformed.length > 0) {
          classifySpan.end({
            status: 'error',
            errorCode: 'NL2C_E_CONTRACT_VIOLATION',
            terminal: !retried,
            attrs: { 'nl2charts.problem.count': malformed.length },
          });
          return refuse(
            question,
            backend,
            'NL2C_E_CONTRACT_VIOLATION',
            `the ${backend} port returned no usable envelope: ${malformed.join(', ')}`,
            { query: statement, evidence: { generation: chosenPlan.generation, ...provenance } },
          );
        }

        // Classify what came back, before the row cap: a cap that fired first would turn a
        // truncated table into a series and a truncated series into a chart of the cap.
        const observed = classifyEnvelope(envelope);
        const capped = envelope.rows.length > maxRows ? { ...envelope, rows: envelope.rows.slice(0, maxRows) } : envelope;
        let willRetryEmpty = false;
        if (observed.kind === 'EMPTY') {
          willRetryEmpty =
            !retried
            && (options.emptyRetry ?? 'diagnosed') !== 'off'
            && options.delegate !== undefined
            && chosenPlan.reply !== undefined;
          classifySpan.end({
            status: 'error',
            errorCode: 'NL2C_E_EMPTY_RESULT',
            terminal: !retried && !willRetryEmpty,
            attrs: { 'nl2charts.kind': 'EMPTY', 'nl2charts.classify.rule': observed.rule },
          });
        } else {
          classifySpan.end({
            status: 'ok',
            attrs: {
              'nl2charts.kind': observed.kind,
              'nl2charts.classify.rule': observed.rule,
              'nl2charts.rows': envelope.rows.length,
            },
          });
        }

        // The image is drawn only for an image kind and only when the host can draw it. The
        // renderer sees the capped envelope, so what it draws is what the reader is told about.
        const renderSpan = owner.start('render', { 'nl2charts.kind': observed.kind });
        let text: string;
        let image: string | undefined;
        try {
          text = renderText(observed.kind, capped);
          image = isImageKind(observed.kind) ? options.render?.render(observed.kind, capped) : undefined;
        } catch (error) {
          renderSpan.end({ status: 'error', ...failureFieldsOf(error), terminal: !retried });
          throw error;
        }
        renderSpan.end({ status: 'ok', ...(image === undefined ? {} : { attrs: { 'nl2charts.image': true } }) });

        const evidence: AnswerEvidence = {
          question,
          backend,
          query: statement,
          intent: plan.intent,
          // The rule id *is* the intent in this generator; naming both keeps a reading of the
          // evidence self-describing when a future generator separates them.
          generatorRule: plan.intent,
          classifyRule: observed.rule,
          declaredKind: plan.expectedKind,
          kindFromObservation: observed.kind,
          rowCount: capped.rows.length,
          truncated: capped.rows.length < envelope.rows.length,
          generation: chosenPlan.generation,
          // The provenance object above is what a refusal carries; an answer that ran builds its own
          // evidence, and a rewrite that fired on a statement that passed is exactly the record a
          // paired reading needs — so the one field is repeated here rather than the whole object,
          // whose `retry` half the `retried` ternary below already decides.
          ...(arrowProbe
            ? { rewrites: [...(chosenPlan.rewrites ?? []), 'arrow-probe'] }
            : chosenPlan.rewrites === undefined ? {} : { rewrites: chosenPlan.rewrites }),
          ...(vocabularyRepair === undefined ? {} : { vocabularyRepair }),
          ...(envelope.sidecar === undefined ? {} : { sidecar: envelope.sidecar }),
        };

        if (observed.kind === 'EMPTY') {
          const first = refuse(question, backend, 'NL2C_E_EMPTY_RESULT', text, {
            query: statement,
            kind: 'EMPTY',
            evidence,
          });
          // One turn, not two: a question that has already been re-asked has no third attempt behind
          // it, and the refusal records that the turn was spent.
          if (retried) return { ...first, evidence: { ...first.evidence, retry: { fired: true, recovered: false } } };
          const second = await retryAfterEmpty({
            chosenPlan,
            first,
            retry: options.emptyRetry ?? 'diagnosed',
            delegate: options.delegate,
            port: chosen,
            runTurn,
            owner,
          });
          return second ?? first;
        }

        return {
          status: 'OK',
          question,
          backend,
          query: statement,
          kind: observed.kind,
          text,
          evidence: retried ? { ...evidence, retry: { fired: true, recovered: true } } : evidence,
          ...(image === undefined ? {} : { image }),
        };
      };

      return runTurn(chosenPlan, false);
      };
      try {
        const answer = await runAsk(question, request);
        const ok = answer.status === 'OK';
        runtime.finishTrace(trace, { status: ok ? 'ok' : 'refused' });
        requestNode.end({
          payload: { status: ok ? 'ok' : 'refused', traceId: runtime.traceId },
          ...(ok ? {} : { status: 'error' as const }),
        });
        return answer;
      } catch (error) {
        const code = isNl2ChartsError(error) ? error.code : undefined;
        const status = code === 'NL2C_E_GUARD_REJECTED' ? 'refused' : code === 'NL2C_E_TIMEOUT' ? 'aborted' : 'error';
        runtime.finishTrace(trace, { status, ...(code === undefined ? {} : { errorCode: code }) });
        requestNode.end({
          payload: { status, traceId: runtime.traceId },
          status: 'error',
          ...(code === undefined ? {} : { errorCode: code }),
        });
        throw error;
      }
    },
  };
}

/**
 * Finish a retry span from the answer the retry produced: success ends it `ok`, a refusal ends it
 * `error` with the refusal's code and `terminal: true`. The refused attempt itself was recorded
 * with `terminal: false`, so the failed stage that ended the operation is unambiguous.
 */
function finishRetry(span: ObservationSpan, answer: GraphAnswer, kind: 'empty' | 'failure'): void {
  if (answer.status === 'OK') {
    span.end({
      status: 'ok',
      attrs: { 'nl2charts.retry.kind': kind, 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': true },
    });
    return;
  }
  span.end({
    status: 'error',
    errorCode: answer.errorCode,
    terminal: true,
    attrs: { 'nl2charts.retry.kind': kind, 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': false },
  });
}

/**
 * The turn after a statement ran and returned nothing, or `undefined` when there is none to take.
 *
 * Everything that could make this turn an invention is a condition stated here rather than left to
 * chance: there must be an option asking for it, a model that wrote the first statement (a rule plan
 * has no reply to show back), and more turns to spend. The replacement is adopted under the same
 * rule the SQL pipeline states — a statement that runs is worth more than one that does not — and a
 * second turn that also returns nothing is kept, because both are wrong and the later one was
 * written with the extra fact.
 */
async function retryAfterEmpty(input: {
  readonly chosenPlan: ChosenPlan;
  readonly first: GraphAnswer;
  readonly retry: 'off' | 'diagnosed' | 'blind';
  readonly delegate: GraphLlmGenerator | undefined;
  readonly port: GraphDbPort | OntologyDbPort;
  readonly runTurn: (plan: ChosenPlan, retried: boolean, parent?: ObservationSpan) => Promise<GraphAnswer>;
  readonly owner: StageOwner;
}): Promise<GraphAnswer | undefined> {
  const { retry, delegate, chosenPlan, first } = input;
  // One turn, not two: a second retry on a question that has already been re-asked is a third
  // attempt with no reading behind it.
  if (retry === 'off' || delegate === undefined) return undefined;
  const previous = chosenPlan.reply;
  if (previous === undefined) return undefined;
  const statement = chosenPlan.plan.query;
  const retrySpan = startOn(input.owner, 'retry', { 'nl2charts.retry.kind': 'empty', 'nl2charts.retry.mode': retry });
  const planSpan = startOn(retrySpan, 'plan', { 'nl2charts.retry.kind': 'empty', 'nl2charts.retry.mode': retry }, 2);
  let next;
  try {
    next = await delegate.plan(dialectOf(input.port), statement, input.port.schema, {
      previous,
      statement,
      mode: retry,
    });
  } catch (error) {
    // A second turn the endpoint could not serve leaves the first refusal standing. Swallowing this
    // is not hiding a defect: the answer already says the question was not answered, and the
    // endpoint's failure is not a fact about the question. It is still recorded as a turn that was
    // attempted, because an arm that pays a call for nothing has to be able to see it.
    planSpan.end({
      status: 'error',
      errorCode: isNl2ChartsError(error) ? error.code : 'NL2C_E_LLM_UNAVAILABLE',
      terminal: false,
    });
    const refused: GraphAnswer = { ...first, evidence: { ...first.evidence, retry: { fired: true, recovered: false } } };
    finishRetry(retrySpan, refused, 'empty');
    return refused;
  }
  planSpan.end({ status: 'ok', attrs: { 'nl2charts.generation.source': 'llm' } });
  const second: ChosenPlan = {
    plan: next.plan,
    // The second turn wrote a new statement, so the rewrites that shaped it are that turn's, not the
    // first one's. Reporting the first turn's list here would name a `WITH` that is not in the text.
    ...(next.rewrites === undefined ? {} : { rewrites: next.rewrites }),
    // Two calls were made for one answer, so the price is the sum. Reporting only the retry's
    // tokens would make an arm that bought a second call look cheaper than one that did not.
    generation: sumGeneration(chosenPlan.generation, next.usage),
    reply: next.reply,
  };
  let answer: GraphAnswer;
  try {
    answer = await input.runTurn(second, true, retrySpan);
  } catch (error) {
    retrySpan.end({ status: 'error', ...failureFieldsOf(error), terminal: true });
    throw error;
  }
  finishRetry(retrySpan, answer, 'empty');
  if (answer.status === 'OK') return answer;
  // Two refusals, and which one to keep is not a matter of taste. Both statements are wrong on a
  // corpus whose gold results are never empty, and the later one was written with the extra fact,
  // so it is the one a reader can act on — but only when it is the *same* refusal. A statement that
  // could not run, or a reply that could not be read, is worse than the one that ran, and the first
  // refusal stands.
  const later = answer.errorCode === 'NL2C_E_EMPTY_RESULT' ? answer : first;
  return { ...later, evidence: { ...later.evidence, retry: { fired: true, recovered: false } } };
}

/** Sum the usage of two turns on the same rule the single-turn path reports it. */
function sumGeneration(
  first: NonNullable<AnswerEvidence['generation']>,
  usage: { promptTokens?: number; completionTokens?: number; cachedPromptTokens?: number } | undefined,
): NonNullable<AnswerEvidence['generation']> {
  return {
    source: 'llm',
    ...(first.promptTokens === undefined && usage?.promptTokens === undefined
      ? {}
      : {
          promptTokens: (first.promptTokens ?? 0) + (usage?.promptTokens ?? 0),
          completionTokens: (first.completionTokens ?? 0) + (usage?.completionTokens ?? 0),
          // Summed on the same rule as the totals: a turn that reported a hit count contributes it,
          // and a turn that did not contributes nothing rather than a zero that would read as one.
          ...(first.cachedPromptTokens === undefined && usage?.cachedPromptTokens === undefined
            ? {}
            : {
                cachedPromptTokens:
                  (first.cachedPromptTokens ?? 0) + (usage?.cachedPromptTokens ?? 0),
              }),
        }),
  };
}

/**
 * The turn after the engine refused to run a statement, or `undefined` when there is none to take.
 *
 * The model is shown its own reply and the engine's sentence, which is the one fact the first turn
 * did not have. Adoption follows the empty-result turn: a statement that runs and answers is worth
 * more than a refusal. Both statements refused keeps the later one when the later refusal is the
 * engine's or the store's verdict — it was written with the error in hand — and keeps the first
 * when the later turn failed as a contract violation or an unreadable reply, which says the retry
 * was worse rather than the question unanswerable.
 */
async function retryAfterFailure(input: {
  readonly chosenPlan: ChosenPlan;
  readonly previous: string;
  readonly first: GraphAnswer;
  readonly failure: string;
  readonly delegate: GraphLlmGenerator;
  readonly port: GraphDbPort | OntologyDbPort;
  readonly runTurn: (plan: ChosenPlan, retried: boolean, parent?: ObservationSpan) => Promise<GraphAnswer>;
  readonly owner: StageOwner;
}): Promise<GraphAnswer> {
  const { chosenPlan, previous, first, delegate, port } = input;
  const statement = chosenPlan.plan.query;
  const retrySpan = startOn(input.owner, 'retry', { 'nl2charts.retry.kind': 'failure', 'nl2charts.retry.mode': 'diagnosed' });
  const planSpan = startOn(retrySpan, 'plan', { 'nl2charts.retry.kind': 'failure', 'nl2charts.retry.mode': 'diagnosed' }, 2);
  let next;
  try {
    next = await delegate.plan(dialectOf(port), statement, port.schema, {
      previous,
      statement,
      mode: 'diagnosed',
      failure: input.failure,
    });
  } catch (error) {
    // The endpoint failed while serving the second turn; the first refusal stands and the turn is
    // still recorded as spent, exactly as the empty-result retry does.
    planSpan.end({
      status: 'error',
      errorCode: isNl2ChartsError(error) ? error.code : 'NL2C_E_LLM_UNAVAILABLE',
      terminal: false,
    });
    const refused: GraphAnswer = { ...first, evidence: { ...first.evidence, retry: { fired: true, recovered: false } } };
    finishRetry(retrySpan, refused, 'failure');
    return refused;
  }
  planSpan.end({ status: 'ok', attrs: { 'nl2charts.generation.source': 'llm' } });
  const second: ChosenPlan = {
    plan: next.plan,
    ...(next.rewrites === undefined ? {} : { rewrites: next.rewrites }),
    generation: sumGeneration(chosenPlan.generation, next.usage),
    reply: next.reply,
  };
  let answer: GraphAnswer;
  try {
    answer = await input.runTurn(second, true, retrySpan);
  } catch (error) {
    retrySpan.end({ status: 'error', ...failureFieldsOf(error), terminal: true });
    throw error;
  }
  finishRetry(retrySpan, answer, 'failure');
  if (answer.status === 'OK') return answer;
  const later =
    answer.errorCode === 'NL2C_E_EMPTY_RESULT' || answer.errorCode === 'NL2C_E_ENGINE_FAILED'
      ? answer
      : first;
  return { ...later, evidence: { ...later.evidence, retry: { fired: true, recovered: false } } };
}
