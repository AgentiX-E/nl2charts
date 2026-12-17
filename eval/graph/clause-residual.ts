/**
 * The CypherBench residual after the deterministic clause normaliser shipped.
 *
 * Round 390 promoted `cypher-clause-normaliser`: the seven closed-form rewrites won 44 questions
 * and lost 5 on the frozen 2,348-question reading (net +39, exact McNemar p = 7.597e-9), moving
 * the shipped arm to 2,017/2,348 = 85.90% EX with zero model calls. The failure set changed shape,
 * so the round-388 census is stale. This tool recounts the residual against the *post-normaliser*
 * statements and verdicts with the same `residualOf` classification, schemas and zero-call
 * ceilings, without a store call and without a model call:
 *
 * - the seven per-graph replay readings (`eval/graph/clause-replay.ts`) supply the after outcome
 *   for every question;
 * - the promoted normaliser is re-applied to the frozen statement to recover the exact text that
 *   produced that outcome (a question the rewrite does not touch keeps its recorded statement);
 * - `residual-ceiling.ts`'s own census and candidate ceilings price the next mechanism, with the
 *   already-closed levers labelled so they cannot be re-dispatched.
 *
 * A candidate clears the bar only when its ceiling is at least 24 net wins and it is not a lever
 * already retired in `eval/baseline/closed-levers.json`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCorpus } from './cypherbench.js';
import { vocabularyOf } from './clause-ceiling.js';
import { applyClauseRewrites } from './clause-rewrite.js';
import type { ReplayReading } from './clause-replay.js';
import { runIfEntry } from './entry.js';
import { PATH_CAP, twoHopPaths } from './path-gap.js';
import type { TwoHopPath } from './path-gap.js';
import { BAR_NET_WINS, censusOf, ceilingsOf, triggerCensus } from './residual-ceiling.js';
import type { CandidateCeiling, Census, GraphCensus, PathTrigger, ShardDetail, SubShapeCounts, Verdict } from './residual-ceiling.js';
import { RESIDUAL_KINDS } from './residual.js';
import type { ResidualKind } from './residual.js';
import { graphSchemaOfBench, parseCypherBenchSchema } from './schema.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default cache holding the corpus, the seven schemas and the seven reading shards. */
export const DEFAULT_CACHE = resolve(ROOT, 'eval/.cache/cypherbench');

/** The graphs the released test set covers, in the order the corpus spells them. */
export const RESIDUAL_GRAPHS = CYPHERBENCH_GRAPHS;

/** Levers already retired in closed-levers; a candidate carrying one is not re-dispatchable. */
export const CLOSED_LEVER_OF: Readonly<Record<string, string>> = {
  'question-conditioned-path-block': 'two-hop-path-block',
  'statement-recovery': 'error-rewrite',
};

/** A priced candidate, annotated with the closed lever when it is one. */
export interface ResidualCandidate extends CandidateCeiling {
  readonly closedLever?: string;
}

/** The zero-call census after the promoted clause normaliser. */
export interface PostClauseReport {
  readonly parent: string;
  readonly questions: number;
  readonly before: number;
  readonly after: number;
  readonly failures: number;
  readonly graphs: Readonly<Record<string, GraphCensus>>;
  readonly kinds: Readonly<Record<ResidualKind, number>>;
  readonly subShapes: SubShapeCounts;
  readonly pathTrigger: PathTrigger;
  readonly candidates: readonly ResidualCandidate[];
  readonly verdict: Verdict;
}

/** All seven graphs, each with one replay reading and the matching frozen statements. */
export interface ReplayInputs {
  readonly cacheDir: string;
  readonly replays: readonly ReplayReading[];
}

/**
 * Whether exactly one open candidate clears the bar.
 *
 * Closed levers keep their ceiling in the report — the count is a fact about the residual — but
 * they cannot be the candidate a round pre-registers.
 */
export function openVerdictOf(candidates: readonly ResidualCandidate[]): Verdict {
  const clearing = candidates.filter((one) => one.clearsBar && one.closedLever === undefined);
  if (clearing.length === 1) {
    const chosen = clearing[0] as ResidualCandidate;
    return {
      action: 'preregister',
      candidate: chosen.id,
      reason: `Only ${chosen.id} has a zero-call ceiling of ${String(chosen.ceiling)} against the ${String(BAR_NET_WINS)}-net-win bar.`,
    };
  }
  if (clearing.length > 1) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `More than one open candidate clears the bar (${clearing.map((one) => one.id).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  const closedClearing = candidates.filter((one) => one.clearsBar && one.closedLever !== undefined);
  if (closedClearing.length > 0) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `Only closed levers clear the ${String(BAR_NET_WINS)}-net-win bar (${closedClearing.map((one) => `${one.id} -> ${String(one.closedLever)}`).join(', ')}); no open candidate is pre-registered and closed levers are not re-dispatched.`,
    };
  }
  return {
    action: 'no-preregistration',
    candidate: null,
    reason: `No open candidate clears the ${String(BAR_NET_WINS)}-net-win bar on this post-clause census; no arm is pre-registered and no dispatch is requested.`,
  };
}

/** One frozen detail, keeping the statement whichever field the shard wrote it under. */
export interface RecordedDetail {
  readonly qid: string;
  readonly outcome: string;
  readonly statement?: string;
}

/** Read the qid, outcome and statement of every detail from a frozen shard. */
export function recordedDetailsOf(text: string, label: string): readonly RecordedDetail[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label}: expected an object`);
  }
  const details = (parsed as { details?: unknown }).details;
  if (!Array.isArray(details)) throw new Error(`${label}: details must be a list`);
  return details.map((raw, index) => {
    const item = raw as { qid?: unknown; outcome?: unknown; query?: unknown; statement?: unknown } | null;
    if (
      typeof item !== 'object' || item === null
      || typeof item.qid !== 'string' || typeof item.outcome !== 'string'
    ) {
      throw new Error(`${label}: details[${String(index)}] needs a string qid and outcome`);
    }
    const statement = item.query ?? item.statement;
    if (statement !== undefined && typeof statement !== 'string') {
      throw new Error(`${label}: details[${String(index)}].statement must be a string`);
    }
    return { qid: item.qid, outcome: item.outcome, ...(statement === undefined ? {} : { statement }) };
  });
}

/** Rebuild the post-normaliser shard for one graph from its frozen statements and replay outcomes. */
export function postShardOf(
  graph: string,
  recorded: readonly RecordedDetail[],
  replay: ReplayReading,
  corpus: CypherBenchCorpus,
  schemaText: string,
): readonly ShardDetail[] {
  if (replay.graph !== graph) {
    throw new Error(`replay for ${replay.graph} cannot stand in for ${graph}`);
  }
  const cases = new Map(casesForGraph(corpus, graph).map((bench) => [bench.qid, bench]));
  const statements = new Map(recorded.map((detail) => [detail.qid, detail.statement]));
  if (replay.cases.length !== recorded.length) {
    throw new Error(`${graph}: replay has ${String(replay.cases.length)} cases, the shard has ${String(recorded.length)}`);
  }
  const vocabulary = vocabularyOf(parseCypherBenchSchema(schemaText));
  const out: ShardDetail[] = [];
  for (const one of replay.cases) {
    const bench = cases.get(one.qid);
    if (bench === undefined) throw new Error(`${graph}: the corpus holds no question ${one.qid}`);
    const original = statements.get(one.qid);
    const rewritten = original === undefined
      ? undefined
      : applyClauseRewrites(original, bench.question, vocabulary);
    const query = rewritten === undefined ? original : rewritten.query;
    out.push({
      qid: one.qid,
      outcome: one.after ? 'passed' : 'failed',
      ...(query === undefined ? {} : { query }),
    });
  }
  return out;
}

/** Read the cache and the replay readings and build the post-clause census. */
export function analysePostClause(inputs: ReplayInputs): PostClauseReport {
  const { cacheDir, replays } = inputs;
  const corpus = parseCypherBench(readFileSync(join(cacheDir, 'test.json'), 'utf8'));
  const byGraph = new Map<string, ReplayReading>();
  for (const replay of replays) {
    if (byGraph.has(replay.graph)) throw new Error(`two replay readings for graph ${replay.graph}`);
    byGraph.set(replay.graph, replay);
  }
  const shards = new Map<string, readonly ShardDetail[]>();
  const pathsByGraph = new Map<string, readonly TwoHopPath[]>();
  let before = 0;
  let after = 0;
  for (const graph of RESIDUAL_GRAPHS) {
    const replay = byGraph.get(graph);
    if (replay === undefined) throw new Error(`missing replay reading for graph ${graph}`);
    const recorded = recordedDetailsOf(readFileSync(join(cacheDir, `real-${graph}.json`), 'utf8'), `${graph} shard`);
    const schemaText = readFileSync(join(cacheDir, `${graph}_schema.json`), 'utf8');
    const post = postShardOf(graph, recorded, replay, corpus, schemaText);
    shards.set(graph, post);
    before += replay.before.passed;
    after += replay.after.passed;
    const schema = graphSchemaOfBench(parseCypherBenchSchema(schemaText));
    pathsByGraph.set(graph, twoHopPaths(schema, PATH_CAP));
  }
  const census: Census = censusOf(shards, corpus.cases);
  const triggers = triggerCensus(shards, corpus.cases, pathsByGraph);
  const candidates: ResidualCandidate[] = ceilingsOf(census, triggers).map((one) => ({
    ...one,
    ...(CLOSED_LEVER_OF[one.id] === undefined ? {} : { closedLever: CLOSED_LEVER_OF[one.id] as string }),
  }));
  return {
    parent: 'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
    questions: census.questions,
    before,
    after,
    failures: census.failures,
    graphs: census.graphs,
    kinds: census.kinds,
    subShapes: census.subShapes,
    pathTrigger: triggers,
    candidates,
    verdict: openVerdictOf(candidates),
  };
}

/** Parse the CLI flags: `--cache`, `--out`, and a comma-separated `--replay` list. */
export function parseArgs(argv: readonly string[]): { readonly cacheDir: string; readonly out: string; readonly replay: readonly string[] } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--cache', '--out', '--replay'].includes(flag)) {
      throw new Error(`clause-residual: bad argument '${String(flag)}' (usage: --replay <a,b,...> [--cache <dir>] --out <path>)`);
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  const replay = values.get('--replay');
  if (out === undefined) throw new Error('clause-residual: --out <path> is required');
  if (replay === undefined) throw new Error('clause-residual: --replay <a,b,...> is required');
  const paths = replay.split(',').filter((one) => one !== '');
  if (paths.length === 0) throw new Error('clause-residual: --replay needs at least one path');
  return { cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out, replay: paths };
}

/** One candidate as a log line, naming the closed lever when it is one. */
export function formatCandidate(one: ResidualCandidate): string {
  return `candidate ${one.id}: ceiling ${String(one.ceiling)} / bar ${String(one.bar)} `
    + `(${one.clearsBar ? 'clears' : 'below bar'})${one.closedLever === undefined ? '' : ` [closed: ${one.closedLever}]`}`;
}

/** Run the tool and write the JSON report. */
export function main(argv: readonly string[], log: (line: string) => void = (line) => { console.log(line); }): number {
  const args = parseArgs(argv);
  const replays = args.replay.map((path) => JSON.parse(readFileSync(path, 'utf8')) as ReplayReading);
  const report = analysePostClause({ cacheDir: args.cacheDir, replays });
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  log(`clause-residual: ${String(report.failures)} failures of ${String(report.questions)} (${String(report.before)} -> ${String(report.after)})`);
  const kinds = RESIDUAL_KINDS
    .map((kind) => [kind, report.kinds[kind]] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${kind} ${String(count)}`);
  log(`kinds: ${kinds.join(', ')}`);
  for (const one of report.candidates) log(formatCandidate(one));
  log(`verdict: ${report.verdict.action}; candidate ${report.verdict.candidate ?? 'null'}; ${report.verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
