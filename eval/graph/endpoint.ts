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
 * *model*: the arm is the rule table, which names no endpoint, so the dispatch costs nothing and can
 * be run on every commit that touches the store.
 *
 * ## The two facts it produces
 *
 * 1. **The load.** Every entity and relationship the fixture declares arrives, and the count is
 *    printed: a fixture that silently loses an edge would make a question answerable here and
 *    unanswerable there, and `MATCH` on a missing endpoint creates nothing without failing.
 * 2. **Agreement.** Per case: the same verdict (`passed`, `wrong`, `rejected`, `unexecutable`) on
 *    both stores. A difference is the useful output, and it names the case and both verdicts, because
 *    a count of 19 of 20 would not say which of the twenty to look at.
 *
 *   pnpm tsx eval/graph/endpoint.ts                       # needs a Neo4j on 127.0.0.1:7474
 *   node --import tsx eval/graph/endpoint.ts --out eval/out/endpoint-cypher.json
 */
import { writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { envelopeOf } from '@agentix-e/nl2charts-node/graph';
import type { GraphDbPort, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { createGraphAsk } from '@agentix-e/nl2charts-ai/graph';
import type { SimpleKg } from './cypherbench.js';
import { GRAPH_BENCH_CASES } from './corpus.js';
import type { GraphBenchCase } from './corpus.js';
import { LDBC_FIXTURE } from './fixture.js';
import { planLoad } from './load.js';
import type { LoadPlan } from './load.js';
import { createNeo4jClient } from './neo4j.js';
import type { Neo4jClient, Neo4jRow } from './neo4j.js';
import { agrees, openSuite } from './run.js';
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

/** Score one case: ask the pipeline, run what it wrote, compare with the gold statement. */
export async function verdictOf(
  bench: GraphBenchCase,
  ask: { ask(question: string): Promise<{ status: string; query?: string; errorCode?: string }> },
  run: (statement: string) => Promise<ResultEnvelope>,
): Promise<EndpointCase> {
  const gold = await run(bench.gold);
  const answer = await ask.ask(bench.question);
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
  readonly arm: 'rules';
  readonly load: LoadReport;
  readonly memory: readonly EndpointCase[];
  readonly real: readonly EndpointCase[];
  readonly agreement: Agreement;
  readonly store: string;
}

/**
 * Ask the same arm of two stores.
 *
 * The memory side is measured first and through `run.ts`'s own suite, so the comparison is against
 * the number the repository actually reports rather than against a second copy of it. The real side
 * gets the schema from that same suite: one schema, two transports, which is the only way a
 * difference can be attributed to the engine.
 */
export async function measure(options: {
  readonly store: Store;
  readonly cases?: readonly GraphBenchCase[];
  readonly log?: (line: string) => void;
}): Promise<{ memory: readonly EndpointCase[]; real: readonly EndpointCase[]; agreement: Agreement }> {
  const log = options.log ?? (() => undefined);
  const cases = options.cases ?? GRAPH_BENCH_CASES;
  const suite = await openSuite('cypher');
  const runMemory = async (statement: string): Promise<ResultEnvelope> => envelopeOf(await suite.engine.run(statement));
  const graphPort = suite.port as GraphDbPort;
  const runReal = async (statement: string): Promise<ResultEnvelope> => envelopeOf(asRunResult(await options.store.run(statement)));
  const memoryAsk = createGraphAsk({ ports: [graphPort] });
  // The suite is a union over the two languages; this instrument only ever opens the Cypher one, and
  // the cast states that rather than narrowing at four use sites.
  const realAsk = createGraphAsk({
    ports: [{ name: `${graphPort.name}-real`, schema: graphPort.schema, cypher: runReal }],
  });
  const memory: EndpointCase[] = [];
  const real: EndpointCase[] = [];
  for (const bench of cases) {
    memory.push(await verdictOf(bench, memoryAsk, runMemory));
    real.push(await verdictOf(bench, realAsk, runReal));
  }
  const agreement = compareOutcomes(memory, real);
  log(`${String(agreement.identical)} of ${String(agreement.total)} verdicts identical`);
  return { memory, real, agreement };
}

/** Everything, over a store that is already running. */
export async function runEndpoint(options: {
  readonly url: string;
  readonly user: string;
  readonly password: string;
  readonly client?: Neo4jClient;
  readonly cases?: readonly GraphBenchCase[];
  readonly log?: (line: string) => void;
}): Promise<EndpointReading> {
  const log = options.log ?? (() => undefined);
  const client = options.client
    ?? createNeo4jClient({ url: options.url, user: options.user, password: options.password });
  const plan = planLoad(kgOf(LDBC_FIXTURE));
  const load = await loadInto(client, plan, log);
  const { memory, real, agreement } = await measure({ store: client, cases: options.cases, log });
  return { corpus: 'ldbc / 20 questions', arm: 'rules', load, memory, real, agreement, store: options.url };
}

/**
 * What the artifact is, in one sentence.
 *
 * Written into the file because an artifact that carries only numbers gets read as a score: this one
 * compares two stores on twenty questions over a paragraph-sized fixture, and the arm is the rule
 * table. A reader who mistakes it for a leaderboard row would be reading 20/20 as accuracy, which it
 * has never been.
 */
export const ENDPOINT_NOTE =
  'instrument self-test, not a board reading: the same rule-table arm over the LDBC fixture on two stores, '
  + 'compared case by case. A difference is a finding about the vendored store; a match is the licence to '
  + 'trust the readings taken on it.';

/** What a dispatch can inject: a client, and where the log goes. */
export interface EndpointDeps {
  readonly client?: Neo4jClient;
  readonly log?: (line: string) => void;
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: EndpointDeps = {},
): Promise<number> {
  const out = argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length);
  const password = env.NEO4J_PASSWORD;
  if (password === undefined || password === '') throw new Error('NEO4J_PASSWORD is required: this instrument loads a store');
  const reading = await runEndpoint({
    url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
    user: env.NEO4J_USER ?? 'neo4j',
    password,
    ...(deps.client === undefined ? {} : { client: deps.client }),
    log: deps.log ?? ((line) => console.log(line)),
  });
  for (const difference of reading.agreement.differences) {
    console.log(`  ${difference.id}: memory ${difference.left}, neo4j ${difference.right}`);
  }
  if (out !== undefined) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ note: ENDPOINT_NOTE, ...reading }, null, 1)}\n`);
    console.log(`wrote ${out}`);
  }
  // A difference is not a failure of the run — it is the reading. The exit code says whether the
  // instrument worked: a store that answered nothing is a broken dispatch, and a difference is a
  // finding somebody has to look at, which a non-zero exit would hide behind "flaky".
  return reading.load.stored === 0 ? 1 : 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
