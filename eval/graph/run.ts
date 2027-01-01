/**
 * The graph reading: twenty human questions per language, four generators, one graph each.
 *
 * ## What is measured
 *
 * Execution agreement — the generated query and the human query are both run on the same fixture
 * and their results are compared. Not string similarity to the human query: two different queries
 * that return the same rows are the same answer, and a query that is textually close but returns a
 * different set is a wrong answer that a similarity metric would reward.
 *
 * For a yes/no question the comparison is the truth of the result rather than its rows, because
 * the human annotation answers those with rows and a word: "Is there a person in Paris interested
 * in Cate_Blanchett?" is annotated with the empty result and the word "No". Comparing rows would
 * mark every correct `count(x) > 0` answer wrong.
 *
 * ## The arms
 *
 * - `rules` — the deterministic generator alone. Free, and the floor the model has to beat.
 * - `rules-llm` — the same, with a model reached only when the rule table refuses the question.
 *   The arm whose cost is bounded by how often a rule refuses.
 * - `llm` — the model asked first on every question, with the whole schema in the prompt. The arm
 *   that tests "a model is better everywhere", which is worth measuring rather than assuming.
 * - `llm-pattern` — `llm` with the Cypher relationships written as the pattern an answer must
 *   contain instead of as `CREATE REL TABLE ... FROM a TO b`. Same facts, same model, same corpus:
 *   the only difference is how many steps a reader needs to get from the statement to the query.
 * - `llm-pruned` — the same, with the schema narrowed to the vocabulary the question reaches. The
 *   ablation that prices the full schema: same corpus, same model, fewer tokens and fewer
 *   distractors. `llm` minus `llm-pruned` is what the unpruned prompt buys, and it is not
 *   assumed to be positive.
 * - `llm-stated`, `llm-columns`, `llm-both` — the last three prompt sentences a model could be
 *   told, as a 2×2: where a relationship stores its link, and that a column the question did not
 *   name is an extra column. Measured in round 294 at 15.67, 13.67 and 15.67 against 16.67, so
 *   none of them is the default; they stay because the claims they test stay interesting.
 * - `llm-repair` — the same prompt as `llm`, with a plan whose arrow contradicts the ends the
 *   schema declares rewritten before it is executed. The arm that moves the lever from the prompt
 *   to the plan, which is where round 294's evidence said the three remaining errors live.
 * - `llm-trim` — `llm-repair` plus a projection rewritten to drop identifier columns the question
 *   did not ask for. The last question no arm passed was a gold query with one extra column, so
 *   this prices the second structural rewrite separately from the first.
 * - `llm-link` — `llm-trim` plus a constant moved to the label whose column the store holds it in.
 *   The only rewrite that reads the data rather than the schema.
 * - `llm-retry`, `llm-retry-blind` — `llm-link` plus one turn after a statement that ran and
 *   returned no rows: the diagnosis, and the same turn with only "write it again". The pair is what
 *   separates the feedback from the second attempt. Safe by construction, since the turn can only
 *   fire on an answer the classifier had already refused; what it costs is one call on the questions
 *   that were already wrong, and `recovered` on the evidence is what prices it.
 *
 * ## Reproducing
 *
 *     pnpm tsx eval/graph/run.ts --arm rules
 *     pnpm tsx eval/graph/run.ts --arm rules-llm --live --samples 3
 *     pnpm tsx eval/graph/run.ts --arm llm --live --samples 3
 *     pnpm tsx eval/graph/run.ts --arm llm-pattern --live --samples 3
 *     pnpm tsx eval/graph/run.ts --arm llm-repair --live --samples 3
 *     pnpm tsx eval/graph/run.ts --arm llm-trim --live --samples 3
 *     pnpm tsx eval/graph/run.ts --suite sparql --arm llm --live
 *
 * `--live` reads `DEEPSEEK_API_KEY` (or `LLM_API_KEY`) and `LLM_MODEL`, defaulting to
 * `deepseek-chat`. Nothing but the arms that name a model spend money, and the questions the
 * rule table can place cost nothing in `rules-llm`.
 *
 * `--samples k` asks the same corpus k times and reports the spread. It exists because this
 * endpoint is not deterministic at `temperature: 0`: the same prompt was read as 13/20 and then
 * 11/20 in round 289, and an arm compared at one sample cannot separate a two-question effect from
 * that noise. A single-sample reading is still a reading; it is just not evidence for a difference.
 *
 * `--suite` names the language and the corpus: `cypher` (the default, the LDBC-shaped graph) or
 * `sparql` (the DBpedia-shaped one). One runner for both, because the question being asked of an
 * arm — does its query return the human's answer — does not depend on which language it is written
 * in, and a second runner would be a second place for the comparison to differ.
 */
import { defaultLlmBaseUrl, llmKeyHint, llmTargetFromEnv } from '../providers.js';
import { pathToFileURL } from 'node:url';
import {
  createCypherEngine,
  createSparqlEngine,
  cypherSchemaOf,
  envelopeOf,
  ontologySchemaOf,
} from '@agentix-e/nl2charts-node/graph';
import type { GraphDbPort, GraphSchema, OntologyDbPort, OntologySchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import type { GraphEngine } from '@agentix-e/nl2charts-node/graph';
import { createGraphAsk, createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import type { GraphAsk } from '@agentix-e/nl2charts-ai/graph';
import { createHttpProvider } from '@agentix-e/nl2charts-ai/llm';
import type { LlmProvider } from '@agentix-e/nl2charts-ai/llm';
import { billOf, formatYuan } from '../price.js';
import { valueOwnersOf } from '@agentix-e/nl2charts-node/graph';
import { GRAPH_BENCH_CASES, GRAPH_BENCH_FIXTURE } from './corpus.js';
import type { GraphBenchCase } from './corpus.js';
import { CINEMA_BENCH_CASES, CINEMA_BENCH_FIXTURE } from './corpus-cinema.js';
import { SPARQL_BENCH_CASES } from './sparql-corpus.js';
import { SPARQL_CLASS_IRIS, SPARQL_ENTITIES, SPARQL_FIXTURE, SPARQL_PREDICATE_SCHEMA } from './sparql-fixture.js';

export type GraphBenchArm =
  | 'rules'
  | 'rules-llm'
  | 'llm'
  | 'llm-pruned'
  | 'llm-pattern'
  | 'llm-stated'
  | 'llm-columns'
  | 'llm-both'
  | 'llm-repair'
  | 'llm-trim'
  | 'llm-link'
  | 'llm-node'
  | 'llm-list'
  | 'llm-listddl'
  | 'llm-link-list'
  | 'llm-link-exemplar'
  | 'llm-link-exemplar-mask'
  | 'llm-link-exemplar-mask-resolve'
  | 'llm-link-exemplar-mask-resolve-retry'
  | 'llm-link-exemplar-mask-resolve-retry-arrow'
  | 'llm-link-exemplar-mask-resolve-retry-arrow-paths'
  | 'llm-link-exemplar-mask-resolve-retry-arrow-clauses'
  | 'llm-retry'
  | 'llm-retry-blind';

/**
 * The corpora this runner can read, as a value.
 *
 * A union alone is a list that only the compiler can see: `readArm` in `board.ts` had its own copy
 * of the same union, so adding a suite made the runner able to read it and the board refuse to
 * parse its artifact — the artifact was correct and the reader said it named no suite. A list that
 * is a value is one place, and both the type and the runtime check are derived from it.
 */
export const GRAPH_BENCH_SUITES = ['cypher', 'sparql', 'cinema'] as const;

/** The three languages the board reads. One runner, because the comparison is not language-specific. */
export type GraphBenchSuite = (typeof GRAPH_BENCH_SUITES)[number];

/**
 * The fields a case must have to be scored.
 *
 * Structural rather than nominal: the two corpora are separate modules with separate docstrings,
 * and the thing the scorer needs from both is four fields. Naming a shared base interface would
 * couple the corpora to the runner for no gain.
 */
export type BenchCase = Pick<GraphBenchCase, 'id' | 'category' | 'question' | 'gold' | 'yesNo'>;

export interface CaseReading {
  readonly id: string;
  readonly category: GraphBenchCase['category'];
  readonly question: string;
  readonly outcome: 'passed' | 'failed' | 'rejected' | 'unexecutable';
  readonly goldRows: number;
  readonly predictedRows?: number;
  readonly query?: string;
  readonly kind?: string;
  readonly errorCode?: string;
  readonly error?: string;
  /**
   * Whether the empty-result turn fired for this case, and whether it produced an answer.
   *
   * Recorded on the case rather than only in the aggregate because the mechanism fires on a
   * *subset*: an arm's mean includes twenty questions, and the turn's effect is a statement about
   * the two or three that returned nothing. Without this column a reader has to infer the subset
   * from the token count, which is what the first reading of this arm had to do.
   */
  readonly retry?: { readonly fired: boolean; readonly recovered: boolean };
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}

export interface ArmReading {
  readonly arm: GraphBenchArm;
  readonly suite: GraphBenchSuite;
  readonly model?: string;
  readonly cases: readonly CaseReading[];
  readonly passed: number;
  readonly total: number;
  readonly answered: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly yuan?: number;
  readonly byCategory: Readonly<Record<GraphBenchCase['category'], { passed: number; total: number }>>;
}

/** A cell as comparable text: a number, a string, a null and a structure each get one spelling. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '∅';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * A result as a multiset of rows whose cells are in a fixed order.
 *
 * Row order and column order are both irrelevant to a question's meaning: "return name and
 * population" and "return population and name" are the same answer, and an engine's row order is
 * not a contract. Sorting both sides is what makes the comparison about the answer.
 */
export function canonicalRows(rows: readonly (readonly unknown[])[], resolve?: (cell: string) => string): string {
  return rows
    .map((row) => row.map((cell) => (resolve === undefined ? cellText(cell) : resolve(cellText(cell)))).sort().join('␟'))
    .sort()
    .join('␞');
}

/** Whether a result asserts its proposition: rows present, or a single `true`. */
export function truthOf(rows: readonly (readonly unknown[])[]): boolean {
  if (rows.length === 0) return false;
  const first = rows[0] as readonly unknown[];
  if (rows.length === 1 && first.length === 1 && typeof first[0] === 'boolean') return first[0];
  return true;
}

/** Whether a result *is* a truth rather than a list of witnesses: one row, one boolean cell. */
export function isBooleanResult(envelope: ResultEnvelope): boolean {
  const first = envelope.rows[0];
  return envelope.rows.length === 1 && first !== undefined && first.length === 1 && typeof first[0] === 'boolean';
}

/**
 * Whether a reading agrees with the human answer.
 *
 * A yes/no question is answered either by a truth or by the witness the human query returns, and
 * the two are compared differently on purpose:
 *
 * - **A boolean cell is compared by its truth.** `count(x) > 0 AS present` is a complete answer to
 *   "is there a person who …", and comparing its rows against the human's list of witnesses would
 *   call a correct answer wrong — the reason this branch exists at all.
 * - **Anything else is compared by its rows**, exactly as a row-shaped question is. The weaker rule
 *   — "any non-empty result means yes" — was measured in round 293 and it is not a measurement: the
 *   rules arm scored 3/20 with one statement, `MATCH (n:Tag) RETURN n.name, n.pid`, repeated for
 *   three questions whose answer happened to be "Yes". A query that returns nine tags has not
 *   answered "is there a person with the last name Gurung who moderates a forum tagged Norah_Jones";
 *   it has returned nine tags.
 *
 * The cost is stated rather than hidden: a correct yes/no answer that returns a *different* witness
 * column from the human's — a `pid` where the gold lists a name — is scored wrong, which is the
 * same standard every exact question is already held to. Answering a yes/no question with a truth
 * costs nothing and is always accepted.
 */
export function agrees(
  bench: BenchCase,
  gold: ResultEnvelope,
  predicted: ResultEnvelope,
  resolve?: (cell: string) => string,
): boolean {
  if (bench.yesNo === true) {
    if (isBooleanResult(gold) || isBooleanResult(predicted)) return truthOf(gold.rows) === truthOf(predicted.rows);
    return canonicalRows(gold.rows, resolve) === canonicalRows(predicted.rows, resolve);
  }
  return canonicalRows(gold.rows, resolve) === canonicalRows(predicted.rows, resolve);
}

/**
 * A cell resolver built from the vocabulary a schema declares, or none.
 *
 * An ontology that carries its individuals carries the one mapping this needs: IRI to the label a
 * person would use. With it, "which films" answered by `<http://ex/film_Hero>` and by `"Hero"` are
 * the same answer, which is what the five multi-hop questions that this board scored wrong were:
 * seven films, the same seven, spelled two ways. Without it — a Cypher schema, or an endpoint that
 * could not enumerate its subjects — the strict comparison remains, which is the honest state of a
 * reader that has no vocabulary to compare identities with.
 *
 * A duplicate label makes the expansion many-to-one, so two distinct individuals that share a label
 * compare equal. That is the direction the rule errs in, and it errs toward saying a correct answer
 * is correct; the alternative errs toward scoring a right entity wrong, which is the defect this
 * exists to stop.
 */
export function resolverOf(schema: GraphSchema | OntologySchema): ((cell: string) => string) | undefined {
  const entities = 'entities' in schema ? schema.entities : undefined;
  if (entities === undefined || entities.length === 0) return undefined;
  const byIri = new Map(entities.map((entity) => [entity.iri, entity.label]));
  return (cell) => byIri.get(cell) ?? cell;
}

/** One suite's engine, port and questions, opened together and closed together. */
export interface OpenSuite {
  readonly engine: GraphEngine;
  readonly port: GraphDbPort | OntologyDbPort;
  readonly cases: readonly BenchCase[];
  /**
   * The graph schema, when the suite has one.
   *
   * Value linking reads `labels` and `relationshipEnds`, which an ontology does not have. Rather
   * than narrow the port's type at every use — a cast that claims what the guard already checked,
   * one layer from where the check is — the suite says once whether it is a graph, and the arm that
   * needs it says what it does when the answer is no.
   */
  readonly graphSchema?: GraphSchema;
}

/**
 * The graph schema of a suite that has one, or a refusal naming the arm that asked.
 *
 * A narrow that is a check rather than a cast: the caller that needs `labels` and `relationshipEnds`
 * gets them, and the caller that asks for them on an ontology gets a sentence instead of an arm that
 * silently did nothing.
 */
function graphSchemaOf(open: OpenSuite, arm: GraphBenchArm): GraphSchema {
  if (open.graphSchema === undefined) {
    throw new Error(`--arm ${arm} needs a Cypher suite (cypher or cinema): a triple has no label to be wrong about`);
  }
  return open.graphSchema;
}

/**
 * Open the suite named, with its own engine and its own schema.
 *
 * The schema is derived from the fixture on both paths rather than declared beside it: a generator
 * reads the schema and nothing else, so a schema that can drift from the data is a generator that
 * is wrong about a graph it will be run against.
 */
export async function openSuite(suite: GraphBenchSuite): Promise<OpenSuite> {
  if (suite === 'sparql') {
    const engine = await createSparqlEngine({ data: SPARQL_FIXTURE });
    // The individuals are part of the vocabulary, not a detail of the fixture: five of the twenty
    // questions name a film, and a generator handed only predicates cannot decide which IRI that
    // film is. The store can enumerate them, so the schema says so.
    // Classes are in the vocabulary for the same reason the individuals are: "how many films"
    // names no individual, and an ontology that cannot assert `a <http://ex/Film>` cannot be asked
    // it. The list is derived from the same tables the triples are.
    const schema = ontologySchemaOf(SPARQL_PREDICATE_SCHEMA, 'films-ontology', SPARQL_ENTITIES, SPARQL_CLASS_IRIS);
    return {
      engine,
      port: { name: 'films-ontology', schema, sparql: async (query) => envelopeOf(await engine.run(query)) },
      cases: SPARQL_BENCH_CASES,
    };
  }
  // The second graph. Same engine, same port shape, same comparison: what changes is the schema,
  // which is the only thing this suite exists to change. Written as its own branch rather than as a
  // table of three because the corpus and the fixture are separate modules with separate
  // docstrings, and a table would need a shared shape none of the three wants.
  if (suite === 'cinema') {
    const engine = await createCypherEngine(CINEMA_BENCH_FIXTURE);
    const schema = cypherSchemaOf(CINEMA_BENCH_FIXTURE);
    return {
      engine,
      port: { name: 'cinema', schema, cypher: async (query) => envelopeOf(await engine.run(query)) },
      cases: CINEMA_BENCH_CASES,
      graphSchema: schema,
    };
  }
  const engine = await createCypherEngine(GRAPH_BENCH_FIXTURE);
  const schema = cypherSchemaOf(GRAPH_BENCH_FIXTURE);
  // The port contract is an envelope, not the driver's row objects: a row that arrives as
  // `{name: 'Beijing'}` and one that arrives as `['Beijing']` are the same row, and the classifier
  // reads the first cell by position. Projecting here is what keeps one shape in the pipeline.
  return {
    engine,
    port: { name: 'ldbc', schema, cypher: async (query) => envelopeOf(await engine.run(query)) },
    cases: GRAPH_BENCH_CASES,
    graphSchema: schema,
  };
}

/**
 * The two prompt axes an arm states, on every arm.
 *
 * `llm` is the base and the three others are a 2×2 factorial: whether the prompt says where a link
 * is stored, and whether it says to project only the columns the question named. Both sentences are
 * answers to a question the model currently answers from its own priors — the three Cypher misses
 * are one reversed arrow twice and one extra column once — so each is priced by an arm rather than
 * argued for.
 *
 * Total on purpose. A runner that returned `{}` for the base arm and let the generator fill the
 * defaults would still be correct today and would silently become two names for one measurement
 * the day a default changed. That is the same failure the explicit `strategy` prevents one layer
 * up, and the Cheapest way to prevent it is to make the table say every cell.
 */
export function armOptionsOf(arm: GraphBenchArm): {
  relationshipDirection: 'unstated' | 'stored';
  projection: 'unstated' | 'asked';
  repair: 'none' | 'arrows';
  trimIdentifiers: boolean;
  linkValues: boolean;
  groupByNode: boolean;
  listColumns: boolean;
  listTypes: boolean;
  emptyRetry: 'off' | 'diagnosed' | 'blind';
  /**
   * Whether a literal the store holds nowhere is fitted to the value its column holds one word
   * away. `llm-link-exemplar-mask-resolve` is the default arm plus this one rewrite, so the pair is
   * a paired reading of the fit alone — the construction every other arm in this table uses.
   */
  resolveValues: boolean;
  /**
   * Whether an EMPTY Cypher answer is retried with every directed arrow reversed before any model
   * turn. The asker's switch, not a rewrite and not a prompt: the generator never sees it.
   */
  arrowProbe: boolean;
  /**
   * Whether the prompt appends the schema's capped directed two-hop relationship paths after the
   * DDL. One arm, one prompt change; off everywhere else.
   */
  pathBlock: boolean;
  /**
   * Whether the deterministic clause normaliser rewrites the generated statement. One arm, one
   * post-processing pass; off everywhere else.
   */
  clauseNormaliser: boolean;
} {
  // The three arms that carry every rewrite, named once: `llm-retry` and its control are `llm-link`
  // plus one turn, and a reading of them against `llm` instead would be attributing four changes to
  // the fifth.
  const linked =
    arm === 'llm-link' ||
    arm === 'llm-node' ||
    arm === 'llm-list' ||
    arm === 'llm-listddl' ||
    arm === 'llm-link-list' ||
    arm === 'llm-link-exemplar' ||
    arm === 'llm-link-exemplar-mask' ||
    arm === 'llm-link-exemplar-mask-resolve' ||
    arm === 'llm-link-exemplar-mask-resolve-retry' ||
    arm === 'llm-link-exemplar-mask-resolve-retry-arrow' ||
    arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS ||
    arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES ||
    arm === 'llm-retry' ||
    arm === 'llm-retry-blind';
  // The two list arms are `llm-node` plus one thing each: a rewrite of the statement (`llm-list`) or
  // a correction to the type the prompt declares (`llm-listddl`). Both build on `llm-node` rather
  // than on `llm-link` so each pair differs by one change, which is the only construction under
  // which a two-question difference can be read as anything.
  //
  // `llm-link-list` is the third corner: the same rewrite on the arm the product ships. `llm-list`
  // cannot price the rewrite on its own, because `llm-node` already reads +2 over `llm-link` on nba
  // (208 against 206), and the rewrite's +9 there was quoted net of a change nobody asked for.
  const byNode = arm === 'llm-node' || arm === 'llm-list' || arm === 'llm-listddl';
  return {
    relationshipDirection: arm === 'llm-stated' || arm === 'llm-both' ? 'stored' : 'unstated',
    projection: arm === 'llm-columns' || arm === 'llm-both' ? 'asked' : 'unstated',
    repair: arm === 'llm-repair' || arm === 'llm-trim' || linked ? 'arrows' : 'none',
    trimIdentifiers: arm === 'llm-trim' || linked,
    // `llm-link` is `llm-trim` plus this one rewrite, so a paired reading of the two isolates what
    // reading the store adds — the same construction that made `llm-trim` against `llm-repair` a
    // statement about the trim alone.
    linkValues: linked,
    // `llm-node` is `llm-link` plus one rewrite of the grouping key, so a paired reading of the two
    // isolates what grouping by the node adds — the construction that made `llm-trim` against
    // `llm-repair` a statement about the trim alone. See `graph-group.ts`.
    groupByNode: byNode,
    // See `graph-list.ts`: a list column read as one. Off on every other arm, and off by default in
    // the generator, because the arm that prices it is this one.
    listColumns: arm === 'llm-list' || arm === 'llm-link-list',
    // See `schemaDdl`: a list column spelled as a list in the prompt. The other half of the same
    // defect, measured separately because a prompt that changes is a measurement to be re-taken.
    listTypes: arm === 'llm-listddl',
    // `llm-retry` is `llm-link` plus one turn after a statement that returned nothing, and
    // `llm-retry-blind` is that turn with the diagnosis removed — the pair separates what the
    // feedback bought from a second roll of the dice.
    // Stated on every arm, because the product default is now `diagnosed`: an arm that left this
    // undefined would run the turn and be one measurement under two names — the exact failure the
    // explicit `strategy` above exists to prevent.
    emptyRetry:
      arm === 'llm-retry' || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY
        || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW
        || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS
        || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES
        ? ('diagnosed' as const)
        : arm === 'llm-retry-blind' ? ('blind' as const) : ('off' as const),
    // `llm-link-exemplar-mask-resolve` is the promoted arm plus the fit, and nothing else. The fit
    // is the only rewrite that can change which entity a name refers to, so it is measured alone
    // rather than folded into `linkValues` where its effect would be indistinguishable from a
    // relink or a respelling.
    resolveValues: arm === MASKED_EXEMPLAR_ARM_RESOLVE || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY
      || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW
      || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS
      || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES,
    // The empty-result arrow probe is the only switch that is neither a prompt nor a generator
    // rewrite: it is the asker's, and it is on only on the arm that names it.
    arrowProbe: armUsesArrowProbe(arm),
    pathBlock: armUsesPathBlock(arm),
    clauseNormaliser: arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES,
  };
}

/** Whether the arm shows retrieved examples. One arm, so the lever is one change on `llm-link`. */
export function armUsesExemplars(arm: GraphBenchArm): boolean {
  return arm === 'llm-link-exemplar' || arm === 'llm-link-exemplar-mask' || arm === MASKED_EXEMPLAR_ARM_RESOLVE
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES;
}

/**
 * The one arm that shows masked cross-schema examples *and* fits literals to the column's
 * convention.
 *
 * Named as a constant because two places ask about it — the runner that decides whether to mask the
 * block, and `armUsesExemplars` — and an arm that is masked in one and not the other is two prompts
 * under one name.
 */
export const MASKED_EXEMPLAR_ARM_RESOLVE = 'llm-link-exemplar-mask-resolve';

/**
 * The shipped arm plus the empty-result turn — the one reading that can move `emptyRetry` into the
 * recipe.
 *
 * The recipe states `'off'` because the pool reading that earned the default ran without the turn,
 * while the library's default is `'diagnosed'`. `llm-retry` prices the turn against `llm-link`, four
 * rewrites behind the arm the product runs, so its delta is the turn *plus* four mechanisms' worth of
 * interaction. This arm is `llm-link-exemplar-mask-resolve` and one turn, which is the only
 * construction under which a difference is the turn's.
 */
export const MASKED_EXEMPLAR_ARM_RESOLVE_RETRY = 'llm-link-exemplar-mask-resolve-retry';

/**
 * The shipped arm with the deterministic empty-result arrow probe turned on — one switch away.
 *
 * The replay over the frozen 2,348-question artifacts (round 363) measured 12 fixed of 33 covered
 * empties (+0.51pp, exact McNemar p = 0.000488) with zero extra model calls. This arm is the only
 * one that turns the probe on, so a paired reading against `llm-link-exemplar-mask-resolve-retry`
 * prices the probe and nothing else.
 */
export const MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW = 'llm-link-exemplar-mask-resolve-retry-arrow';

/** Whether an arm turns on the deterministic empty-result arrow probe. */
export function armUsesArrowProbe(arm: GraphBenchArm): boolean {
  return arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES;
}

/**
 * The shipped arm plus the capped two-hop relationship path block — the one prompt change priced
 * by the round-386 zero-call reading (ceiling +39 net wins against a 24-win bar).
 *
 * Named as a constant because the arm list, the option table, the masking guard and the exemplar
 * guard all ask about it: an arm that read paths in one and not another would be two prompts under
 * one name.
 */
export const MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS = 'llm-link-exemplar-mask-resolve-retry-arrow-paths';

/**
 * The shipped arm plus the deterministic clause normaliser — the one switch round 390 promoted.
 *
 * The pipeline was pre-registered in round 389 and replayed twice over the frozen 2,348-question
 * reading in round 390: 44 won, 5 lost, net +39 (exact McNemar p = 7.60e-9), identical both times,
 * with zero model calls. It edits the generated statement rather than the prompt, so the prompt
 * bytes are the shipped arm's.
 */
export const MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES = 'llm-link-exemplar-mask-resolve-retry-arrow-clauses';

/** Whether an arm appends the schema's capped directed two-hop relationship path block. */
export function armUsesPathBlock(arm: GraphBenchArm): boolean {
  return arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS;
}

/**
 * Whether an arm shows examples whose names were rewritten, so they may cross a schema boundary.
 *
 * Stated once because two places ask: the runner that decides whether to mask the retrieved block,
 * and the shipped recipe that tells a caller which prompt it was measured on. The two arms are one
 * policy — the resolve arm is the mask arm plus the fit, and if the mask were dropped from it the
 * examples would come from another database under a name that says they were renamed.
 */
export function armMasksExamples(arm: GraphBenchArm): boolean {
  return arm === 'llm-link-exemplar-mask' || arm === MASKED_EXEMPLAR_ARM_RESOLVE || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_PATHS
    || arm === MASKED_EXEMPLAR_ARM_RESOLVE_RETRY_ARROW_CLAUSES;
}

/** The endpoint every model arm calls unless the environment names another. */
export const DEFAULT_LLM_BASE_URL = defaultLlmBaseUrl();

/**
 * The provider built from the environment, named once.
 *
 * Two callers need the same object: an arm that generates, and the probe that asks whether the
 * endpoint is alive before the arm does. A probe that constructed its own provider would answer
 * about a road nobody drives — the same class of defect as a gate that measures a different arm than
 * the one shipped, one layer down.
 */
export function providerFromEnv(env: NodeJS.ProcessEnv, model: string): LlmProvider {
  const target = llmTargetFromEnv(env, { keyOrder: 'vendorFirst' });
  if (target.apiKey === '') {
    throw new Error(`${llmKeyHint('vendorFirst')} is empty: a model arm needs a key`);
  }
  return createHttpProvider({
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    model,
  });
}

/** The provider an arm names, or `undefined` for the arm that names none. */
export function providerOf(arm: GraphBenchArm, env: NodeJS.ProcessEnv, model: string) {
  if (arm === 'rules') return undefined;
  return providerFromEnv(env, model);
}

/**
 * The `ask` an arm runs, built from the suite it is measured against and the provider it names.
 *
 * A function rather than a block inside `runArm`, because a second caller needs *the same arm* and
 * not a copy of it: `eval/graph/endpoint.ts` asks one question once and executes the answer on two
 * stores, and a copy of this construction there would be the failure every arm in the table exists
 * to prevent — two prompts under one name. That is why the arm's axes are read here, by name, and
 * not defaulted anywhere.
 *
 * The value index is read from the suite's own engine, which is a decision with a consequence for
 * the endpoint instrument: both stores are then handed a statement linked against the *vendored*
 * store's view of where a literal lives, so a verdict that differs between the two is a difference
 * in **execution** rather than in linking. Reading it off the server instead would make the two
 * stores differ in two places at once, and the count of differences would say nothing about either.
 */
export async function askForArm(options: {
  readonly arm: GraphBenchArm;
  readonly open: OpenSuite;
  readonly provider?: LlmProvider;
}): Promise<GraphAsk> {
  const { arm, open, provider } = options;
  const { engine, port } = open;
  // Pruning is asked for by name, never inherited. The product default may change on the strength
  // of this reading; if the runner relied on it, the two arms would silently become one, which is
  // the failure the explicit `strategy` below exists to prevent and this is the same mistake one
  // layer down.
  const armChoice = armOptionsOf(arm);
  // Built from the same engine the answers are executed on, which is the whole point: what a value
  // belongs to is a fact about the store, and a repair that read it from anywhere else would be
  // reading the fixture's source rather than the fixture's data. The suite says whether it has a
  // graph schema; an arm that wants one and is given none is a caller's mistake, and says so rather
  // than measuring an arm that silently did nothing.
  const valueOwners = armChoice.linkValues ? await valueOwnersOf(engine, graphSchemaOf(open, arm)) : undefined;
  const delegate = provider === undefined ? undefined : createGraphLlmGenerator({
    provider,
    // Asked for by name on both axes, never inherited: `llm-pruned` is the pruned arm and
    // `llm-pattern` the pattern-spelled one, and every other arm states the other value. A runner
    // that let the product default decide would make two arms one measurement under two names —
    // the failure the explicit `strategy` below exists to prevent, one layer down.
    prune: arm === 'llm-pruned',
    relationshipForm: arm === 'llm-pattern' ? 'pattern' : 'ddl',
    relationshipDirection: armChoice.relationshipDirection,
    projection: armChoice.projection,
    repair: armChoice.repair,
    trimIdentifiers: armChoice.trimIdentifiers,
    groupByNode: armChoice.groupByNode,
    listColumns: armChoice.listColumns,
    listTypes: armChoice.listTypes,
    clauseNormaliser: armChoice.clauseNormaliser,
    ...(valueOwners === undefined ? {} : { valueOwners }),
  });
  // The arm names the strategy explicitly. The product default is `llm-first` since round 290, so a
  // runner that relied on the default would have measured the same arm twice under two names — the
  // failure a paired reading exists to avoid, arriving from the side nobody checks.
  return createGraphAsk({
    ports: [port],
    ...(delegate === undefined ? {} : { delegate }),
    ...(delegate === undefined
      ? {}
      : { strategy: arm === 'rules-llm' ? ('rules-first' as const) : ('llm-first' as const) }),
    emptyRetry: armChoice.emptyRetry,
    arrowProbe: armChoice.arrowProbe,
  });
}

/** Run one arm over the corpus. */
export async function runArm(
  arm: GraphBenchArm,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly model?: string;
    readonly provider?: LlmProvider;
    readonly suite?: GraphBenchSuite;
  } = {},
): Promise<ArmReading> {
  const env = options.env ?? process.env;
  const model = options.model ?? llmTargetFromEnv(env).model;
  const suite = options.suite ?? 'cypher';
  const open = await openSuite(suite);
  const { engine, port, cases } = open;
  const resolve = resolverOf(port.schema);
  // An injected provider is how the arms are tested without a network: the runner's own path —
  // schema, engine, comparison, pricing — is the same one a live dispatch takes.
  const provider = options.provider ?? providerOf(arm, env, model);
  const ask = await askForArm({ arm, open, ...(provider === undefined ? {} : { provider }) });

  const readings: CaseReading[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  try {
    for (const bench of cases) {
      const gold = envelopeOf(await engine.run(bench.gold));
      const answer = await ask.ask(bench.question);
      const usage = answer.evidence.generation;
      promptTokens += usage?.promptTokens ?? 0;
      completionTokens += usage?.completionTokens ?? 0;
      if (answer.status !== 'OK') {
        // A statement the engine refused is not a question the generator refused. Folding the two
        // into one column would let an arm that writes plausible-looking queries nobody can run
        // read the same as an arm that honestly says it cannot place the question.
        const outcome = answer.errorCode === 'NL2C_E_ENGINE_FAILED' ? 'unexecutable' : 'rejected';
        readings.push({
          id: bench.id,
          category: bench.category,
          question: bench.question,
          outcome,
          goldRows: gold.rows.length,
          // The statement a refusal produced is the whole explanation of it. A SPARQL dispatch
          // refused nine questions with "the query ran and returned no rows" and recorded no query
          // for any of them, so the only way to learn what the model wrote was to buy the run
          // again — which is the one thing a benchmark artifact exists to prevent.
          ...(answer.query === undefined ? {} : { query: answer.query }),
          ...(answer.kind === undefined ? {} : { kind: answer.kind }),
          errorCode: answer.errorCode,
          error: answer.text,
          retry: answer.evidence.retry,
          ...(usage?.promptTokens === undefined ? {} : { promptTokens: usage.promptTokens }),
          ...(usage?.completionTokens === undefined ? {} : { completionTokens: usage.completionTokens }),
        });
        continue;
      }
      // The answer carries the statement, not its rows: a result is re-read so the comparison is
      // between two executions of the same engine rather than between an answer and an envelope.
      //
      // No try/catch here, deliberately. `ask()` has already executed this exact statement — an
      // answer of `OK` is proof that it ran — so a second execution that throws is the engine
      // disagreeing with itself, which is a defect to surface rather than a case to count. The
      // failure shape that *is* a reading, a statement the engine refused, arrives from `ask()` as
      // `NL2C_E_ENGINE_FAILED` and is classified `unexecutable` above.
      const predicted: ResultEnvelope = envelopeOf(await engine.run(answer.query));
      readings.push({
        id: bench.id,
        category: bench.category,
        question: bench.question,
        outcome: agrees(bench, gold, predicted, resolve) ? 'passed' : 'failed',
        goldRows: gold.rows.length,
        predictedRows: predicted.rows.length,
        query: answer.query,
        kind: answer.kind,
        retry: answer.evidence.retry,
        ...(usage?.promptTokens === undefined ? {} : { promptTokens: usage.promptTokens }),
        ...(usage?.completionTokens === undefined ? {} : { completionTokens: usage.completionTokens }),
      });
    }
  } finally {
    await engine.close();
  }

  const byCategory = {} as Record<GraphBenchCase['category'], { passed: number; total: number }>;
  for (const bench of cases) {
    const bucket = byCategory[bench.category] ?? { passed: 0, total: 0 };
    bucket.total += 1;
    byCategory[bench.category] = bucket;
  }
  for (const reading of readings) {
    if (reading.outcome === 'passed') byCategory[reading.category].passed += 1;
  }
  const yuan =
    arm === 'rules' ? 0 : billOf(model, { promptTokens, completionTokens });
  return {
    arm,
    suite,
    ...(arm === 'rules' ? {} : { model }),
    cases: readings,
    passed: readings.filter((reading) => reading.outcome === 'passed').length,
    total: readings.length,
    answered: readings.filter((reading) => reading.outcome !== 'rejected').length,
    promptTokens,
    completionTokens,
    ...(yuan === undefined ? {} : { yuan }),
    byCategory,
  };
}

/**
 * One arm, read `samples` times, with the spread that made the repetition necessary.
 *
 * A mean is not a better score than any single run; it is the only description of a run that says
 * how much of the number was the corpus and how much was the endpoint. `passed` keeps every sample
 * so a reader sees a 13 that was once an 11 rather than an average that was never read. The first
 * artifact of this board recorded 13 and 11 for the same prompt and reported the later one; that is
 * a coin flip written as a measurement, and this type exists so it cannot happen again.
 */
export interface ArmSamples {
  readonly arm: GraphBenchArm;
  readonly suite: GraphBenchSuite;
  readonly model?: string;
  /**
   * The commit the runner was built from, when the environment names one.
   *
   * A reading is a triple of corpus, model and code, and the third coordinate was missing for the
   * whole life of this file. That is not a cosmetic gap: a prompt repair landed between two runs of
   * the same arm, the registry kept both, and the pair drawn across them read as a lever. Present
   * only when `GITHUB_SHA` (or the caller's `env`) names a commit, because an empty string would be
   * a value a reader could mistake for one.
   */
  readonly commit?: string;
  /** At least one sample: a reading with no run behind it is not a reading. */
  readonly readings: readonly [ArmReading, ...ArmReading[]];
  /** Per-sample pass counts, in the order the samples were taken. Non-empty for the same reason. */
  readonly passed: readonly [number, ...number[]];
  readonly mean: number;
  readonly low: number;
  readonly high: number;
}

/** A table a person reads, and the JSON a report reads. */
export function formatArm(reading: ArmReading): string {
  const lines: string[] = [];
  const cost = reading.yuan === undefined ? 'unpriced' : formatYuan(reading.yuan);
  lines.push(
    `${reading.arm}${reading.model === undefined ? '' : ` (${reading.model})`}: ` +
      `${reading.passed}/${reading.total} agree, ${reading.answered} answered, ` +
      `${reading.promptTokens}+${reading.completionTokens} tokens, ${cost}`,
  );
  for (const [category, bucket] of Object.entries(reading.byCategory)) {
    lines.push(`  ${category.padEnd(12)} ${bucket.passed}/${bucket.total}`);
  }
  for (const item of reading.cases) {
    const mark = item.outcome === 'passed' ? 'ok  ' : item.outcome === 'failed' ? 'miss' : item.outcome === 'rejected' ? 'ref ' : 'err ';
    const detail = item.error === undefined ? '' : ` — ${item.error.split('\n')[0]}`;
    lines.push(`  ${mark} ${item.id}${detail}`);
  }
  return lines.join('\n');
}

/** Every arm, in the order they are listed to a caller: free first, then one axis at a time. */
/**
 * Every arm the runner can be asked for.
 *
 * Exported because two things outside this file need the list and neither may keep its own copy: the
 * registry test, which walks the grid of (suite, arm) cells and refuses one that is neither measured
 * nor declared, and the workflow's own argument check. A private list meant a new arm could ship
 * without anything noticing that no reading of it existed — which is what happened to `llm-retry`.
 *
 * This is the *board* grid: twenty questions per corpus. An arm whose mechanism only shows up on the
 * released corpus lives in `REAL_ARMS` instead, because a reading of it here would be a reading of
 * twenty questions that were never the point — `llm-node` regroups a projection that groups by a
 * property value, and the board's gold answers do it at most three times in twenty.
 */
export const BENCH_ARMS: readonly GraphBenchArm[] = [
  'rules',
  'rules-llm',
  'llm',
  'llm-stated',
  'llm-columns',
  'llm-both',
  'llm-repair',
  'llm-trim',
  'llm-link',
  'llm-retry',
  'llm-retry-blind',
  'llm-pruned',
  'llm-pattern',
];

/** Whether a word is one of the arms. The one place an `unknown` becomes an arm, so the cast is a check. */
function isArm(value: unknown): value is GraphBenchArm {
  return typeof value === 'string' && BENCH_ARMS.includes(value as GraphBenchArm);
}

/**
 * Whether a suite is a property graph rather than an ontology.
 *
 * Four arm guards ask this question — the pattern spelling, the arrow repair, the identifier trim,
 * and the sentence about where a link is stored — because each of them names something only a
 * relationship table has. Until the second graph suite arrived they spelled it `suite !== 'cypher'`,
 * which was right while there was one graph; with two, each of those guards refuses a suite that
 * has exactly the property the guard asks about. Asking the question once is what keeps the two
 * from being able to disagree.
 */
/** Whether a word names a suite. The one place an `unknown` becomes a suite, so the cast is a check. */
export function isSuite(value: unknown): value is GraphBenchSuite {
  return typeof value === 'string' && (GRAPH_BENCH_SUITES as readonly string[]).includes(value);
}

export function isGraphSuite(suite: GraphBenchSuite): boolean {
  return suite !== 'sparql';
}

/** The arguments this runner accepts, parsed without a dependency. */
export function parseArmArgs(
  argv: readonly string[],
): { arm: GraphBenchArm; suite: GraphBenchSuite; live: boolean; samples: number; out?: string } {
  let arm: GraphBenchArm = 'rules';
  let suite: GraphBenchSuite = 'cypher';
  let live = false;
  let samples = 1;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--arm') {
      const value = argv[index + 1];
      if (!isArm(value)) {
        throw new Error(`--arm takes ${BENCH_ARMS.join(', ')}; got ${String(value)}`);
      }
      arm = value;
      index += 1;
    } else if (arg === '--suite') {
      const value = argv[index + 1];
      if (!isSuite(value)) {
        throw new Error(`--suite takes ${GRAPH_BENCH_SUITES.join(', ')}; got ${String(value)}`);
      }
      suite = value;
      index += 1;
    } else if (arg === '--samples') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error(`--samples takes a positive integer; got ${String(argv[index + 1])}`);
      }
      samples = value;
      index += 1;
    } else if (arg === '--live') {
      live = true;
    } else if (arg === '--out') {
      out = argv[index + 1];
      index += 1;
    } else {
      throw new Error(`unknown argument: ${String(arg)}`);
    }
  }
  // A pruned Cypher arm would be the full-schema arm under a second name: pruning is an
  // ontology-side capability, and the corpus test says so. Refusing here is cheaper than buying a
  // dispatch that measures one arm twice.
  if (arm === 'llm-pruned' && suite !== 'sparql') {
    throw new Error('--arm llm-pruned needs --suite sparql: an ontology has individuals to prune, a graph schema does not');
  }
  // The mirror image: a pattern-spelled ontology arm would be the full-schema arm under a second
  // name, because SPARQL predicates are written from their ranges and have no arrow to spell.
  if (arm === 'llm-pattern' && !isGraphSuite(suite)) {
    throw new Error('--arm llm-pattern needs a Cypher suite (cypher or cinema): an ontology has no relationship arrows to spell as patterns');
  }
  // The stored-direction sentence describes `FROM A TO B`, which is a relationship table. On SPARQL
  // the generator refuses every question with INVALID_INPUT, and an arm that fails twenty for one
  // reason looks exactly like an arm that cannot write SPARQL — a reading nobody can use.
  // Arrow repair reads `relationshipEnds`, which only a graph schema has: on the ontology suite it
  // would be the `llm` arm under a second name.
  if (arm === 'llm-repair' && !isGraphSuite(suite)) {
    throw new Error('--arm llm-repair needs a Cypher suite (cypher or cinema): an ontology has no arrows to repair');
  }
  // Column trimming reads the identifier properties a graph schema declares. SPARQL projects
  // variables, not columns, so on that suite the arm would be `llm` under a second name.
  if (arm === 'llm-trim' && !isGraphSuite(suite)) {
    throw new Error('--arm llm-trim needs a Cypher suite (cypher or cinema): a triple pattern projects variables, not columns');
  }
  // Value linking reads `labels` and `relationshipEnds`, so it is a Cypher rewrite for the same
  // reason the other two are: an ontology has neither a label to be wrong nor a relationship table.
  if (arm === 'llm-link' && !isGraphSuite(suite)) {
    throw new Error('--arm llm-link needs a Cypher suite (cypher or cinema): a triple has no label to be wrong about');
  }
  if (armOptionsOf(arm).relationshipDirection === 'stored' && !isGraphSuite(suite)) {
    throw new Error(
      `--arm ${arm} needs a Cypher suite (cypher or cinema): a stored relationship link is a table fact, and a ${suite} store has no such side`,
    );
  }
  return { arm, suite, live, samples, ...(out === undefined ? {} : { out }) };
}

/**
 * Run one arm `samples` times and describe the spread.
 *
 * The samples are taken back to back rather than in parallel, because the question is what this
 * endpoint does to *this* prompt and a parallel burst would measure a different thing (rate
 * limiting, queueing). Each sample opens its own engine, so a sample is a complete reading rather
 * than a slice of one.
 */
export async function sampleArm(
  arm: GraphBenchArm,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly model?: string;
    readonly provider?: LlmProvider;
    readonly suite?: GraphBenchSuite;
    readonly samples?: number;
  } = {},
): Promise<ArmSamples> {
  const samples = options.samples ?? 1;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error(`--samples takes a positive integer; got ${String(samples)}`);
  }
  // One sample is taken before the loop so the type can say what the contract says: there is
  // always a first reading. An array plus an index would have made every later use of it optional
  // and put `?? 0` in a printer, which is a branch that can never run.
  const first = await runArm(arm, options);
  const readings: [ArmReading, ...ArmReading[]] = [first];
  for (let index = 1; index < samples; index += 1) {
    readings.push(await runArm(arm, options));
  }
  const [head, ...rest] = readings;
  const passed: [number, ...number[]] = [head.passed, ...rest.map((reading) => reading.passed)];
  const commit = options.env?.GITHUB_SHA;
  return {
    arm,
    suite: first.suite,
    ...(first.model === undefined ? {} : { model: first.model }),
    ...(commit === undefined || commit === '' ? {} : { commit }),
    readings,
    passed,
    mean: passed.reduce((sum, value) => sum + value, 0) / samples,
    low: Math.min(...passed),
    high: Math.max(...passed),
  };
}

/**
 * The sample whose pass count is the median, which is the one worth reading case by case.
 *
 * Printing the first sample would be printing whichever run happened to go first; printing all of
 * them buries the per-case detail that explains the number. The median is the sample closest to the
 * mean in rank, and ties resolve to the earliest, so the choice is reproducible.
 */
export function medianSample(samples: ArmSamples): ArmReading {
  // The readings are sorted, not the counts: with counts sorted separately the answer needs a
  // second lookup to find the sample, and two lookups can disagree. `readings` is non-empty, so
  // the middle index is a reading — the assertion states what the type already guarantees.
  const ordered = [...samples.readings].sort((left, right) => left.passed - right.passed);
  return ordered[Math.floor(ordered.length / 2)] as ArmReading;
}

/** The header a sampled reading prints, plus the median sample's per-case detail. */
export function formatSamples(samples: ArmSamples): string {
  const model = samples.model === undefined ? '' : ` (${samples.model})`;
  const first = samples.readings[0];
  const unit = first.yuan === undefined ? 'unpriced' : `${formatYuan(first.yuan)}/sample`;
  const spread = samples.passed.length === 1 ? String(samples.passed[0]) : samples.passed.join(', ');
  const header =
    `${samples.arm}${model}: ${samples.mean.toFixed(2)}/${first.total} mean over ` +
    `${samples.passed.length} sample${samples.passed.length === 1 ? '' : 's'} [${spread}], ${unit}`;
  const detail = formatArm(medianSample(samples)).split('\n').slice(1);
  return [header, ...detail].join('\n');
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArmArgs(argv);
  if (args.arm !== 'rules' && !args.live) {
    throw new Error(`arm ${args.arm} names a model; pass --live to spend a call`);
  }
  // The environment goes in explicitly so the artifact can name the commit that produced it. Reading
  // the ambient environment inside `sampleArm` instead would make the field untestable without
  // editing the test process's own env, which is the shape of a test that passes for the wrong reason.
  const samples = await sampleArm(args.arm, { suite: args.suite, samples: args.samples, env: process.env });
  process.stdout.write(`${formatSamples(samples)}\n`);
  if (args.out !== undefined) {
    // The parent is created, because the one place this fails is the place it matters: a clean
    // checkout has no `eval/out`, so the first CI dispatch wrote twenty readings and then died on
    // the last line. A local run never sees it, which is the shape of a defect a workflow catches.
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, `${JSON.stringify(samples, null, 2)}\n`);
  }
  return 0;
}

/**
 * The entry point, as a function of the two facts that decide it.
 *
 * A module that runs its CLI at import time cannot be tested, and the first version did: every
 * import of this file would have run a twenty-question benchmark. Naming the condition makes both
 * of its answers reachable — a deployment passes its own argv and url, and a test passes both.
 */
export function isMain(entry: string | undefined, metaUrl: string): boolean {
  return entry !== undefined && pathToFileURL(entry).href === metaUrl;
}

if (isMain(process.argv[1], import.meta.url)) {
  process.exitCode = await main();
}
