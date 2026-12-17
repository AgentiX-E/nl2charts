/**
 * What is left of CypherBench after the shipped arm, and what a zero-call ceiling can buy.
 *
 * Round 387 retired the capped two-hop path block after it lost 31 net questions (-1.32pp, exact
 * McNemar p = 0.00705) on the full 2,348-question reading. The next mechanism cannot be the next
 * prompt block: it needs a candidate whose zero-call ceiling is at least the registered 24-net-win
 * bar before a single paid call is requested. This tool is that gate.
 *
 * It reads the seven frozen reading shards and the released corpus, and computes without a model:
 *
 * - the residual census of every failing question, through the same `residualOf` the runner's own
 *   diagnosis uses, split by graph and by outcome;
 * - the structure and distinct sub-shapes, on the traversal (`edgesOf`) and the projection width,
 *   so a bucket named `distinct` is not mistaken for questions an added `distinct` would fix;
 * - the question-conditioned path trigger: whether a question names all three labels of a capped
 *   two-hop path, and whether the gold query actually walks that path. Only the second is headroom
 *   for a path block — a block appended for a path the answer never traverses is prompt length
 *   bought for nothing, which is exactly what the round-387 arm did on 2,094 uncovered questions;
 * - the deterministic rewrite ceilings (recase, distinct, edge-property) and the statement-recovery
 *   ceiling, each counted from the census.
 *
 * A candidate clears the bar only when its ceiling is at least 24 net wins. When no single candidate
 * clears it the tool records `no-preregistration`; the verifier can then say the round asked the
 * cheapest question first, rather than discovering the ceiling after a paid dispatch.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CYPHERBENCH_GRAPHS, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase } from './cypherbench.js';
import { runIfEntry } from './entry.js';
import { PATH_CAP, twoHopPaths } from './path-gap.js';
import type { TwoHopPath } from './path-gap.js';
import { RESIDUAL_KINDS, edgesOf, projectionOf, residualOf } from './residual.js';
import type { ResidualKind } from './residual.js';
import { graphSchemaOfBench, parseCypherBenchSchema } from './schema.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default cache holding the corpus, the seven schemas and the seven reading shards. */
export const DEFAULT_CACHE = resolve(ROOT, 'eval/.cache/cypherbench');

/** The graphs the released test set covers, in the order the corpus spells them. */
export const FAILURE_GRAPHS = CYPHERBENCH_GRAPHS;

/** Net wins needed for +1.0pp of 2,348, the registered accuracy bar. */
export const BAR_NET_WINS = 24;

/** The outcomes a shard may record for a question. */
const OUTCOMES = new Set(['passed', 'failed', 'rejected', 'unexecutable']);

/** One scored question from a reading shard, restricted to the fields the join reads. */
export interface ShardDetail {
  readonly qid: string;
  readonly outcome: string;
  readonly query?: string;
}

/** A traversed edge as `from -[type]-> to`, direction normalised to the relationship's own sense. */
export interface EdgeTriple {
  readonly from: string;
  readonly type: string;
  readonly to: string;
}

/** One graph's share of the residual census. */
export interface GraphCensus {
  readonly questions: number;
  readonly failures: number;
  readonly kinds: Readonly<Record<ResidualKind, number>>;
}

/** The sub-shape counts a deterministic rewrite could act on. */
export interface SubShapeCounts {
  readonly structureTotal: number;
  readonly structureSameEdges: number;
  readonly structureSameEdgesSameProjection: number;
  readonly structureWider: number;
  readonly distinctTotal: number;
  readonly distinctSameEdges: number;
  readonly distinctSameEdgesSameProjection: number;
}

/** The residual census over every shard. */
export interface Census {
  readonly questions: number;
  readonly failures: number;
  readonly graphs: Readonly<Record<string, GraphCensus>>;
  readonly kinds: Readonly<Record<ResidualKind, number>>;
  readonly subShapes: SubShapeCounts;
}

/** How often a question names a capped two-hop path, and how often the gold query walks one. */
export interface PathTrigger {
  readonly triggeredQuestions: number;
  readonly triggeredFailures: number;
  readonly walkedFailures: number;
  readonly graphsWithPaths: number;
}

/** One candidate mechanism and the zero-call ceiling it would have to clear. */
export interface CandidateCeiling {
  readonly id: string;
  readonly mechanism: string;
  readonly ceiling: number;
  readonly bar: number;
  readonly clearsBar: boolean;
  readonly detail: Readonly<Record<string, number>>;
  readonly note: string;
}

/** The verdict the tool records for the round. */
export interface Verdict {
  readonly action: 'preregister' | 'no-preregistration';
  readonly candidate: string | null;
  readonly reason: string;
}

/** The full zero-call report. */
export interface CeilingReport {
  readonly questions: number;
  readonly failures: number;
  readonly graphs: Readonly<Record<string, GraphCensus>>;
  readonly kinds: Readonly<Record<ResidualKind, number>>;
  readonly subShapes: SubShapeCounts;
  readonly pathTrigger: PathTrigger;
  readonly candidates: readonly CandidateCeiling[];
  readonly verdict: Verdict;
}

function zeroKinds(): Record<ResidualKind, number> {
  const counts = {} as Record<ResidualKind, number>;
  for (const kind of RESIDUAL_KINDS) counts[kind] = 0;
  return counts;
}

/**
 * Parse one reading shard.
 *
 * Only the three fields the join needs are read: a shard carries sample passes and token counts
 * as well, and a reader that depended on more of it would break when the detail grows. A record
 * missing `qid` or `outcome` is refused rather than defaulted, because a defaulted outcome would
 * invent a failure count.
 */
export function parseShardDetails(text: string, label: string): readonly ShardDetail[] {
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
    const item = raw as { qid?: unknown; outcome?: unknown; query?: unknown } | null;
    if (
      typeof item !== 'object' || item === null
      || typeof item.qid !== 'string' || typeof item.outcome !== 'string'
    ) {
      throw new Error(`${label}: details[${String(index)}] needs a string qid and outcome`);
    }
    if (item.query !== undefined && typeof item.query !== 'string') {
      throw new Error(`${label}: details[${String(index)}].query must be a string`);
    }
    return { qid: item.qid, outcome: item.outcome, ...(item.query === undefined ? {} : { query: item.query }) };
  });
}

/** An identifier split into the lowercase words a question would spell it with. */
export function identifierWords(identifier: string): readonly string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_.]/gu, ' ')
    .toLowerCase()
    .split(/\s+/u);
}

/** The lowercase alphanumeric tokens of a question. */
export function questionTokens(question: string): ReadonlySet<string> {
  return new Set(question.toLowerCase().match(/[a-z0-9]+/gu) ?? []);
}

/** Whether a question names all three labels of a rendered two-hop path. */
export function pathNamedByQuestion(question: string, path: TwoHopPath): boolean {
  const tokens = questionTokens(question);
  return [path.from, path.mid, path.to]
    .every((label) => identifierWords(label).every((word) => tokens.has(word)));
}

/** The edges a statement traverses, in the direction the relationship points. */
export function edgeTriples(statement: string): readonly EdgeTriple[] {
  return edgesOf(statement).map((text) => {
    const outward = text.includes('->[');
    const arrow = outward ? '->' : '<-';
    const at = text.indexOf(arrow);
    const open = at + arrow.length;
    const close = text.indexOf(']', open + 1);
    const from = text.slice(0, at);
    const type = text.slice(open + 1, close);
    const other = text.slice(close + 1);
    return outward ? { from, type, to: other } : { from: other, type, to: from };
  });
}

function connects(edge: EdgeTriple, a: string, b: string): boolean {
  return (edge.from === a && edge.to === b) || (edge.from === b && edge.to === a);
}

/** Whether a statement walks both steps of a path through its middle label, either orientation. */
export function walksPath(statement: string, path: TwoHopPath): boolean {
  const triples = edgeTriples(statement);
  for (let first = 0; first < triples.length; first += 1) {
    for (let second = 0; second < triples.length; second += 1) {
      if (first === second) continue;
      const one = triples[first] as EdgeTriple;
      const two = triples[second] as EdgeTriple;
      if (
        one.type === path.first && two.type === path.second
        && connects(one, path.from, path.mid) && connects(two, path.mid, path.to)
      ) {
        return true;
      }
    }
  }
  return false;
}

function sameEdges(statement: string, gold: string): boolean {
  const mine = edgesOf(statement);
  return mine.length > 0 && mine.join(' ') === edgesOf(gold).join(' ');
}

/**
 * Classify every failing question of the shards through `residualOf` and count the sub-shapes.
 *
 * A `qid` the corpus does not hold is a refusal: a census over a reading scored against another
 * corpus would compare statements with the wrong gold queries, and the table would look
 * reasonable while meaning nothing.
 */
export function censusOf(
  shards: ReadonlyMap<string, readonly ShardDetail[]>,
  cases: readonly CypherBenchCase[],
): Census {
  const gold = new Map(cases.map((one) => [one.qid, one]));
  const kinds = zeroKinds();
  const graphs: Record<string, GraphCensus> = {};
  const subShapes = {
    structureTotal: 0,
    structureSameEdges: 0,
    structureSameEdgesSameProjection: 0,
    structureWider: 0,
    distinctTotal: 0,
    distinctSameEdges: 0,
    distinctSameEdgesSameProjection: 0,
  };
  let questions = 0;
  let failures = 0;
  for (const [graph, details] of shards) {
    const graphKinds = zeroKinds();
    let graphQuestions = 0;
    let graphFailures = 0;
    for (const detail of details) {
      graphQuestions += 1;
      questions += 1;
      if (detail.outcome === 'passed') continue;
      if (!OUTCOMES.has(detail.outcome)) {
        throw new Error(`question ${detail.qid} has an outcome this census does not know: ${detail.outcome}`);
      }
      const found = gold.get(detail.qid);
      if (found === undefined) {
        throw new Error(`the corpus holds no question ${detail.qid}, so its statement has nothing to be compared with`);
      }
      failures += 1;
      graphFailures += 1;
      const kind = residualOf(detail.query, found.gold).kind;
      kinds[kind] += 1;
      graphKinds[kind] += 1;
      if (detail.query !== undefined) {
        const same = sameEdges(detail.query, found.gold);
        const sameWidth = projectionOf(detail.query) === projectionOf(found.gold);
        if (kind === 'structure') {
          subShapes.structureTotal += 1;
          if (same) {
            subShapes.structureSameEdges += 1;
            if (sameWidth) subShapes.structureSameEdgesSameProjection += 1;
          }
          if (projectionOf(detail.query) > projectionOf(found.gold)) subShapes.structureWider += 1;
        }
        if (kind === 'distinct') {
          subShapes.distinctTotal += 1;
          if (same) {
            subShapes.distinctSameEdges += 1;
            if (sameWidth) subShapes.distinctSameEdgesSameProjection += 1;
          }
        }
      }
    }
    graphs[graph] = { questions: graphQuestions, failures: graphFailures, kinds: graphKinds };
  }
  return { questions, failures, graphs, kinds, subShapes };
}

/**
 * Count the question-conditioned path trigger: a question that names all three labels of a capped
 * path, the failures among those, and the failures whose gold query actually walks one of them.
 */
export function triggerCensus(
  shards: ReadonlyMap<string, readonly ShardDetail[]>,
  cases: readonly CypherBenchCase[],
  pathsByGraph: ReadonlyMap<string, readonly TwoHopPath[]>,
): PathTrigger {
  const gold = new Map(cases.map((one) => [one.qid, one]));
  let triggeredQuestions = 0;
  let triggeredFailures = 0;
  let walkedFailures = 0;
  for (const [graph, details] of shards) {
    const paths = pathsByGraph.get(graph) ?? [];
    for (const detail of details) {
      const found = gold.get(detail.qid);
      if (found === undefined) {
        throw new Error(`the corpus holds no question ${detail.qid}, so its question text cannot be matched`);
      }
      const matched = paths.filter((path) => pathNamedByQuestion(found.question, path));
      if (matched.length === 0) continue;
      triggeredQuestions += 1;
      if (detail.outcome === 'passed') continue;
      triggeredFailures += 1;
      if (matched.some((path) => walksPath(found.gold, path))) walkedFailures += 1;
    }
  }
  const graphsWithPaths = [...pathsByGraph.values()].filter((paths) => paths.length > 0).length;
  return { triggeredQuestions, triggeredFailures, walkedFailures, graphsWithPaths };
}

function candidate(
  id: string,
  mechanism: string,
  ceiling: number,
  detail: Readonly<Record<string, number>>,
  note: string,
): CandidateCeiling {
  return { id, mechanism, ceiling, bar: BAR_NET_WINS, clearsBar: ceiling >= BAR_NET_WINS, detail, note };
}

/**
 * Price each candidate mechanism from the census alone.
 *
 * `distinct-add` takes the tighter sub-shape rather than the whole bucket: 32 questions were filed
 * under `distinct`, but only the ones whose traversal and width already match the human query are
 * questions an added `DISTINCT` could turn into a pass.
 */
export function ceilingsOf(census: Census, triggers: PathTrigger): readonly CandidateCeiling[] {
  const { kinds, subShapes } = census;
  return [
    candidate(
      'case-recasing',
      'Rewrite a constant to the stored casing when the only difference is case.',
      kinds.case,
      { failures: kinds.case },
      'A deterministic edit to the rule table; the bucket is the whole ceiling.',
    ),
    candidate(
      'distinct-add',
      'Add DISTINCT where the human query deduplicates and the traversal and width already match.',
      subShapes.distinctSameEdgesSameProjection,
      {
        kindDistinct: kinds.distinct,
        sameEdges: subShapes.distinctSameEdges,
        sameEdgesSameProjection: subShapes.distinctSameEdgesSameProjection,
      },
      'Rows in this bucket can flip without changing anything but multiplicity; rows outside it cannot.',
    ),
    candidate(
      'edge-property-constraint',
      'Add a missing predicate on a relationship column the human query constrains.',
      kinds['edge-property'],
      { failures: kinds['edge-property'] },
      'A deterministic edit keyed on the relationship column; the bucket is the ceiling.',
    ),
    candidate(
      'statement-recovery',
      'Recover a statement for a question the pipeline refused before writing one.',
      kinds['no-statement'],
      { failures: kinds['no-statement'] },
      'The refused questions are the whole ceiling; the taxonomy already counts what an engine-error rewrite can reach.',
    ),
    candidate(
      'question-conditioned-path-block',
      'Append only the capped paths whose labels the question names.',
      triggers.walkedFailures,
      {
        triggeredQuestions: triggers.triggeredQuestions,
        triggeredFailures: triggers.triggeredFailures,
        walkedFailures: triggers.walkedFailures,
      },
      'Triggered questions receive a block; only failures whose gold query walks a rendered path can be taught by it.',
    ),
  ];
}

/** One candidate clearing the bar is a pre-registration; zero or several is not. */
export function verdictOf(candidates: readonly CandidateCeiling[]): Verdict {
  const clearing = candidates.filter((one) => one.clearsBar);
  if (clearing.length === 1) {
    const chosen = clearing[0] as CandidateCeiling;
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
      reason: `More than one candidate clears the bar (${clearing.map((one) => one.id).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  return {
    action: 'no-preregistration',
    candidate: null,
    reason: `No candidate clears the ${String(BAR_NET_WINS)}-net-win bar on this zero-call census; no arm is pre-registered and no dispatch is requested.`,
  };
}

/** Read the cache and build the full report. */
export function analyse(cacheDir: string = DEFAULT_CACHE): CeilingReport {
  const corpus = parseCypherBench(readFileSync(join(cacheDir, 'test.json'), 'utf8'));
  const shards = new Map<string, readonly ShardDetail[]>();
  const pathsByGraph = new Map<string, readonly TwoHopPath[]>();
  for (const graph of FAILURE_GRAPHS) {
    shards.set(graph, parseShardDetails(readFileSync(join(cacheDir, `real-${graph}.json`), 'utf8'), `${graph} shard`));
    const schema = graphSchemaOfBench(parseCypherBenchSchema(readFileSync(join(cacheDir, `${graph}_schema.json`), 'utf8')));
    pathsByGraph.set(graph, twoHopPaths(schema, PATH_CAP));
  }
  const census = censusOf(shards, corpus.cases);
  const triggers = triggerCensus(shards, corpus.cases, pathsByGraph);
  const candidates = ceilingsOf(census, triggers);
  return {
    questions: census.questions,
    failures: census.failures,
    graphs: census.graphs,
    kinds: census.kinds,
    subShapes: census.subShapes,
    pathTrigger: triggers,
    candidates,
    verdict: verdictOf(candidates),
  };
}

/** One line per candidate, in the order they are priced. */
export function formatCandidates(report: CeilingReport): readonly string[] {
  return report.candidates.map((one) =>
    `candidate ${one.id}: ceiling ${String(one.ceiling)} / bar ${String(one.bar)} `
    + `(${one.clearsBar ? 'clears' : 'below bar'}); ${one.mechanism}`);
}

/** The command line. */
export interface CeilingArgs {
  readonly cacheDir: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): CeilingArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--cache', '--out'].includes(flag)) {
      throw new Error(`residual-ceiling: bad argument '${String(flag)}' (usage: --cache <dir> --out <path>)`);
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  if (out === undefined) throw new Error('residual-ceiling: --out <path> is required');
  return { cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out };
}

export interface CeilingDeps {
  readonly log?: (line: string) => void;
}

/** The tool; returns zero on success. */
export function main(argv: readonly string[], deps: CeilingDeps = {}): number {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseArgs(argv);
  const report = analyse(args.cacheDir);
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  log(
    `residual-ceiling: ${String(report.failures)} failures of ${String(report.questions)} across `
    + `${String(Object.keys(report.graphs).length)} graphs; kinds `
    + RESIDUAL_KINDS.map((kind) => `${kind} ${String(report.kinds[kind])}`).join(', '),
  );
  log(
    `path-trigger: ${String(report.pathTrigger.triggeredQuestions)} questions name a three-label path, `
    + `${String(report.pathTrigger.triggeredFailures)} fail, ${String(report.pathTrigger.walkedFailures)} walk one in gold`,
  );
  for (const line of formatCandidates(report)) log(line);
  log(`verdict: ${report.verdict.action}; candidate ${String(report.verdict.candidate)}; ${report.verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
