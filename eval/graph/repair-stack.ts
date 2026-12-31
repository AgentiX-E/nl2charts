/**
 * Composed zero-call repair pass over the failures of the official protocol.
 *
 * The released CypherBench zero-shot reading scored 1,612/2,348 = 68.65% EX on `deepseek-chat`,
 * leaving 736 failures (690 wrong, 46 engine-error). Three exploratory zero-call tools repaired
 * disjoint buckets of that failure set — literal grounding (round 489, 79 fixed of 190),
 * identity restoration (round 490/491, 86 fixed of 153) and direction repair (round 492, 41 fixed
 * of 80) — and each of them only looked at the bucket it was cut for. This tool composes the
 * three repair stages plus one structural rule into a single pass over every failure, executes
 * each staged rewrite on the same Neo4j 5.26-community store, and judges it with the same
 * `rowsAgree`/`orderMatters` rule as the benchmark.
 *
 * The stages run in a fixed order and each one is a pure query-level rewrite (the store is only
 * read: distinct property values for literal grounding and a `RETURN EXISTS { ... }` probe for
 * direction repair). A passing question is never selected, so the paired comparison has zero
 * losses by construction:
 *
 * 1. `literal-grounding` — a string literal on a labelled node property that the store does not
 *    hold verbatim is grounded to the stored value when exactly one value matches the fixed
 *    folding ladder (round 489).
 * 2. `identity-restoration` — a whole-node grouping/dedup is restored where the prediction
 *    grouped on a scalar property of the node (round 490/491).
 * 3. `direction-orientation` — an undirected or mis-oriented relationship pattern is oriented
 *    from the projected variables and the store's stored direction (round 492).
 * 4. `union-aggregate-collapse` — two or more top-level UNION branches that each end in
 *    `RETURN count(DISTINCT x)` are collapsed into one `CALL { ... UNION ... } RETURN count(n)`,
 *    which dedups the entity across branches before counting it (the `union-aggregate-flattened`
 *    bucket). The star variable is returned with `DISTINCT` inside each branch and aliased to a
 *    fresh name so a variable already bound elsewhere in the query is never shadowed.
 *
 * Each fired stage yields one candidate query and is executed immediately; the first candidate
 * that reproduces the released answer wins and no further stage runs for that case. This round is
 * exploratory: it reports fixed counts, the projected accuracy and the paired exact McNemar p,
 * but registers no bar and no verdict.
 *
 *   pnpm bench:graph:repair-stack --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json --out eval/out/repair-stack-movie.json
 *   pnpm bench:graph:repair-stack --merge a.json,b.json --out eval/out/repair-stack-merged.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import type { Runner } from './fidelity.js';
import { openStore } from './store.js';
import { classifyWrong } from './wrong-buckets.js';
import { runIfEntry } from './entry.js';
import { createValueSource, repairLiterals } from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import { rewriteIdentity, splitClauses } from './identity-repair.js';
import type { Clause } from './identity-repair.js';
import { createDirectionSource, rewriteDirection } from './direction-repair.js';
import type { DirectionSource } from './direction-repair.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-repair-stack-graph';
export const MERGED_KIND = 'cypher-repair-stack-merged';
export const MECHANISM_ID = 'cypher-composed-zero-call-repair';
export const ARM = 'official-zero-shot-composed-repair-pass';
export const STACK_STAGES = [
  'literal-grounding',
  'identity-restoration',
  'direction-orientation',
  'union-aggregate-collapse',
] as const;
export type StackStage = (typeof STACK_STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 736;
export const DEFAULT_OUT = 'eval/out/repair-stack.json';

/** Frozen failure counts per graph from the round-487 merged report (wrong + engine-error). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 109,
  politics: 120,
  fictional_character: 152,
  geography: 122,
  company: 119,
  nba: 88,
  flight_accident: 26,
};

export class RepairStackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairStackError';
  }
}

const UNION_COUNT_SOURCE = /^count\s*\(\s*distinct\s+([A-Za-z_]\w*)(?:\s*\.\s*[A-Za-z_]\w*)?\s*\)(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const UNION_ALL_SOURCE = /^UNION\s+ALL\b/i;
const IDENTIFIER_SOURCE = /[A-Za-z_]\w*/g;

/** Top-level UNION keyword offsets, or undefined when the query uses UNION ALL. */
function unionOffsets(query: string): readonly number[] | undefined {
  const offsets: number[] = [];
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < query.length; index += 1) {
    const ch = query[index] as string;
    if (quote !== null) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (query.slice(index, index + 5).toUpperCase() !== 'UNION') continue;
    if (index > 0 && /[A-Za-z0-9_]/.test(query[index - 1] as string)) continue;
    const next = query[index + 5];
    if (next !== undefined && /[A-Za-z0-9_]/.test(next)) continue;
    if (UNION_ALL_SOURCE.test(query.slice(index))) return undefined;
    offsets.push(index);
    index += 4;
  }
  return offsets;
}

/** A UNION branch rewritten to return its counted star variable, or undefined for any other shape. */
function unionBranch(branch: string): { prefix: string; star: string } | undefined {
  const clauses = splitClauses(branch);
  if (clauses.length < 2) return undefined;
  const last = clauses[clauses.length - 1] as Clause;
  if (last.keyword !== 'RETURN') return undefined;
  const body = last.body.replace(/^RETURN\s*/i, '').trim();
  const match = UNION_COUNT_SOURCE.exec(body);
  if (match === null) return undefined;
  const star = match[1] as string;
  const prefix = branch.slice(0, last.start).trim();
  if (prefix === '' || !/\bMATCH\b/i.test(prefix)) return undefined;
  if (!new RegExp(`\\b${star}\\b`).test(prefix)) return undefined;
  return { prefix, star };
}

export interface UnionCollapse {
  readonly query: string;
  readonly branches: number;
  readonly alias: string;
}

/**
 * Collapse top-level `... RETURN count(DISTINCT x) UNION ... RETURN count(DISTINCT y)` branches
 * into one `CALL { ... UNION ... } RETURN count(alias)` so the entity is deduped across branches
 * before it is counted.
 */
export function collapseUnionAggregate(query: string): UnionCollapse | undefined {
  const offsets = unionOffsets(query);
  if (offsets === undefined || offsets.length === 0) return undefined;
  const segments: string[] = [];
  let cursor = 0;
  for (const offset of offsets) {
    segments.push(query.slice(cursor, offset));
    cursor = offset + 5;
  }
  segments.push(query.slice(cursor));
  const branches: { prefix: string; star: string }[] = [];
  for (const segment of segments) {
    const parsed = unionBranch(segment.trim());
    if (parsed === undefined) return undefined;
    branches.push(parsed);
  }
  const taken = new Set<string>(query.match(IDENTIFIER_SOURCE) as RegExpMatchArray);
  let alias = 'n';
  let suffix = 0;
  while (taken.has(alias)) {
    suffix += 1;
    alias = `n${String(suffix)}`;
  }
  const union = branches.map((item) => `${item.prefix} RETURN DISTINCT ${item.star} AS ${alias}`).join(' UNION ');
  return { query: `CALL { ${union} } RETURN count(${alias})`, branches: branches.length, alias };
}

export interface StackSources {
  readonly values: LiteralValueSource;
  readonly direction: DirectionSource;
}

export interface StackRewrite {
  readonly stage: StackStage;
  readonly query: string;
}

/** Every stage rewrite that fires on a query, in the fixed stage order. */
export async function collectStackRewrites(
  query: string,
  sources: StackSources,
): Promise<readonly StackRewrite[]> {
  const out: StackRewrite[] = [];
  let current = query;
  const literal = await repairLiterals(current, sources.values);
  if (literal.edits.length > 0) {
    current = literal.query;
    out.push({ stage: 'literal-grounding', query: current });
  }
  const identity = rewriteIdentity(current);
  if (identity !== undefined) {
    current = identity.query;
    out.push({ stage: 'identity-restoration', query: current });
  }
  const direction = await rewriteDirection(current, sources.direction);
  if (direction !== undefined) {
    current = direction.query;
    out.push({ stage: 'direction-orientation', query: current });
  }
  const collapsed = collapseUnionAggregate(current);
  if (collapsed !== undefined) {
    current = collapsed.query;
    out.push({ stage: 'union-aggregate-collapse', query: current });
  }
  return out;
}

/** The merged-protocol fields this exploration reads, validated before any store work. */
export interface ProtocolFailure {
  readonly qid: string;
  readonly graph: string;
  readonly outcome: string;
  readonly query?: string;
}

export interface ProtocolMerged {
  readonly total: number;
  readonly passed: number;
  readonly failures: readonly ProtocolFailure[];
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RepairStackError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RepairStackError(`${path}: expected a number`);
  }
  return value;
}

/** Parse the round-487 merged protocol report; refuses a shape the tool cannot trust. */
export function parseProtocolMerged(text: string): ProtocolMerged {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RepairStackError(`merged report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'merged');
  const total = asNumber(root['total'], 'merged.total');
  const passed = asNumber(root['passed'], 'merged.passed');
  const rawFailures = root['failures'];
  if (!Array.isArray(rawFailures)) throw new RepairStackError('merged.failures: expected an array');
  const failures = rawFailures.map((item, index): ProtocolFailure => {
    const failure = asRecord(item, `merged.failures[${index}]`);
    const qid = failure['qid'];
    const graph = failure['graph'];
    const outcome = failure['outcome'];
    const query = failure['query'];
    if (typeof qid !== 'string' || qid === '') {
      throw new RepairStackError(`merged.failures[${index}].qid: expected a string`);
    }
    if (typeof graph !== 'string' || graph === '') {
      throw new RepairStackError(`merged.failures[${index}].graph: expected a string`);
    }
    if (typeof outcome !== 'string' || outcome === '') {
      throw new RepairStackError(`merged.failures[${index}].outcome: expected a string`);
    }
    if (query !== undefined && typeof query !== 'string') {
      throw new RepairStackError(`merged.failures[${index}].query: expected a string`);
    }
    return { qid, graph, outcome, ...(query === undefined ? {} : { query }) };
  });
  return { total, passed, failures };
}

export interface StackTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly outcome: string;
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * Every baseline failure of one graph, wrong or engine-error alike. A passing question is never
 * selected, and the count is checked against the frozen per-graph count before any query runs.
 */
export function selectStackTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly StackTarget[] {
  const cases = new Map(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: StackTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph) continue;
    if (failure.outcome === 'passed') continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new RepairStackError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new RepairStackError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new RepairStackError(`failure ${failure.qid} has no query`);
    }
    const verdict = classifyWrong(failure.query, bench.gold);
    targets.push({
      qid: failure.qid,
      query: failure.query,
      gold: bench.gold,
      answer: bench.answer,
      outcome: failure.outcome,
      bucket: verdict.bucket,
      features: verdict.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new RepairStackError(
      `${graph}: selected ${String(targets.length)} failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type StackReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface StackRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly stages: readonly StackStage[];
  readonly fixed: boolean;
  readonly reason: StackReason;
  readonly error?: string;
}

export interface StackGraphReport {
  readonly schemaVersion: number;
  readonly kind: typeof KIND;
  readonly mechanism: string;
  readonly arm: string;
  readonly graph: CypherBenchGraph;
  readonly total: number;
  readonly baselinePassed: number;
  readonly selected: number;
  readonly changed: number;
  readonly fixed: number;
  readonly costCny: 0;
  readonly cases: readonly StackRepairCase[];
}

export interface StackGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

export interface StageStat {
  readonly fired: number;
  readonly fixed: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the composed repair pass over one graph's baseline failures; never touches a pass. */
export async function runRepairStackGraph(
  options: StackGraphOptions,
): Promise<StackGraphReport> {
  const targets = selectStackTargets(options.merged, options.corpus, options.graph);
  const sources: StackSources = {
    values: createValueSource(options.run),
    direction: createDirectionSource(options.run),
  };
  const cases: StackRepairCase[] = [];
  for (const target of targets) {
    const rewrites = await collectStackRewrites(target.query, sources);
    if (rewrites.length === 0) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        bucket: target.bucket,
        features: target.features,
        stages: [],
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    let repaired = target.query;
    let stages: StackStage[] = [];
    let reason: StackReason = 'still-wrong';
    let error: string | undefined;
    for (let index = 0; index < rewrites.length; index += 1) {
      const rewrite = rewrites[index] as StackRewrite;
      repaired = rewrite.query;
      stages = rewrites.slice(0, index + 1).map((item) => item.stage);
      try {
        const result = await options.run(rewrite.query);
        const predicted = result.rows.map((row) => result.columns.map((column) => row[column]));
        const agree = rowsAgree(predicted, target.answer, {
          orderMatters: /\border\s+by\b/i.test(target.gold),
        }).agree;
        if (agree) {
          reason = 'fixed';
          error = undefined;
          break;
        }
        reason = 'still-wrong';
        error = undefined;
      } catch (caught) {
        reason = 'engine-error';
        error = messageOf(caught);
      }
    }
    cases.push({
      qid: target.qid,
      query: target.query,
      repaired,
      bucket: target.bucket,
      features: target.features,
      stages,
      fixed: reason === 'fixed',
      reason,
      ...(error === undefined ? {} : { error }),
    });
  }
  const changed = cases.filter((item) => item.reason !== 'unchanged').length;
  const fixed = cases.filter((item) => item.fixed).length;
  const log = options.log ?? (() => undefined);
  log(`${options.graph}: ${String(fixed)}/${String(targets.length)} failures fixed (${String(changed)} rewritten)`);
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph: options.graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected: targets.length,
    changed,
    fixed,
    costCny: 0,
    cases,
  };
}

export interface MergedStackReport {
  readonly schemaVersion: number;
  readonly kind: typeof MERGED_KIND;
  readonly mechanism: string;
  readonly arm: string;
  readonly graphs: readonly CypherBenchGraph[];
  readonly total: number;
  readonly baselinePassed: number;
  readonly selected: number;
  readonly changed: number;
  readonly fixed: number;
  readonly passAfter: number;
  readonly accuracyPercent: number;
  readonly deltaPp: number;
  readonly p: number;
  readonly costCny: 0;
  readonly stageStats: Readonly<Record<StackStage, StageStat>>;
  readonly cases: readonly (StackRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Per-stage fired and accepted counts across a pooled case list. */
export function stageStatsOf(cases: readonly StackRepairCase[]): Record<StackStage, StageStat> {
  const fired: Record<StackStage, number> = {
    'literal-grounding': 0,
    'identity-restoration': 0,
    'direction-orientation': 0,
    'union-aggregate-collapse': 0,
  };
  const fixed: Record<StackStage, number> = {
    'literal-grounding': 0,
    'identity-restoration': 0,
    'direction-orientation': 0,
    'union-aggregate-collapse': 0,
  };
  for (const item of cases) {
    for (const stage of item.stages) fired[stage] += 1;
    if (item.fixed) {
      const last = item.stages[item.stages.length - 1] as StackStage;
      fixed[last] += 1;
    }
  }
  return {
    'literal-grounding': { fired: fired['literal-grounding'], fixed: fixed['literal-grounding'] },
    'identity-restoration': { fired: fired['identity-restoration'], fixed: fixed['identity-restoration'] },
    'direction-orientation': { fired: fired['direction-orientation'], fixed: fixed['direction-orientation'] },
    'union-aggregate-collapse': {
      fired: fired['union-aggregate-collapse'],
      fixed: fixed['union-aggregate-collapse'],
    },
  };
}

/** Pool seven graph reports, check every frozen invariant and compute the projected reading. */
export function mergeRepairStackReports(
  reports: readonly StackGraphReport[],
): MergedStackReport {
  if (reports.length === 0) throw new RepairStackError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, StackGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) {
      throw new RepairStackError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    }
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new RepairStackError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new RepairStackError(
        `report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`,
      );
    }
    if (byGraph.has(report.graph)) throw new RepairStackError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new RepairStackError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (StackRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as StackGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new RepairStackError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new RepairStackError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new RepairStackError(`${graph}: declared fixed/changed disagree with the cases`);
    }
    selected += report.selected;
    changed += report.changed;
    fixed += report.fixed;
    for (const item of report.cases) cases.push({ ...item, graph });
  }
  const passAfter = BASELINE_PASSED + fixed;
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: MERGED_KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graphs: [...CYPHERBENCH_GRAPHS],
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected,
    changed,
    fixed,
    passAfter,
    accuracyPercent: roundFour((passAfter / TOTAL) * 100),
    deltaPp: roundFour((fixed / TOTAL) * 100),
    p: mcnemarExact(fixed, 0),
    costCny: 0,
    stageStats: stageStatsOf(cases),
    cases,
  };
}

export type RepairStackArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly merged: string;
    readonly corpus: string;
    readonly out: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new RepairStackError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): RepairStackArgs {
  let graph: string | undefined;
  let merged: string | undefined;
  let corpus: string | undefined;
  let out = DEFAULT_OUT;
  let merge: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--graph':
        graph = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--merged':
        merged = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--corpus':
        corpus = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--out':
        out = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--merge':
        merge = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--kg':
        // Read by `openStore`, not by this parser.
        index += 1;
        break;
      default:
        throw new RepairStackError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new RepairStackError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new RepairStackError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new RepairStackError(
      `--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`,
    );
  }
  if (merged === undefined || corpus === undefined) {
    throw new RepairStackError('--merged and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface RepairStackDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: RepairStackDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as StackGraphReport);
    const merged = mergeRepairStackReports(reports);
    writeReport(args.out, merged);
    log(
      `repair stack exploration: fixed ${String(merged.fixed)}/${String(merged.selected)} failures; `
      + `${String(merged.passAfter)}/${String(merged.total)} = ${merged.accuracyPercent.toFixed(2)}% EX `
      + `(+${merged.deltaPp.toFixed(2)}pp), p=${merged.p.toExponential(2)}`,
    );
    return 0;
  }
  const env = deps.env ?? process.env;
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, log);
    if (store === undefined) throw new RepairStackError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runRepairStackGraph({
      graph: args.graph,
      merged,
      corpus,
      run,
      log,
    });
    writeReport(args.out, report);
    return 0;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: RepairStackDeps = {},
): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
