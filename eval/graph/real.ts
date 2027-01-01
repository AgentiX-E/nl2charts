/**
 * The released benchmark, measured: 2,348 questions over seven graphs, one graph per shard.
 *
 * `eval/graph/run.ts` measures this repository's own twenty-question boards. This measures the
 * released *benchmark*: every question of `test.json`, on the released graph, scored against the
 * answer the release ships with. The two are not the same instrument and the numbers are not
 * comparable; this one is the one a leaderboard row can be built from.
 *
 * ## What is fixed and what is chosen
 *
 * Fixed by the release: the corpus, the graph, the schema, the answer key. Chosen here: the arm
 * (which prompt and which structural rewrites), the model, and the sample count. Everything else —
 * the schema reader, the loader, the transport — exists to make the fixed part reachable, and none
 * of it alters a question or an answer.
 *
 * ## Scoring
 *
 * The comparison is the released execution accuracy (`ex.ts`): the predicted rows and the shipped
 * answer, as bags, with columns permutable and row order required only when the human query ordered
 * its rows. The human query is *not* executed to score: its answer is shipped, and running it again
 * would compare the engine with itself.
 *
 * ## Samples
 *
 * `--samples k` asks every question k times. Per-question correctness is the majority of the k
 * passes, so the pooled denominator stays a count of questions; the per-sample rates are reported
 * beside it, because the official number is a single greedy pass and the spread is the only honest
 * statement about how far the majority judgement could move.
 *
 * ## One graph per run
 *
 * The seven graphs are 1.82 GB of archive in total and the release recommends 64 GB of RAM to run
 * them together. One graph per job needs a fraction of that, so a graph is the unit of dispatch and
 * `shard.ts` is what puts the seven back together. A single-shard run is a reading; it is not an
 * overall score, and the merge refuses to call it one.
 */
import { defaultLlmModel, llmTargetFromEnv } from '../providers.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { envelopeOf, valueOwnersOf, VALUE_SCAN_LIMIT } from '@agentix-e/nl2charts-node/graph';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { createGraphAsk, createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import type { LlmProvider } from '@agentix-e/nl2charts-ai/llm';
import { billOf } from '../price.js';
import { rowsAgree } from './ex.js';
import { parseCypherBench, casesForGraph } from './cypherbench.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { graphSchemaOfBench, parseCypherBenchSchema } from './schema.js';
import { armMasksExamples, armOptionsOf, armUsesExemplars, providerOf } from './run.js';
import { DEFAULT_EXEMPLARS, describeIndex, loadTrain, retrieve } from './exemplars.js';
import { MASKED_CYPHER_PREAMBLE, maskExamples } from './mask.js';
import { parseLedger } from './promote.js';
import type { ExemplarIndex } from './exemplars.js';
import type { GraphBenchArm } from './run.js';
import type { ShardCase } from './shard.js';
import { runIfEntry } from './entry.js';

/** The released graphs, as the dispatch names them. */
export const REAL_GRAPHS: readonly CypherBenchGraph[] = [
  'movie',
  'politics',
  'fictional_character',
  'geography',
  'company',
  'nba',
  'flight_accident',
];

/** The arms that can run against a store this repository does not own. */
export const REAL_ARMS: readonly GraphBenchArm[] = [
  'rules',
  'rules-llm',
  'llm',
  'llm-repair',
  'llm-trim',
  'llm-link',
  'llm-node',
  'llm-list',
  'llm-listddl',
  'llm-link-list',
  'llm-link-exemplar',
  'llm-link-exemplar-mask',
  'llm-link-exemplar-mask-resolve',
  'llm-link-exemplar-mask-resolve-retry',
  'llm-link-exemplar-mask-resolve-retry-arrow',
  'llm-link-exemplar-mask-resolve-retry-arrow-paths',
  'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
];

/** What the runner needs from a store: statements in, rows out. */
export interface RealTransport {
  run(statement: string, params?: Readonly<Record<string, unknown>>): Promise<readonly { readonly columns: readonly string[]; readonly cells: readonly unknown[] }[]>;
}

export interface RealOptions {
  readonly graph: CypherBenchGraph;
  readonly arm?: GraphBenchArm;
  readonly samples?: number;
  readonly corpus: CypherBenchCorpus;
  readonly schema: GraphSchema;
  readonly transport: RealTransport;
  readonly provider?: LlmProvider;
  readonly model?: string;
  readonly commit?: string;
  readonly log?: (line: string) => void;
  /** The index the exemplar arm retrieves from. Required by that arm and refused by the others. */
  readonly exemplars?: ExemplarIndex;
  /** How many examples to show. Defaults to the rival's k. */
  readonly shots?: number;
  /**
   * How many distinct values per column the value index reads before it calls the column capped.
   *
   * Part of the reading's coordinate rather than a tuning knob: the rewrites that read a column can
   * only answer for a column that was read to the end, so the width decides which of them may fire
   * at all. Left absent, the product's own default applies and the reading states it.
   */
  readonly valueLimit?: number;
}

/** One question's outcome over all passes: how many it passed, and the first statement that failed. */
export interface RealCaseDetail {
  readonly qid: string;
  readonly passes: number;
  readonly outcome: 'passed' | 'failed' | 'rejected' | 'unexecutable';
  /**
   * The statement the verdict is about. Absent on a question that passed.
   *
   * A pass is recorded as a count, never as a statement: the majority's query is not stored, so the
   * only statement a passed question can offer is a sample that failed. Filing that under `query`
   * made the artifact say two things at once — `outcome: "passed"` beside the text of an attempt
   * that did not — and a reader taking `query` to mean "what this question was answered with" would
   * read a minority attempt instead.
   */
  readonly query?: string;
  /**
   * The first statement the pipeline produced for this question — what the product would answer
   * with — recorded whether that pass passed or failed.
   *
   * `query` above is the statement the *verdict* is about, so it exists only where there is a
   * verdict to explain. This field exists because two columns cannot be computed from verdicts at
   * all: PSJS asks which subgraph the statement fetched and `executable` asks whether it runs, and a
   * question that passed used to leave only a count.
   *
   * "The first one it produced", not "the first pass's": on `fictional_character` one question's
   * first pass was refused for an empty delegated query (`NL2C_E_INVALID_INPUT`) and the next two
   * answered it, so a strictly-first-pass rule left both columns unable to score a question the
   * product can answer. `statementPass` says which pass this came from, so a reader can tell a
   * first-pass answer from a second-pass one rather than having to assume.
   */
  readonly statement?: string;
  /** Which pass produced `statement`, counting from one. Absent when no pass produced one. */
  readonly statementPass?: number;
  readonly errorCode?: string;
  readonly error?: string;
  readonly answerRows: number;
  readonly predictedRows?: number;
  /**
   * The rewrites that fired on at least one of this question's samples, in the order they first ran.
   *
   * A union rather than one sample's list, and question-level rather than row-level, because the
   * question a paired reading asks is "is this question evidence about the mechanism": a question
   * whose statement was rewritten in one sample of three is inside the mechanism's reach, and a
   * question that passed leaves no statement at all — a pass is recorded as a count — so the
   * statement itself cannot answer it. Absent when nothing fired.
   */
  readonly rewrites?: readonly string[];
  /**
   * The first sample that did not pass, when the question passed anyway.
   *
   * Same fields as the flat ones, under a name that says what they are: one attempt out of `samples`,
   * kept because it is the only record of what the model did on a question the pipeline got right.
   * A question that failed needs no such wrapper — its statement *is* the answer under judgement.
   */
  readonly firstFailure?: {
    readonly query?: string;
    readonly rewrites?: readonly string[];
    readonly errorCode?: string;
    readonly error?: string;
    readonly predictedRows?: number;
  };
}

export interface RealReading {
  readonly graph: string;
  readonly arm: GraphBenchArm;
  readonly model?: string;
  readonly commit?: string;
  readonly samples: number;
  readonly cases: readonly ShardCase[];
  readonly passes: number;
  readonly ex: number;
  readonly exPerSample: readonly number[];
  readonly details: readonly RealCaseDetail[];
  /**
   * What the endpoint was billed for, in tokens, with the cache share kept apart from the total.
   *
   * `yuan` is the list price: every prompt token at the miss rate, which is what every reading before
   * round 327 was quoted in. The second and third samples of a question send the first one's prompt
   * again, so a three-sample arm's prompt column is mostly cache hits, and a reader comparing this
   * reading's cost with a provider that bills them needs the split to be able to. Absent when the
   * endpoint reported no hit count — which is not the same fact as zero hits.
   */
  readonly spend: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cachedPromptTokens?: number;
    readonly yuan?: number;
  };
  /**
   * How many questions the retriever actually reached, on the arm that shows examples.
   *
   * Without this a null reading is unattributable: "few-shot did not help" and "no question was ever
   * shown an example" produce the same number, and only one of them is about the model. The first
   * dispatch of this arm landed in the second case — the released training split covers four graphs
   * the test split does not contain — and the artifact had nothing to say about it.
   */
  readonly exemplars?: {
    readonly questions: number;
    readonly withExamples: number;
    readonly perQuestion: number;
    /** Whether retrieval was allowed to cross a schema boundary, because the examples were masked. */
    readonly crossSchema?: boolean;
  };
  /**
   * The width the value index was read at, present on every arm that builds one.
   *
   * An index read to 5,000 values and one read to 50,000 are two pieces of evidence, not one reading
   * with a setting: the rewrites that consult a column may only answer for one that was read whole,
   * so this number decides which repairs were even reachable. Recorded even when no column reached
   * it, so a `cappedColumns: []` can be read as "nothing was capped" rather than "nobody looked".
   */
  readonly valueLimit?: number;
  /**
   * The columns whose value scan hit that limit, sorted.
   *
   * This is the field round 326 paid a dispatch to discover by hand: the fit fired on nothing across
   * 385 questions and the artifact said only that the arm was three questions worse, because
   * `Character.name` holds 23,127 names and the scan stopped at 5,000. A capped column's silence is
   * not evidence, and without this list a rewrite's refusal is indistinguishable from its absence.
   */
  readonly cappedColumns?: readonly string[];
}

/**
 * The arm this runner measures when `--arm` is absent, read from the ledger rather than written
 * here.
 *
 * It used to be `const DEFAULT_ARM: GraphBenchArm = 'llm-link'`, which made the single most
 * consequential choice in this benchmark an edit to a source file: `llm-list` reads 71.42% against
 * 67.97% on the same 2,348 questions and the constant still named `llm-link` for three rounds,
 * because promoting it was prose in a report. The ledger (`default-arm.json`) holds the arm *and*
 * the pooled reading that earned it, `promote.ts` refuses to write one that has not earned it, and
 * the gate refuses to pass while a comparable reading has. A dispatch therefore measures what the
 * product ships, and "what the product ships" is a number with a commit on it.
 */
export function defaultArmOf(ledger: string): GraphBenchArm {
  return defaultConfigOf(ledger).arm;
}

/**
 * The ledger's arm and the example count that reading was taken at.
 *
 * The count travels with the arm because the arm alone does not identify the prompt: the promoted
 * reading read three masked examples, and a dispatch that inherited the arm but not the count would
 * be measuring a different coordinate under the same name. `shots` is absent on arms that read no
 * examples, which is why it is optional rather than zero.
 */
export function defaultConfigOf(ledger: string): { readonly arm: GraphBenchArm; readonly shots?: number } {
  const parsed = parseLedger(JSON.parse(readFileSync(ledger, 'utf8')) as unknown);
  if (!(REAL_ARMS as readonly string[]).includes(parsed.arm)) {
    throw new Error(`${parsed.arm} is the ledger's arm but not an arm this runner can dispatch (${REAL_ARMS.join(', ')})`);
  }
  const { shots } = parsed.evidence;
  return { arm: parsed.arm as GraphBenchArm, ...(shots === undefined ? {} : { shots }) };
}

const DEFAULT: { readonly arm: GraphBenchArm; readonly shots?: number } =
  defaultConfigOf(new URL('./default-arm.json', import.meta.url).pathname);
const DEFAULT_ARM: GraphBenchArm = DEFAULT.arm;

/**
 * The engine's rows as the shape `envelopeOf` and the value-owner probe both read.
 *
 * One helper rather than two copies: the port hands columns to the pipeline and objects to the
 * probe, and a second spelling of that mapping is how the two would disagree about which column is
 * which.
 */
export function asRunResult(
  rows: readonly { readonly columns: readonly string[]; readonly cells: readonly unknown[] }[],
): { columns: string[]; rows: Record<string, unknown>[] } {
  const first = rows[0];
  const columns = first === undefined ? [] : [...first.columns];
  return {
    columns,
    rows: rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row.cells[index]]))),
  };
}
const DEFAULT_SAMPLES = 3;

/**
 * How far a pass may sit below the median pass before the run is refused, and the shard size below
 * which the question cannot be asked.
 *
 * The limit is measured rather than invented: three honest passes on one corpus land within 2.5
 * points of each other (`movie` 71.82 / 71.32 / 71.56, `nba` 79.63 / 79.26 / 79.63), and the
 * collapsed passes that motivated the guard were 59, 27 and 26 points under their own medians. The
 * floor exists because a shard of two questions has a resolution of 50 points, so on a shard that
 * small every pass is an outlier and the guard would be noise wearing a rule's clothes.
 */
const SAMPLE_SPREAD_LIMIT = 0.15;
const SAMPLE_SPREAD_FLOOR = 50;

/**
 * Refuse a reading in which the provider did not answer.
 *
 * `NL2C_E_LLM_UNAVAILABLE` is the code the generator uses when the call itself failed, and the
 * runner has no second code for "the model answered wrongly" — so without this guard an outage is
 * scored as a wrong answer on every question. The `llm-node` dispatch on 2026-12-10 read **0 of
 * 2,348** with `spend.yuan` at zero and every shard green: a valid artifact, a 0.00% rate, and no
 * signal anywhere that nothing had been measured. One occurrence refuses the run, because a single
 * transport failure is not distinguishable from an outage by looking at the count, and the fix for a
 * flaky call is a retry, not a lower number.
 */
export function assertProviderAnswered(
  unreachable: number,
  questions: number,
  first: string | undefined,
  graph: string,
): void {
  if (unreachable === 0) return;
  throw new Error(
    `${unreachable} of ${questions} questions on ${graph} came back NL2C_E_LLM_UNAVAILABLE (first: ${first ?? 'unknown'}): `
    + 'the provider did not answer, so this is not a reading — a run that reached no model must fail, not score zero',
  );
}


/**
 * Refuse a reading one of whose passes collapsed.
 *
 * A pass that returns junk still produces a verdict per question, so nothing downstream can tell it
 * from a pass the pipeline genuinely failed — and majority-of-three turns it into "both of the other
 * two must pass", which is a stricter rule than the one the reading claims to have applied. On
 * 2026-12-10 that published 66.65% for an arm whose first two passes read 71.5%, and the number was
 * believed for an hour. A shard that cannot be read must not be readable.
 */
export function assertSamplesHold(perSample: readonly number[], questions: number): void {
  if (questions < SAMPLE_SPREAD_FLOOR || perSample.length < 3) return;
  const sorted = [...perSample].sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)] as number;
  for (let index = 0; index < perSample.length; index += 1) {
    const rate = perSample[index] as number;
    if (median - rate <= SAMPLE_SPREAD_LIMIT) continue;
    throw new Error(
      `sample ${index + 1}/${perSample.length} read ${(rate * 100).toFixed(2)}% against a median of `
      + `${(median * 100).toFixed(2)}% over ${questions} questions: a pass that collapses is not a pass, `
      + 'and a reading that kept it would report a rate the model never produced',
    );
  }
}

/**
 * Run one graph.
 *
 * The pipeline is the product's: `createGraphAsk` over a `GraphDbPort` backed by the transport,
 * with the generator configured by name. Nothing here re-implements a prompt or a rewrite — an
 * arm that measured something other than what ships would be a benchmark of the benchmark.
 */
export async function runReal(options: RealOptions): Promise<RealReading> {
  const arm = options.arm ?? DEFAULT_ARM;
  const samples = options.samples ?? DEFAULT_SAMPLES;
  if (!Number.isInteger(samples) || samples < 1) throw new Error('samples must be a positive integer');
  const log = options.log ?? (() => undefined);
  const cases = casesForGraph(options.corpus, options.graph);
  if (cases.length === 0) throw new Error(`graph ${options.graph} has no questions in this corpus`);

  // The port the pipeline executes through, and the shim the value-owner probe reads through. Both
  // talk to the same store, which is the point: a rewrite that decided where a constant lives by
  // reading anything else would be reading our own fixture's source, not the graph's data.
  const run = async (statement: string): Promise<readonly { columns: readonly string[]; cells: readonly unknown[] }[]> =>
    options.transport.run(statement);
  const port = {
    name: options.graph,
    schema: options.schema,
    async cypher(statement: string) {
      return envelopeOf(asRunResult(await run(statement)));
    },
  };

  const armChoice = armOptionsOf(arm);
  const valueLimit = options.valueLimit ?? VALUE_SCAN_LIMIT;
  const valueOwners = armChoice.linkValues
    ? await valueOwnersOf(
      { run: async (statement: string) => asRunResult(await run(statement)) },
      options.schema,
      { limit: valueLimit },
    )
    : undefined;

  const wantsExamples = armUsesExemplars(arm);
  if (wantsExamples && options.exemplars === undefined) {
    throw new Error(`arm ${arm} needs an exemplar index; without one it is llm-link wearing another name`);
  }
  const shots = options.shots ?? DEFAULT_EXEMPLARS;
  // The masked arm is the one that may cross a schema boundary, and the mask is what makes it safe:
  // every label, type, property and literal in the example is renamed, so the block teaches the
  // construction without teaching names this graph does not have. Unmasked, a cross-schema example
  // is a word list from another database — the harm `eval/bird/mask.ts` was written to separate.
  // Both masked arms, because the mask is what makes a cross-schema example safe and the fit is a
  // separate rewrite: an arm that showed the block unmasked would be a different prompt under a
  // name that says it is the same one.
  const masks = armMasksExamples(arm);
  const retrieval = { crossSchema: masks };
  // The reach is computed before the first question, over the corpus, with no model call: an arm
  // whose retriever reaches none of these questions is `llm-link` with a longer prompt path, and the
  // reading it would produce is a reading of the wrong arm. The first dispatch of this one found
  // exactly that — the released split covers four graphs the test split does not — and its null had
  // to be diagnosed from a log line rather than from the artifact.
  let reach: { readonly questions: number; readonly withExamples: number } | undefined;
  if (wantsExamples) {
    const index = options.exemplars as ExemplarIndex;
    const reached = cases.filter((bench) => retrieve(index, options.graph, bench.question, shots, retrieval).length > 0).length;
    if (reached === 0) {
      const graphs = [...index.byGraph.keys()].sort().join(', ');
      throw new Error(
        `the exemplar index has no example for graph ${options.graph}, so every question would be asked `
          + `without one; the index covers ${graphs}`,
      );
    }
    reach = { questions: cases.length, withExamples: reached };
  }
  const delegate = options.provider === undefined ? undefined : createGraphLlmGenerator({
    provider: options.provider,
    prune: arm === 'llm-pruned',
    relationshipForm: 'ddl' as const,
    relationshipDirection: armChoice.relationshipDirection,
    projection: armChoice.projection,
    repair: armChoice.repair,
    trimIdentifiers: armChoice.trimIdentifiers,
    groupByNode: armChoice.groupByNode,
    listColumns: armChoice.listColumns,
    listTypes: armChoice.listTypes,
    resolveValues: armChoice.resolveValues,
    pathBlock: armChoice.pathBlock,
    ...(valueOwners === undefined ? {} : { valueOwners }),
    // Only the masked arm carries the sentence, because only it shows examples that are not from
    // this schema: the default heading claims "same schema", and a claim is not allowed to be false.
    ...(masks ? { exemplarNote: MASKED_CYPHER_PREAMBLE } : {}),
    ...(wantsExamples
      ? {
        exemplars: (question: string) => {
          const found = retrieve(options.exemplars as ExemplarIndex, options.graph, question, shots, retrieval);
          return masks ? maskExamples(found) : found;
        },
      }
      : {}),
  });
  const ask = createGraphAsk({
    ports: [port],
    ...(delegate === undefined ? {} : { delegate }),
    ...(delegate === undefined ? {} : { strategy: arm === 'rules-llm' ? ('rules-first' as const) : ('llm-first' as const) }),
    emptyRetry: armChoice.emptyRetry,
    arrowProbe: armChoice.arrowProbe,
  });

  let promptTokens = 0;
  let completionTokens = 0;
  let cachedPromptTokens = 0;
  let cacheReported = false;
  const passes = new Map<string, number>();
  const details = new Map<string, RealCaseDetail>();
  // The mechanisms that fired on this question, unioned across samples. Kept beside `details`
  // because a question that passed has no detail to hang them on, and its reach is exactly what a
  // paired reading needs to know.
  const fired = new Map<string, string[]>();
  // The statement of the first pass that produced one, which is what the product would have answered
  // with. Kept for every question, not only the ones that failed: a pass is a count, and a count has
  // no subgraph. A question whose first pass was refused is answered on a later pass, and recording
  // that one is the difference between a column that scores the question and a column that refuses
  // the whole run over it — `statementPass` keeps the difference visible.
  const answerStatement = new Map<string, { readonly statement: string; readonly pass: number }>();
  const exPerSample: number[] = [];
  // Questions whose answer never reached the provider. Not failures — absences — and the difference
  // is the whole reason the guard below exists.
  let unreachable = 0;
  let firstUnreachable: string | undefined;

  for (let sample = 1; sample <= samples; sample += 1) {
    let grew = 0;
    for (const bench of cases) {
      const outcome = await once(ask, bench, run);
      if (outcome.detail.errorCode === 'NL2C_E_LLM_UNAVAILABLE') {
        unreachable += 1;
        firstUnreachable ??= bench.qid;
      }
      if (outcome.usage !== undefined) {
        promptTokens += outcome.usage.promptTokens ?? 0;
        completionTokens += outcome.usage.completionTokens ?? 0;
        if (outcome.usage.cachedPromptTokens !== undefined) {
          cacheReported = true;
          cachedPromptTokens += outcome.usage.cachedPromptTokens;
        }
      }
      if (!answerStatement.has(bench.qid) && outcome.statement !== undefined) {
        answerStatement.set(bench.qid, { statement: outcome.statement, pass: sample });
      }
      if (outcome.detail.rewrites !== undefined) {
        const seen = fired.get(bench.qid) ?? [];
        for (const name of outcome.detail.rewrites) if (!seen.includes(name)) seen.push(name);
        fired.set(bench.qid, seen);
      }
      if (outcome.detail.outcome === 'passed') grew += 1;
      if (outcome.detail.outcome === 'passed') passes.set(bench.qid, (passes.get(bench.qid) ?? 0) + 1);
      // The *first* failure is the one worth reading: a later pass over the same question says what
      // the model did that time, not what is wrong with the pipeline. A pass is recorded only as a
      // count, never as a detail — the detail is rewritten below to agree with the majority verdict.
      if (outcome.detail.outcome !== 'passed' && !details.has(bench.qid)) {
        details.set(bench.qid, outcome.detail);
      }
    }
    exPerSample.push(grew / cases.length);
    log(`sample ${sample}/${samples}: ${grew}/${cases.length} = ${(grew / cases.length * 100).toFixed(2)}%`);
  }

  const majority = Math.floor(samples / 2) + 1;
  const shardCases: ShardCase[] = cases.map((bench) => ({
    qid: bench.qid,
    correct: (passes.get(bench.qid) ?? 0) >= majority,
  }));
  // One verdict per question, in both fields. The first dispatch of this runner wrote the majority
  // into `cases` and the first *event* into `details`, so a question that passed once in three read
  // `correct: false` beside `outcome: "passed"` — an artifact disagreeing with itself, which is the
  // one thing a reading must never do.
  const verdictOf = (bench: CypherBenchCase): RealCaseDetail => {
    const failure = details.get(bench.qid);
    const counted = passes.get(bench.qid) ?? 0;
    const mechanisms = fired.get(bench.qid);
    const firedNames = mechanisms === undefined ? {} : { rewrites: mechanisms };
    const answer = answerStatement.get(bench.qid);
    const firstPass = answer === undefined ? {} : { statement: answer.statement, statementPass: answer.pass };
    if (failure === undefined) {
      return {
        qid: bench.qid, passes: counted, outcome: 'passed', answerRows: bench.answer.length, ...firedNames, ...firstPass,
      };
    }
    if (counted < majority) return { ...failure, passes: counted, ...firstPass };
    // A question that passed by majority still has one failing sample on record. Its statement is
    // not this question's answer, and the answer's statement was never stored, so the failure is
    // filed under a name that says what it is rather than dropped: it is the only evidence left of
    // what the model wrote on a question the pipeline got right.
    const { query, predictedRows, errorCode, error } = failure;
    return {
      qid: failure.qid,
      passes: counted,
      outcome: 'passed',
      answerRows: failure.answerRows,
      ...firedNames,
      ...firstPass,
      firstFailure: { query, predictedRows, errorCode, error, rewrites: failure.rewrites },
    };
  };
  const totalPasses = shardCases.filter((item) => item.correct).length;
  const yuan = arm === 'rules' ? undefined : billOf(options.model ?? defaultLlmModel(), { promptTokens, completionTokens });
  assertSamplesHold(exPerSample, cases.length);
  assertProviderAnswered(unreachable, cases.length, firstUnreachable, options.graph);

  return {
    graph: options.graph,
    arm,
    ...(arm === 'rules' ? {} : { model: options.model ?? defaultLlmModel() }),
    ...(options.commit === undefined || options.commit === '' ? {} : { commit: options.commit }),
    samples,
    cases: shardCases,
    passes: totalPasses,
    ex: totalPasses / cases.length,
    exPerSample,
    details: cases.map(verdictOf),
    spend: {
      promptTokens,
      completionTokens,
      // Absent unless the endpoint reported a hit count: an endpoint that says nothing has not said
      // it cached nothing, and a recorded zero would be indistinguishable from a measured one.
      ...(cacheReported ? { cachedPromptTokens } : {}),
      ...(yuan === undefined ? {} : { yuan }),
    },
    ...(reach === undefined
      ? {}
      : { exemplars: { ...reach, perQuestion: shots, ...(masks ? { crossSchema: true } : {}) } }),
    ...(valueOwners === undefined
      ? {}
      : { valueLimit, cappedColumns: [...valueOwners.capped].sort() }),
  };
}

interface Once {
  readonly detail: RealCaseDetail;
  /** The statement this pass asked the store for, absent when the pipeline refused before writing one. */
  readonly statement?: string;
  readonly usage?: {
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly cachedPromptTokens?: number;
  };
}

async function once(
  ask: ReturnType<typeof createGraphAsk>,
  bench: CypherBenchCase,
  run: (statement: string) => Promise<readonly { readonly columns: readonly string[]; readonly cells: readonly unknown[] }[]>,
): Promise<Once> {
  const answer = await ask.ask(bench.question);
  const usage = answer.evidence.generation;
  if (answer.status !== 'OK') {
    return {
      detail: {
        qid: bench.qid,
        passes: 0,
        outcome: answer.errorCode === 'NL2C_E_ENGINE_FAILED' ? 'unexecutable' : 'rejected',
        ...(answer.query === undefined ? {} : { query: answer.query }),
        ...(answer.evidence.rewrites === undefined ? {} : { rewrites: answer.evidence.rewrites }),
        errorCode: answer.errorCode,
        // The refusal's own sentence. Twelve rejections with the same code and no reason are not a
        // diagnosis, they are a count: the mask arm's 28 `NL2C_E_INVALID_INPUT` turned out to be the
        // read-only guard refusing `CALL { … }`, and that was only findable by reading the queries,
        // not the artifact. The reason is the half of the record the runner was dropping.
        error: answer.text,
        answerRows: bench.answer.length,
      },
      ...(answer.query === undefined ? {} : { statement: answer.query }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  let predicted: readonly { readonly columns: readonly string[]; readonly cells: readonly unknown[] }[];
  try {
    predicted = await run(answer.query);
  } catch (error) {
    // The answer was `OK`, so the statement ran once. A second execution that fails is the store
    // disagreeing with itself; it is recorded as a failure with the reason, not thrown, because one
    // such question must not cost the other 2,347 their reading.
    return {
      detail: {
        qid: bench.qid,
        passes: 0,
        outcome: 'unexecutable',
        query: answer.query,
        ...(answer.evidence.rewrites === undefined ? {} : { rewrites: answer.evidence.rewrites }),
        error: (error as Error).message,
        answerRows: bench.answer.length,
      },
      statement: answer.query,
      ...(usage === undefined ? {} : { usage }),
    };
  }
  const cells = predicted.map((row) => row.cells);
  const verdict = rowsAgree(cells, bench.answer, { orderMatters: /order\s+by/i.test(bench.gold) });
  return {
    detail: {
      qid: bench.qid,
      passes: verdict.agree ? 1 : 0,
      outcome: verdict.agree ? 'passed' : 'failed',
      query: answer.query,
      ...(answer.evidence.rewrites === undefined ? {} : { rewrites: answer.evidence.rewrites }),
      answerRows: bench.answer.length,
      predictedRows: cells.length,
    },
    statement: answer.query,
    ...(usage === undefined ? {} : { usage }),
  };
}

/** Only used by the CLI: the graph's schema, as the release ships it. */
export function schemaOfRelease(text: string): GraphSchema {
  return graphSchemaOfBench(parseCypherBenchSchema(text));
}

export interface RealArgs {
  readonly graph: CypherBenchGraph;
  readonly arm: GraphBenchArm;
  readonly samples: number;
  readonly corpus: string;
  readonly schema: string;
  readonly out: string;
  /** The retrieved examples' corpus, and how many to show. Absent on every arm but one. */
  readonly train?: string;
  readonly exemplars?: number;
  /**
   * How wide the value index may be read. Absent means the product's own default, which the reading
   * then states — the flag exists so a dispatch can widen the evidence without editing a constant.
   */
  readonly valueLimit?: number;
}

export function parseArgs(argv: readonly string[]): RealArgs {
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const graph = get('--graph');
  if (graph === undefined || !(REAL_GRAPHS as readonly string[]).includes(graph)) {
    throw new Error(`--graph must be one of ${REAL_GRAPHS.join(', ')}`);
  }
  const arm = (get('--arm') ?? DEFAULT_ARM) as GraphBenchArm;
  if (!REAL_ARMS.includes(arm)) throw new Error(`--arm must be one of ${REAL_ARMS.join(', ')}`);
  const corpus = get('--corpus');
  const schema = get('--schema');
  const out = get('--out');
  if (corpus === undefined || schema === undefined || out === undefined) {
    throw new Error('--corpus, --schema and --out are required');
  }
  const train = get('--train');
  const exemplarsFlag = get('--exemplars');
  // The ledger's count, when this dispatch is measuring the ledger's arm. A caller who names the arm
  // explicitly but not the count asked for the product's configuration, which is the one the ledger
  // holds; a caller who names another exemplar arm has to say how many, because no reading of that
  // arm is in the ledger to inherit from.
  const inherited = arm === DEFAULT_ARM ? DEFAULT.shots : undefined;
  const exemplars = exemplarsFlag ?? (train === undefined ? undefined : inherited);
  // Both directions, because either one alone is a silent no-op: an index passed to an arm that
  // never reads it is a corpus nobody used, and an arm that promises examples without an index
  // would run as `llm-link` under a name that says otherwise.
  if (armUsesExemplars(arm) && train === undefined) {
    throw new Error(
      `--arm ${arm} needs --train: the examples come from the released training split, which `
      + '`node eval/graph/cypherbench-fetch.mjs --dir /tmp/cb --train` fetches',
    );
  }
  if (!armUsesExemplars(arm) && (train !== undefined || exemplarsFlag !== undefined)) {
    throw new Error(`--train/--exemplars belong to the exemplar arm, not to ${arm}`);
  }
  if (train !== undefined && exemplars === undefined) {
    throw new Error('--train needs --exemplars <k>: how many examples to show is part of the coordinate');
  }
  if (exemplars !== undefined && !Number.isInteger(Number(exemplars))) {
    // A fractional count would reach `retrieve` and be sliced to an integer by accident, which is a
    // prompt nobody declared.
    throw new Error(`--exemplars must be a whole number of examples, not ${exemplars}`);
  }
  const valueLimit = get('--value-limit');
  if (valueLimit !== undefined && !(Number.isInteger(Number(valueLimit)) && Number(valueLimit) > 0)) {
    // A width of zero or a fraction is not a narrower index, it is an index that marks every column
    // capped — the armour that turns the rewrites off while the reading still looks like a reading.
    throw new Error(`--value-limit must be a positive whole number of values, not ${valueLimit}`);
  }
  return {
    graph: graph as CypherBenchGraph,
    arm,
    samples: Number(get('--samples') ?? DEFAULT_SAMPLES),
    corpus,
    schema,
    out,
    ...(train === undefined ? {} : { train }),
    ...(exemplars === undefined ? {} : { exemplars: Number(exemplars) }),
    ...(valueLimit === undefined ? {} : { valueLimit: Number(valueLimit) }),
  };
}

/**
 * The CLI.
 *
 * `--samples` is part of the coordinate, so a shard written without one could not be merged with a
 * shard written with one — which is the failure `shard.ts` reports rather than averages.
 */
export interface RealDeps {
  readonly transport?: RealTransport;
  readonly provider?: LlmProvider;
  readonly log?: (line: string) => void;
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: RealDeps = {},
): Promise<number> {
  const args = parseArgs(argv);
  const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
  const schema = schemaOfRelease(readFileSync(args.schema, 'utf8'));
  let transport = deps.transport;
  if (transport === undefined) {
    const { createNeo4jClient } = await import('./neo4j.js');
    const password = env.NEO4J_PASSWORD;
    if (password === undefined || password === '') throw new Error('NEO4J_PASSWORD is required');
    transport = createNeo4jClient({
      url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
      user: env.NEO4J_USER ?? 'neo4j',
      password,
    });
  }
  const provider = deps.provider ?? (args.arm === 'rules' ? undefined : providerOf(args.arm, env, llmTargetFromEnv(env).model));
  // Loaded here rather than inside `runReal` so a malformed split fails before a store is queried or
  // a single token is spent: the file is 45.6 MB of somebody else's data, and the only cheap moment
  // to find out it is not the shape this reader expects is before the first question.
  const exemplars = args.train === undefined ? undefined : loadTrain(args.train);
  const reading = await runReal({
    graph: args.graph,
    arm: args.arm,
    samples: args.samples,
    corpus,
    schema,
    transport,
    ...(provider === undefined ? {} : { provider }),
    ...(exemplars === undefined ? {} : { exemplars }),
    ...(args.exemplars === undefined ? {} : { shots: args.exemplars }),
    ...(args.valueLimit === undefined ? {} : { valueLimit: args.valueLimit }),
    model: llmTargetFromEnv(env).model,
    ...(env.GITHUB_SHA === undefined || env.GITHUB_SHA === '' ? {} : { commit: env.GITHUB_SHA }),
    log: deps.log ?? ((line: string) => console.log(line)),
  });
  if (exemplars !== undefined) for (const line of describeIndex(exemplars)) console.log(line);
  writeFileSync(args.out, `${JSON.stringify(reading, null, 2)}\n`);
  console.log(`${args.graph}: ${reading.passes}/${reading.cases.length} = ${(reading.ex * 100).toFixed(2)}% EX (arm ${reading.arm}, ${reading.samples} samples)`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
