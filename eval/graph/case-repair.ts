/**
 * Zero-call case-projection repair on the `case-omitted` failures of the official protocol.
 *
 * Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat`: 1,612/2,348 =
 * 68.65% EX, 690 wrong. Round 488 bucketed the wrong answers without a model call; 35 of them have
 * the primary bucket `case-omitted`: gold picks the better of two named entities with a `CASE`
 * expression, while the prediction selects one row with `IN [...] ORDER BY ... DESC LIMIT 1` (or
 * filters with a binary comparison and returns the left name). The stacked zero-call pass of round
 * 493 fixed none of these, because both shapes are outside its three repair rules.
 *
 * This round explores two query-only rules that rewrite the selection into the `CASE` projection
 * gold asks for, with zero model calls and no store access at rewrite time:
 *
 * 1. `case-from-in-list-selector`: `MATCH (x:L) WHERE x.name IN ['A', 'B'] [AND x.p IS NOT NULL]
 *    RETURN x.name, x.p ORDER BY x.p DESC LIMIT 1` becomes
 *    `MATCH (a:L {name: 'A'}), (b:L {name: 'B'}) RETURN CASE WHEN a.p > b.p THEN a.name ELSE b.name
 *    END AS answer`. The optional `IS NOT NULL` guard must name the ordering property itself; any
 *    other guard leaves the query untouched.
 * 2. `case-from-binary-comparison`: `MATCH (a:L {name: 'A'}), (b:L {name: 'B'}) WHERE a.p > b.p
 *    RETURN a.name` becomes the same two-entity `CASE` projection.
 *
 * A rewritten statement is executed once on the same Neo4j 5.26-community store and judged with
 * the same `rowsAgree` rule and the same `orderMatters` rule as the benchmark. Passing questions
 * are never selected, so the paired comparison has zero losses by construction. This round is
 * exploratory: it reports fixed counts, the projected accuracy and the paired exact McNemar p, but
 * registers no bar and no verdict.
 *
 *   pnpm bench:graph:case-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json --out eval/out/case-repair-movie.json
 *   pnpm bench:graph:case-repair --merge a.json,b.json --out eval/out/case-repair-merged.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import type { Runner } from './fidelity.js';
import { openStore } from './store.js';
import { classifyWrong } from './wrong-buckets.js';
import { topLevelItems } from './identity-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-case-repair-graph';
export const MERGED_KIND = 'cypher-case-repair-merged';
export const MECHANISM_ID = 'cypher-case-projection-repair';
export const ARM = 'official-zero-shot-case-projection-repair';
export const TARGET_BUCKET = 'case-omitted';
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 35;
export const DEFAULT_OUT = 'eval/out/case-repair.json';
export const CASE_RULES = [
  'case-from-in-list-selector',
  'case-from-binary-comparison',
] as const;
export type CaseRule = (typeof CASE_RULES)[number];

/** Frozen `case-omitted` failure counts per graph from the round-487 merged report. */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 6,
  politics: 4,
  fictional_character: 1,
  geography: 15,
  company: 4,
  nba: 3,
  flight_accident: 2,
};

export class CaseRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaseRepairError';
  }
}

const LITERAL_SOURCE = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;

const IN_SELECTOR_SOURCE =
  /^MATCH\s*\((?<v>[A-Za-z_]\w*)\s*:\s*(?<label>[A-Za-z_]\w*)\s*\)\s*WHERE\s*\k<v>\s*\.\s*name\s+IN\s+\[(?<list>[^\]]*)\](?:\s+AND\s+\k<v>\s*\.\s*(?<nullProp>[A-Za-z_]\w*)\s+IS\s+NOT\s+NULL)?\s+RETURN\s+\k<v>\s*\.\s*name\s*,\s*\k<v>\s*\.\s*(?<prop>[A-Za-z_]\w*)\s+ORDER\s+BY\s+\k<v>\s*\.\s*\k<prop>\s+DESC\s+LIMIT\s+1\s*$/;

const BINARY_COMPARISON_SOURCE =
  /^MATCH\s*\((?<a>[A-Za-z_]\w*)\s*:\s*(?<label>[A-Za-z_]\w*)\s*\{\s*name\s*:\s*(?<first>'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*\}\s*\)\s*,\s*\((?<b>[A-Za-z_]\w*)\s*:\s*\k<label>\s*\{\s*name\s*:\s*(?<second>'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*\}\s*\)\s*WHERE\s+\k<a>\s*\.\s*(?<prop>[A-Za-z_]\w*)\s*>\s*\k<b>\s*\.\s*\k<prop>\s+RETURN\s+\k<a>\s*\.\s*name\s*$/;

interface InSelectorGroups {
  readonly v: string;
  readonly label: string;
  readonly list: string;
  readonly nullProp?: string;
  readonly prop: string;
}

interface BinaryComparisonGroups {
  readonly a: string;
  readonly b: string;
  readonly label: string;
  readonly first: string;
  readonly second: string;
  readonly prop: string;
}

/** A deterministic case-projection rewrite and the rule that produced it. */
export interface CaseRewrite {
  readonly query: string;
  readonly rule: CaseRule;
}

function caseProjection(label: string, first: string, second: string, prop: string): string {
  return `MATCH (a:${label} {name: ${first}}), (b:${label} {name: ${second}}) `
    + `RETURN CASE WHEN a.${prop} > b.${prop} THEN a.name ELSE b.name END AS answer`;
}

/** Rewrite a two-entity selection into a CASE projection, or return undefined to leave it. */
export function rewriteCase(query: string): CaseRewrite | undefined {
  const trimmed = query.trim();
  const selector = IN_SELECTOR_SOURCE.exec(trimmed);
  if (selector !== null) {
    const groups = selector.groups as unknown as InSelectorGroups;
    if (groups.nullProp !== undefined && groups.nullProp !== groups.prop) return undefined;
    const items = topLevelItems(groups.list);
    if (items.length !== 2) return undefined;
    const first = items[0] as string;
    const second = items[1] as string;
    if (!LITERAL_SOURCE.test(first) || !LITERAL_SOURCE.test(second)) return undefined;
    return {
      query: caseProjection(groups.label, first, second, groups.prop),
      rule: 'case-from-in-list-selector',
    };
  }
  const binary = BINARY_COMPARISON_SOURCE.exec(trimmed);
  if (binary !== null) {
    const groups = binary.groups as unknown as BinaryComparisonGroups;
    return {
      query: caseProjection(groups.label, groups.first, groups.second, groups.prop),
      rule: 'case-from-binary-comparison',
    };
  }
  return undefined;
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
    throw new CaseRepairError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CaseRepairError(`${path}: expected a number`);
  }
  return value;
}

/** Parse the round-487 merged protocol report; refuses a shape the tool cannot trust. */
export function parseProtocolMerged(text: string): ProtocolMerged {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CaseRepairError(`merged report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'merged');
  const total = asNumber(root['total'], 'merged.total');
  const passed = asNumber(root['passed'], 'merged.passed');
  const rawFailures = root['failures'];
  if (!Array.isArray(rawFailures)) throw new CaseRepairError('merged.failures: expected an array');
  const failures = rawFailures.map((item, index): ProtocolFailure => {
    const failure = asRecord(item, `merged.failures[${index}]`);
    const qid = failure['qid'];
    const graph = failure['graph'];
    const outcome = failure['outcome'];
    const query = failure['query'];
    if (typeof qid !== 'string' || qid === '') {
      throw new CaseRepairError(`merged.failures[${index}].qid: expected a string`);
    }
    if (typeof graph !== 'string' || graph === '') {
      throw new CaseRepairError(`merged.failures[${index}].graph: expected a string`);
    }
    if (typeof outcome !== 'string' || outcome === '') {
      throw new CaseRepairError(`merged.failures[${index}].outcome: expected a string`);
    }
    if (query !== undefined && typeof query !== 'string') {
      throw new CaseRepairError(`merged.failures[${index}].query: expected a string`);
    }
    return { qid, graph, outcome, ...(query === undefined ? {} : { query }) };
  });
  return { total, passed, failures };
}

export interface CaseTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * The graph's round-487 wrong questions whose primary bucket is `case-omitted`. The count is
 * checked against the frozen per-graph count before any query runs.
 */
export function selectCaseTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly CaseTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: CaseTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome !== 'wrong') continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new CaseRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new CaseRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new CaseRepairError(`failure ${failure.qid} has no query`);
    }
    const verdict = classifyWrong(failure.query, bench.gold);
    if (verdict.bucket !== TARGET_BUCKET) continue;
    targets.push({
      qid: failure.qid,
      query: failure.query,
      gold: bench.gold,
      answer: bench.answer,
      bucket: verdict.bucket,
      features: verdict.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new CaseRepairError(
      `${graph}: selected ${String(targets.length)} case failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type CaseReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface CaseRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly rules: readonly CaseRule[];
  readonly features: readonly string[];
  readonly fixed: boolean;
  readonly reason: CaseReason;
  readonly error?: string;
}

export interface CaseGraphReport {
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
  readonly cases: readonly CaseRepairCase[];
}

export interface CaseGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the case exploration over one graph's `case-omitted` failures; never touches a pass. */
export async function runCaseRepairGraph(
  options: CaseGraphOptions,
): Promise<CaseGraphReport> {
  const targets = selectCaseTargets(options.merged, options.corpus, options.graph);
  const cases: CaseRepairCase[] = [];
  for (const target of targets) {
    const rewrite = rewriteCase(target.query);
    if (rewrite === undefined) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        bucket: target.bucket,
        rules: [],
        features: target.features,
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    try {
      const result = await options.run(rewrite.query);
      const predicted = result.rows.map((row) => result.columns.map((column) => row[column]));
      const agree = rowsAgree(predicted, target.answer, {
        orderMatters: /\border\s+by\b/i.test(target.gold),
      }).agree;
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: rewrite.query,
        bucket: target.bucket,
        rules: [rewrite.rule],
        features: target.features,
        fixed: agree,
        reason: agree ? 'fixed' : 'still-wrong',
      });
    } catch (error) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: rewrite.query,
        bucket: target.bucket,
        rules: [rewrite.rule],
        features: target.features,
        fixed: false,
        reason: 'engine-error',
        error: messageOf(error),
      });
    }
  }
  const changed = cases.filter((item) => item.reason !== 'unchanged').length;
  const fixed = cases.filter((item) => item.fixed).length;
  const log = options.log ?? (() => undefined);
  log(`${options.graph}: ${String(fixed)}/${String(targets.length)} case failures fixed (${String(changed)} rewritten)`);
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

export interface MergedCaseReport {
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
  readonly cases: readonly (CaseRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Pool seven graph reports, check every frozen invariant and compute the projected reading. */
export function mergeCaseReports(
  reports: readonly CaseGraphReport[],
): MergedCaseReport {
  if (reports.length === 0) throw new CaseRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, CaseGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) {
      throw new CaseRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    }
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new CaseRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new CaseRepairError(
        `report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`,
      );
    }
    if (byGraph.has(report.graph)) throw new CaseRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new CaseRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (CaseRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as CaseGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new CaseRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new CaseRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new CaseRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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
    cases,
  };
}

export type CaseArgs =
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
  if (value === undefined || value.startsWith('--')) throw new CaseRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): CaseArgs {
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
        throw new CaseRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new CaseRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new CaseRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new CaseRepairError(
      `--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`,
    );
  }
  if (merged === undefined || corpus === undefined) {
    throw new CaseRepairError('--merged and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface CaseRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: CaseRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as CaseGraphReport);
    const merged = mergeCaseReports(reports);
    writeReport(args.out, merged);
    log(
      `case repair exploration: fixed ${String(merged.fixed)}/${String(merged.selected)} case failures; `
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
    if (store === undefined) throw new CaseRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runCaseRepairGraph({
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
  deps: CaseRepairDeps = {},
): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
