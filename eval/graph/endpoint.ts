/**
 * The fixture's corpus, measured on a real Neo4j, and compared with the store this repository scores on.
 *
 * ## The question this exists to answer
 *
 * Every Cypher reading in this repository is taken on an engine vendored into `eval/graph/store.ts` —
 * a reduced interpreter that answers the corpus. It was written because a released graph is 6.5 MB
 * to 700 MB per shard and a CI job cannot carry seven of them, and it is the right trade. What it
 * cannot say on its own is whether its answers are *Cypher's* answers: a pattern it accepts and Neo4j
 * rejects would make an arm look better here than on any leaderboard, and no reading in the tree
 * would show it.
 *
 * So this instrument does one thing: it loads the same fixture into a real server, asks the same
 * questions of the same arm through the same pipeline, and reports whether the two verdicts agree
 * case for case. Agreement is not a score — it is the licence to believe the others.
 *
 * ## What it is not
 *
 * It is not a leaderboard reading. The corpus is twenty questions over a fixture the size of a
 * paragraph, not CypherBench's 2,348 over seven released graphs; `graph-real.yml` is the instrument
 * for that, and this one would be a cheaper number wearing its name. It is also not a check on the
 * *model*: a model arm is asked once and its answer is executed on both stores, so what the two
 * columns compare is the **engine**, not two samples of one generator. `--arm rules` names no
 * endpoint and costs nothing; `--arm llm-link` costs one call per question and states the model in
 * the artifact, because "20/20 with a model" without the model named is a sentence nobody can
 * reproduce.
 *
 * ## The three facts it produces
 *
 * 1. **The load.** Every entity and relationship the fixture declares arrives, and the count is
 *    printed: a fixture that silently loses an edge would make a question answerable here and
 *    unanswerable there, and `MATCH` on a missing endpoint creates nothing without failing.
 * 2. **The golds.** Every question's human statement, run on both stores, with the row count it
 *    returned on each. This is the first comparison because a store that answers nothing agrees with
 *    itself: gold zero, answer zero, `agrees` true. A non-empty difference list here means the server
 *    does not hold the fixture, and then the third fact licenses nothing whatever it says.
 * 3. **Agreement.** Per case: the same verdict (`passed`, `wrong`, `rejected`, `unexecutable`) on
 *    both stores. A difference is the useful output, and it names the case and both verdicts, because
 *    a count of 19 of 20 would not say which of the twenty to look at.
 *
 *   pnpm tsx eval/graph/endpoint.ts                       # needs a Neo4j on 127.0.0.1:7474
 *   node --import tsx eval/graph/endpoint.ts --arm=llm-link --out eval/out/endpoint-cypher.json
 */
import { llmTargetFromEnv } from '../providers.js';
import { writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { envelopeOf } from '@agentix-e/nl2charts-node/graph';
import type { ResultEnvelope } from '@agentix-e/nl2charts-spec';
import type { LlmProvider } from '@agentix-e/nl2charts-ai/llm';
import type { SimpleKg } from './cypherbench.js';
import { GRAPH_BENCH_CASES } from './corpus.js';
import type { GraphBenchCase } from './corpus.js';
import { LDBC_FIXTURE } from './fixture.js';
import { planLoad } from './load.js';
import type { LoadPlan } from './load.js';
import { createNeo4jClient } from './neo4j.js';
import type { Neo4jClient, Neo4jRow } from './neo4j.js';
import { agrees, openSuite } from './run.js';
import type { GraphBenchArm } from './run.js';
import { providerOf } from './run.js';
import { askForArm } from './run.js';
import { asRunResult } from './real.js';
import { runIfEntry } from './entry.js';

/** A store that answers statements in the shape the pipeline's port contract takes. */
export interface Store {
  run(statement: string, params?: Readonly<Record<string, unknown>>): Promise<Neo4jRow[]>;
}

/**
 * The fixture as a `SimpleKg`, so the loader that writes released graphs can write this one.
 *
 * The identifier the corpus addresses rows by is `pid`, and it rides along in `properties`; `eid`
 * is the loader's own key and becomes `n.id`. Both are needed: the constraint that makes a reload
 * idempotent is on `id`, and every gold statement names `pid`.
 */
export function kgOf(fixture: typeof LDBC_FIXTURE): SimpleKg {
  return {
    entities: fixture.nodes.map((node) => ({
      eid: node.id,
      label: node.labels[0] as string,
      properties: node.props as Record<string, unknown>,
    })),
    relations: fixture.edges.map((edge, index) => ({
      rid: `r${String(index)}`,
      label: edge.type,
      subj_id: edge.from,
      obj_id: edge.to,
      properties: edge.props as Record<string, unknown>,
    })),
  };
}

/** What the load wrote, and what it would have written twice. */
export interface LoadReport {
  readonly constraints: number;
  readonly nodes: number;
  readonly edges: number;
  readonly skipped: number;
  /** Entity count the store reports afterwards, which is the only proof the rows arrived. */
  readonly stored: number;
}

/**
 * Write the fixture into a store that already exists.
 *
 * Two decisions, both about repeatability. The store is emptied first, because a second dispatch
 * against a container that was not recreated would otherwise measure a graph with every row twice —
 * and a count that doubled is a wrong answer that no exit code shows. The batch count is not
 * configurable here: `planLoad` already batches, and a caller who could re-batch could make two
 * dispatches disagree about what "one load" means.
 */
export async function loadInto(store: Store, plan: LoadPlan, log: (line: string) => void = () => undefined): Promise<LoadReport> {
  await store.run('MATCH (n) DETACH DELETE n');
  for (const statement of plan.constraints) await store.run(statement);
  for (const statement of [...plan.nodes, ...plan.edges]) await store.run(statement.statement, statement.params);
  const rows = await store.run('MATCH (n) RETURN count(n) AS nodes');
  const stored = Number(rows[0]?.cells[0] ?? 0);
  const report = {
    constraints: plan.constraints.length,
    nodes: plan.nodes.length,
    edges: plan.edges.length,
    skipped: plan.skipped.edges,
    stored,
  };
  log(`loaded ${String(stored)} nodes in ${String(report.nodes)} statement(s), ${String(report.edges)} edge batch(es), skipped ${String(report.skipped)}`);
  return report;
}

/** What the arm said, before either store has been asked to execute it. */
export interface Answer {
  readonly status: string;
  readonly query?: string;
  readonly errorCode?: string;
}

/** The narrowest a caller has to be to be asked: one method, returning what the arms return. */
export interface Askable {
  ask(question: string): Promise<{ status: string; query?: string; errorCode?: string }>;
}

/** Ask one question of one arm. Called once per case, never once per store. */
export async function askOnce(bench: GraphBenchCase, ask: Askable): Promise<Answer> {
  const answer = await ask.ask(bench.question);
  return {
    status: answer.status,
    ...(answer.query === undefined ? {} : { query: answer.query }),
    ...(answer.errorCode === undefined ? {} : { errorCode: answer.errorCode }),
  };
}

/**
 * Score one answer on one store: run the gold, run what the arm wrote, compare.
 *
 * Apart from `askOnce` on purpose. An arm that generates is stochastic, so asking twice and
 * comparing the verdicts would compare the engine *and* two samples of one generator — and a
 * difference would then be attributable to neither. The instrument asks once and executes the same
 * statement on both stores; this function is the half that knows nothing about generation.
 */
export async function judge(
  bench: GraphBenchCase,
  answer: Answer,
  run: (statement: string) => Promise<ResultEnvelope>,
): Promise<EndpointCase> {
  const gold = await run(bench.gold);
  if (answer.status !== 'OK' || answer.query === undefined) {
    return {
      id: bench.id,
      // A statement the store refused is a fact about the answer; a question the generator declined
      // is a fact about the corpus. They are kept apart here for the same reason `run.ts` keeps them
      // apart: folding them would let a store that rejects everything read as a generator that
      // declined everything.
      outcome: answer.errorCode === 'NL2C_E_ENGINE_FAILED' ? 'unexecutable' : 'rejected',
      goldRows: gold.rows.length,
      answerRows: 0,
      ...(answer.query === undefined ? {} : { query: answer.query }),
      ...(answer.errorCode === undefined ? {} : { errorCode: answer.errorCode }),
    };
  }
  const predicted = await run(answer.query);
  return {
    id: bench.id,
    outcome: agrees(bench, gold, predicted) ? 'passed' : 'wrong',
    goldRows: gold.rows.length,
    answerRows: predicted.rows.length,
    query: answer.query,
  };
}

/** One case's outcome on one store. `wrong` is an answer that ran and disagreed with the gold. */
export const ENDPOINT_OUTCOMES = ['passed', 'wrong', 'rejected', 'unexecutable'] as const;
export type EndpointOutcome = (typeof ENDPOINT_OUTCOMES)[number];

export interface EndpointCase {
  readonly id: string;
  readonly outcome: EndpointOutcome;
  readonly goldRows: number;
  readonly answerRows: number;
  readonly query?: string;
  readonly errorCode?: string;
}

/** Ask a case once and score the answer on one store: the two halves, for a single-store caller. */
export async function verdictOf(
  bench: GraphBenchCase,
  ask: Askable,
  run: (statement: string) => Promise<ResultEnvelope>,
): Promise<EndpointCase> {
  return judge(bench, await askOnce(bench, ask), run);
}

/** Whether the two stores hold the same fixture, case by case, judged by the gold's own row count. */
export interface GoldMismatch {
  readonly id: string;
  /** Rows the human statement returned here. `-1` means the case was not asked on this side. */
  readonly memory: number;
  readonly real: number;
}

export interface GoldAgreement {
  readonly identical: number;
  readonly total: number;
  readonly differences: readonly GoldMismatch[];
}

/**
 * The first of the two comparisons: does the server answer what the vendored store answers?
 *
 * Separate from the verdict comparison because a store that answers nothing *agrees* with itself:
 * nineteen of this corpus's questions have a gold that returns rows, but a dead store returns zero
 * for the gold and zero for the answer, and `agrees` — which compares rows — calls that a pass. That
 * was, until this function existed, an accident of the instrument asking the *store* to execute its
 * own answers; the count below is the check that does not depend on the arm at all. A non-empty
 * `differences` here means the reading licenses nothing, whatever `agreement` says.
 */
export function compareGolds(
  memory: readonly EndpointCase[],
  real: readonly EndpointCase[],
): GoldAgreement {
  const byId = new Map(real.map((entry) => [entry.id, entry.goldRows]));
  const differences: GoldMismatch[] = [];
  for (const entry of memory) {
    const other = byId.get(entry.id) ?? -1;
    if (other !== entry.goldRows) differences.push({ id: entry.id, memory: entry.goldRows, real: other });
  }
  for (const entry of real) {
    if (!memory.some((candidate) => candidate.id === entry.id)) {
      differences.push({ id: entry.id, memory: -1, real: entry.goldRows });
    }
  }
  // `total` is what the left side asked, and a case only the right side asked is a difference that
  // does not shrink it: the count of identical cases is the cases both were asked minus the ones
  // they answered differently.
  const contradicted = differences.filter((entry) => entry.memory !== -1).length;
  return { identical: memory.length - contradicted, total: memory.length, differences };
}

/** Whether two runs of one arm said the same thing, and where they did not. */
export interface Agreement {
  readonly identical: number;
  readonly total: number;
  readonly differences: readonly { readonly id: string; readonly left: string; readonly right: string }[];
}

export function compareOutcomes<T extends { readonly id: string; readonly outcome: string }>(
  left: readonly T[],
  right: readonly T[],
): Agreement {
  const byId = new Map(right.map((entry) => [entry.id, entry.outcome]));
  const differences: { id: string; left: string; right: string }[] = [];
  for (const entry of left) {
    const other = byId.get(entry.id);
    if (other !== entry.outcome) {
      differences.push({ id: entry.id, left: entry.outcome, right: other ?? 'absent' });
    }
  }
  // A case only one side asked is a difference too: comparing 19 with 20 and reporting 19 identical
  // would call a missing question agreement.
  for (const entry of right) {
    if (!left.some((candidate) => candidate.id === entry.id)) {
      differences.push({ id: entry.id, left: 'absent', right: entry.outcome });
    }
  }
  return { identical: left.length - differences.filter((entry) => entry.left !== 'absent').length, total: left.length, differences };
}

/** The whole reading: what was loaded, what each store said, and whether the two agree. */
export interface EndpointReading {
  readonly corpus: string;
  readonly arm: GraphBenchArm;
  readonly model?: string;
  readonly load: LoadReport;
  readonly memory: readonly EndpointCase[];
  readonly real: readonly EndpointCase[];
  /** Does the server reproduce the golds the vendored store reproduces? Asked before believing anything. */
  readonly gold: GoldAgreement;
  readonly agreement: Agreement;
  readonly store: string;
}

/** How many cases each side passed. A count, not a score: the fixture is twenty questions. */
export function passedCount(cases: readonly EndpointCase[]): number {
  return cases.filter((entry) => entry.outcome === 'passed').length;
}

/**
 * Ask the same arm of two stores.
 *
 * The memory side is measured first and through `run.ts`'s own suite, so the comparison is against
 * the number the repository actually reports rather than against a second copy of it. The real side
 * gets the schema from that same suite: one schema, two transports, which is the only way a
 * difference can be attributed to the engine.
 *
 * The arm is built once, over the memory port, and the *same* answer is then executed on both
 * stores. That is the whole construction: a generator asked twice would make a difference
 * attributable to sampling as easily as to the endpoint, and a replication of the arm's own options
 * here would be a second prompt wearing the first one's name.
 */
export async function measure(options: {
  readonly store: Store;
  readonly cases?: readonly GraphBenchCase[];
  readonly arm?: GraphBenchArm;
  readonly provider?: LlmProvider;
  readonly log?: (line: string) => void;
}): Promise<{ memory: readonly EndpointCase[]; real: readonly EndpointCase[]; gold: GoldAgreement; agreement: Agreement }> {
  const log = options.log ?? (() => undefined);
  const arm = options.arm ?? 'rules';
  const cases = options.cases ?? GRAPH_BENCH_CASES;
  const suite = await openSuite('cypher');
  const runMemory = async (statement: string): Promise<ResultEnvelope> => envelopeOf(await suite.engine.run(statement));
  const runReal = async (statement: string): Promise<ResultEnvelope> => envelopeOf(asRunResult(await options.store.run(statement)));
  const ask = await askForArm({
    arm,
    open: suite,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
  });
  const memory: EndpointCase[] = [];
  const real: EndpointCase[] = [];
  for (const bench of cases) {
    const answer = await askOnce(bench, ask);
    memory.push(await judge(bench, answer, runMemory));
    real.push(await judge(bench, answer, runReal));
  }
  const gold = compareGolds(memory, real);
  const agreement = compareOutcomes(memory, real);
  log(`gold: ${String(gold.identical)} of ${String(gold.total)} cases return the same rows`);
  log(`verdicts: ${String(agreement.identical)} of ${String(agreement.total)} identical`);
  return { memory, real, gold, agreement };
}

/** Everything, over a store that is already running. */
export async function runEndpoint(options: {
  readonly url: string;
  readonly user: string;
  readonly password: string;
  readonly client?: Neo4jClient;
  readonly cases?: readonly GraphBenchCase[];
  readonly arm?: GraphBenchArm;
  readonly provider?: LlmProvider;
  readonly model?: string;
  readonly log?: (line: string) => void;
}): Promise<EndpointReading> {
  const log = options.log ?? (() => undefined);
  const arm = options.arm ?? 'rules';
  const client = options.client
    ?? createNeo4jClient({ url: options.url, user: options.user, password: options.password });
  const plan = planLoad(kgOf(LDBC_FIXTURE));
  const load = await loadInto(client, plan, log);
  const { memory, real, gold, agreement } = await measure({
    store: client,
    cases: options.cases,
    arm,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    log,
  });
  return {
    corpus: 'ldbc / 20 questions',
    arm,
    ...(arm === 'rules' || options.model === undefined ? {} : { model: options.model }),
    load,
    memory,
    real,
    gold,
    agreement,
    store: options.url,
  };
}

/**
 * What the artifact is, in one sentence.
 *
 * Written into the file because an artifact that carries only numbers gets read as a score: this one
 * compares two stores on twenty questions over a paragraph-sized fixture. A reader who mistakes it
 * for a leaderboard row would be reading 20/20 as accuracy, which it has never been. The arm is
 * named in the sentence because a model arm's 20/20 and the rule table's 20/20 are two different
 * claims, and an artifact that did not say which one it held would be quoted as either.
 */
export function endpointNote(arm: GraphBenchArm, model?: string): string {
  const who = arm === 'rules' ? 'the rule table' : `the \`${arm}\` arm${model === undefined ? '' : ` (${model})`}`;
  return `instrument self-test, not a board reading: ${who} over the LDBC fixture on two stores, `
    + 'asked once and executed on both, compared case by case. A difference is a finding about the '
    + 'vendored store; a match is the licence to trust the readings taken on it.';
}

/** What a dispatch can inject: a client, a provider, and where the log goes. */
export interface EndpointDeps {
  readonly client?: Neo4jClient;
  readonly provider?: LlmProvider;
  readonly log?: (line: string) => void;
}

/**
 * The arms this instrument accepts. `rules` is the cheap one; every other name needs a key.
 *
 * Five names, and the last one is the arm `default-arm.json` promotes: `llm-link` is the arm the
 * endpoint was first measured with, `-resolve` adds the literal fit, `-resolve-retry` adds the second
 * turn after an empty answer, and `-resolve-retry-arrow` adds the asker's deterministic arrow probe
 * before that turn. The gaps between them are what distinguish "the endpoint agrees with the
 * interpreter" from "the arm a user runs agrees with the interpreter" — and each gap is the one this
 * repository had a reason to suspect: the empty answer is what moved a question in the previous
 * reading, and the probe is what moved it in the next. A licence for one arm is not a licence for the
 * next, which is why each is a name rather than a flag.
 */
export const ENDPOINT_ARMS = [
  'rules',
  'llm-link',
  'llm-link-exemplar-mask-resolve',
  'llm-link-exemplar-mask-resolve-retry',
  'llm-link-exemplar-mask-resolve-retry-arrow',
  'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
] as const;
export type EndpointArm = (typeof ENDPOINT_ARMS)[number];

export function asEndpointArm(value: string | undefined): EndpointArm {
  if (value === undefined) return 'rules';
  const match = ENDPOINT_ARMS.find((arm) => arm === value);
  if (match === undefined) {
    throw new Error(`--arm must be one of ${ENDPOINT_ARMS.join(', ')}; got "${value}"`);
  }
  return match;
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: EndpointDeps = {},
): Promise<number> {
  const out = argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length);
  const arm = asEndpointArm(argv.find((arg) => arg.startsWith('--arm='))?.slice('--arm='.length));
  const password = env.NEO4J_PASSWORD;
  if (password === undefined || password === '') throw new Error('NEO4J_PASSWORD is required: this instrument loads a store');
  const model = llmTargetFromEnv(env).model;
  // The arm names its provider; `rules` names none. Building it here rather than inside `measure`
  // is what makes a dispatch without a key fail at minute one with the variable's name, instead of
  // after the graph loaded.
  const provider = deps.provider ?? (arm === 'rules' ? undefined : providerOf(arm, env, model));
  const reading = await runEndpoint({
    url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
    user: env.NEO4J_USER ?? 'neo4j',
    password,
    arm,
    ...(provider === undefined ? {} : { provider }),
    ...(arm === 'rules' ? {} : { model }),
    ...(deps.client === undefined ? {} : { client: deps.client }),
    log: deps.log ?? ((line) => console.log(line)),
  });
  for (const difference of reading.gold.differences) {
    console.log(`  gold ${difference.id}: memory ${String(difference.memory)} row(s), neo4j ${String(difference.real)}`);
  }
  for (const difference of reading.agreement.differences) {
    console.log(`  ${difference.id}: memory ${difference.left}, neo4j ${difference.right}`);
  }
  console.log(`  ${reading.arm}: memory ${String(passedCount(reading.memory))}/${String(reading.memory.length)}, `
    + `neo4j ${String(passedCount(reading.real))}/${String(reading.real.length)} (a count, not a score)`);
  if (out !== undefined) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ note: endpointNote(reading.arm, reading.model), ...reading }, null, 1)}\n`);
    console.log(`wrote ${out}`);
  }
  // A difference is not a failure of the run — it is the reading. The exit code says whether the
  // instrument worked: a store that answered nothing is a broken dispatch, and a difference is a
  // finding somebody has to look at, which a non-zero exit would hide behind "flaky".
  return reading.load.stored === 0 ? 1 : 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
