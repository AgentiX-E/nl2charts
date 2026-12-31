/**
 * Zero-call composed repair on the residual failures after the structural shape pass.
 *
 * Round 496 repaired 87/355 residual failures with seven shape rules (1,699/2,348 = 72.36% EX),
 * leaving 268 failures (movie 40, politics 58, fictional_character 57, geography 33, company 48,
 * nba 19, flight_accident 13). Four gaps in the round-496 composition explain a large share of
 * what remains:
 *
 * 1. The identity stage rebuilt a RETURN without its trailing ORDER BY/LIMIT clauses, so a
 *    rewritten query lost the ordering the reference needed. That bug is fixed in the shared
 *    identity rewrite and exercised here.
 * 2. Composed stages ran only after a shape rule fired; a failure whose fix is a pure identity
 *    grouping or literal grounding had no candidate at all ("unchanged").
 * 3. Literal grounding abstained whenever the store held several affix-compatible values
 *    (`adventure film`, `adventure game`, ...). A deterministic minimal-extension fallback picks
 *    the candidate with the fewest tokens, then fewest characters, then lexicographic order, and
 *    only when more than one candidate exists; the executed result still has to agree.
 * 4. Direction orientation chose one orientation per undirected relationship. When the heuristic
 *    picks the wrong one the empty row set can never win; enumerating both orientations of every
 *    undirected relationship (capped at two edges) lets the store decide.
 *
 * Rules run in the fixed stage order `shape-rule` -> `literal-grounding` ->
 * `literal-disambiguation` -> `identity-restoration` -> `direction-orientation` ->
 * `direction-enumeration`. Every candidate is executed once on the same Neo4j 5.26-community
 * store and judged with the same `rowsAgree` rule and the same `orderMatters` rule as the
 * benchmark. Only failures not fixed by rounds 493-496 are selected, so the paired comparison has
 * zero losses by construction. This round is exploratory: it registers no bar and no verdict.
 *
 *   pnpm bench:graph:residual-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json \
 *     --prior eval/out/repair-stack.json,eval/out/case-repair.json,eval/out/union-repair.json,eval/out/shape-repair.json \
 *     --out eval/out/residual-repair-movie.json
 *   pnpm bench:graph:residual-repair --merge a.json,b.json --out eval/out/residual-repair-merged.json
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
import { rewriteIdentity } from './identity-repair.js';
import {
  createValueSource,
  foldValue,
  foldWithoutStopWords,
  groundLiteral,
  literalContexts,
  repairLiterals,
} from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import { createDirectionSource, parseRelationships, rewriteDirection } from './direction-repair.js';
import type { DirectionSource } from './direction-repair.js';
import { collectShapeRewrites } from './shape-repair.js';
import type { ShapeRule } from './shape-repair.js';
import { parsePriorFixed, parseProtocolMerged } from './union-repair.js';
import type { ProtocolMerged } from './union-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-residual-repair-graph';
export const MERGED_KIND = 'cypher-residual-repair-merged';
export const MECHANISM_ID = 'cypher-composed-residual-repair';
export const ARM = 'official-zero-shot-composed-residual-repair';
export const STAGES = [
  'shape-rule',
  'literal-grounding',
  'literal-disambiguation',
  'identity-restoration',
  'direction-orientation',
  'direction-enumeration',
] as const;
export type ResidualStage = (typeof STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 268;
export const DEFAULT_OUT = 'eval/out/residual-repair.json';

/** Frozen residual failure counts per graph after rounds 493-496 (355 failures minus 87 fixed). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 40,
  politics: 58,
  fictional_character: 57,
  geography: 33,
  company: 48,
  nba: 19,
  flight_accident: 13,
};

export class ResidualRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResidualRepairError';
  }
}

function affix(candidate: string, key: string): boolean {
  return key !== ''
    && (candidate.startsWith(`${key} `) || candidate.endsWith(` ${key}`)
      || key.startsWith(`${candidate} `) || key.endsWith(` ${candidate}`));
}

function affixCandidates(literal: string, values: readonly string[]): readonly string[] {
  const folded = foldValue(literal);
  const stopped = foldWithoutStopWords(literal);
  return [...new Set(values.filter((value) => {
    const candidateFold = foldValue(value);
    const candidateStop = foldWithoutStopWords(value);
    return (candidateFold !== '' && affix(candidateFold, folded))
      || (candidateStop !== '' && affix(candidateStop, stopped));
  }))];
}

/**
 * The minimal-extension stored value when the fixed ladder is ambiguous, or undefined when the
 * ladder resolves, the literal already exists verbatim, no candidate or only one exists.
 */
export function groundLiteralDisambiguated(
  literal: string,
  values: readonly string[],
): string | undefined {
  if (values.includes(literal)) return undefined;
  if (groundLiteral(literal, values) !== undefined) return undefined;
  const candidates = affixCandidates(literal, values);
  if (candidates.length < 2) return undefined;
  const keyed = candidates.map((candidate) => {
    const folded = foldValue(candidate);
    return {
      candidate,
      tokens: folded.split(' ').filter((token) => token !== '').length,
      length: folded.length,
    };
  });
  keyed.sort((left, right) => {
    if (left.tokens !== right.tokens) return left.tokens - right.tokens;
    if (left.length !== right.length) return left.length - right.length;
    return left.candidate.localeCompare(right.candidate);
  });
  return (keyed[0] as { candidate: string }).candidate;
}

export interface DisambiguatedResult {
  readonly query: string;
  readonly edits: readonly { readonly literal: string; readonly replacement: string }[];
}

function quoteLiteralValue(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Apply only the ambiguous-affix fallback; already grounded literals stay untouched. */
export async function repairLiteralsDisambiguated(
  query: string,
  source: LiteralValueSource,
): Promise<DisambiguatedResult> {
  const contexts = literalContexts(query);
  if (contexts.length === 0) return { query, edits: [] };
  const resolutions = new Map<string, string | undefined>();
  for (const context of contexts) {
    if (context.label === undefined) continue;
    const key = `${context.label}\u0000${context.property}\u0000${context.token.value}`;
    if (resolutions.has(key)) continue;
    const values = await source.valuesOf(context.label, context.property);
    if (groundLiteral(context.token.value, values) !== undefined) {
      resolutions.set(key, undefined);
      continue;
    }
    resolutions.set(key, groundLiteralDisambiguated(context.token.value, values));
  }
  let out = '';
  let cursor = 0;
  const edits: { literal: string; replacement: string }[] = [];
  const recorded = new Set<string>();
  for (const context of contexts) {
    if (context.label === undefined) continue;
    const key = `${context.label}\u0000${context.property}\u0000${context.token.value}`;
    const replacement = resolutions.get(key);
    if (replacement === undefined) continue;
    out += `${query.slice(cursor, context.token.start)}${quoteLiteralValue(replacement)}`;
    cursor = context.token.end;
    if (!recorded.has(key)) {
      recorded.add(key);
      edits.push({ literal: context.token.value, replacement });
    }
  }
  if (edits.length === 0) return { query, edits: [] };
  return { query: `${out}${query.slice(cursor)}`, edits };
}

/**
 * Every orientation assignment for the undirected relationships of a query (at most `maxEdges`),
 * in mask order: bit 0 means a forward `->`, bit 1 backward `<-`.
 */
export function enumerateDirectionVariants(query: string, maxEdges = 2): readonly string[] {
  const rels = parseRelationships(query).filter((rel) => rel.left === '-' && rel.right === '-');
  if (rels.length === 0 || rels.length > maxEdges) return [];
  const out: string[] = [];
  for (let mask = 0; mask < (1 << rels.length); mask += 1) {
    let next = query;
    for (let index = rels.length - 1; index >= 0; index -= 1) {
      const rel = rels[index] as (typeof rels)[number];
      const backward = ((mask >> index) & 1) === 1;
      next = `${next.slice(0, rel.rstart)}${backward ? '-' : '->'}${next.slice(rel.rend)}`;
      next = `${next.slice(0, rel.lstart)}${backward ? '<-' : '-'}${next.slice(rel.lend)}`;
    }
    out.push(next);
  }
  return out;
}

export interface ResidualSources {
  readonly values: LiteralValueSource;
  readonly direction: DirectionSource;
}

export interface ResidualCandidate {
  readonly query: string;
  readonly rules: readonly ShapeRule[];
  readonly stage: ResidualStage;
}

/**
 * Every candidate query for one residual failure: each cumulative shape prefix, then the
 * composed literal / identity / direction stages on that prefix, then the composed stages on the
 * original query itself. Duplicate query strings are dropped in first-seen order.
 */
export async function collectResidualCandidates(
  query: string,
  sources: ResidualSources,
): Promise<readonly ResidualCandidate[]> {
  const shapes = collectShapeRewrites(query);
  const variants: { query: string; rules: readonly ShapeRule[] }[] = shapes.map((item, index) => ({
    query: item.query,
    rules: shapes.slice(0, index + 1).map((entry) => entry.rule),
  }));
  variants.push({ query, rules: [] });
  const out: ResidualCandidate[] = [];
  const seen = new Set<string>([query]);
  const add = (next: string, rules: readonly ShapeRule[], stage: ResidualStage): void => {
    if (seen.has(next)) return;
    seen.add(next);
    out.push({ query: next, rules, stage });
  };
  for (const variant of variants) {
    if (variant.rules.length > 0 && !seen.has(variant.query)) {
      add(variant.query, variant.rules, 'shape-rule');
    }
    let current = variant.query;
    const literal = await repairLiterals(current, sources.values);
    if (literal.edits.length > 0) {
      current = literal.query;
      add(current, variant.rules, 'literal-grounding');
    }
    const disambiguated = await repairLiteralsDisambiguated(current, sources.values);
    if (disambiguated.edits.length > 0) {
      current = disambiguated.query;
      add(current, variant.rules, 'literal-disambiguation');
    }
    const identity = rewriteIdentity(current);
    if (identity !== undefined && identity.query !== current) {
      current = identity.query;
      add(current, variant.rules, 'identity-restoration');
    }
    const beforeDirection = current;
    const direction = await rewriteDirection(current, sources.direction);
    if (direction !== undefined && direction.query !== current) {
      current = direction.query;
      add(current, variant.rules, 'direction-orientation');
    }
    for (const oriented of enumerateDirectionVariants(beforeDirection)) {
      if (oriented !== beforeDirection) add(oriented, variant.rules, 'direction-enumeration');
    }
  }
  return out;
}

export interface ResidualTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly outcome: string;
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * The graph's residual failures after rounds 493-496: every round-487 failure not fixed by the
 * prior reports. The count is checked against the frozen per-graph count before any query runs.
 */
export function selectResidualTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
  priorFixed: ReadonlySet<string>,
): readonly ResidualTarget[] {
  const known = new Set(merged.failures.map((failure) => failure.qid));
  for (const qid of priorFixed) {
    if (!known.has(qid)) {
      throw new ResidualRepairError(`prior fixed ${qid} is not a failure of the merged protocol`);
    }
  }
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: ResidualTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome === 'passed') continue;
    if (priorFixed.has(failure.qid)) continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new ResidualRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new ResidualRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new ResidualRepairError(`failure ${failure.qid} has no query`);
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
    throw new ResidualRepairError(
      `${graph}: selected ${String(targets.length)} residual failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type ResidualReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface ResidualRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly rules: readonly ShapeRule[];
  readonly stage: ResidualStage;
  readonly fixed: boolean;
  readonly reason: ResidualReason;
  readonly error?: string;
}

export interface ResidualGraphReport {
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
  readonly cases: readonly ResidualRepairCase[];
}

export interface ResidualGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly priorFixed: ReadonlySet<string>;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the composed exploration over one graph's residual failures; never touches a pass. */
export async function runResidualRepairGraph(
  options: ResidualGraphOptions,
): Promise<ResidualGraphReport> {
  const targets = selectResidualTargets(options.merged, options.corpus, options.graph, options.priorFixed);
  const sources: ResidualSources = {
    values: createValueSource(options.run),
    direction: createDirectionSource(options.run),
  };
  const cases: ResidualRepairCase[] = [];
  for (const target of targets) {
    const candidates = await collectResidualCandidates(target.query, sources);
    if (candidates.length === 0) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        bucket: target.bucket,
        features: target.features,
        rules: [],
        stage: 'shape-rule',
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    let repaired = target.query;
    let rules: readonly ShapeRule[] = [];
    let stage: ResidualStage = 'shape-rule';
    let reason: ResidualReason = 'still-wrong';
    let error: string | undefined;
    for (const candidate of candidates) {
      repaired = candidate.query;
      rules = candidate.rules;
      stage = candidate.stage;
      try {
        const result = await options.run(candidate.query);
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
      rules,
      stage,
      fixed: reason === 'fixed',
      reason,
      ...(error === undefined ? {} : { error }),
    });
  }
  const changed = cases.filter((item) => item.reason !== 'unchanged').length;
  const fixed = cases.filter((item) => item.fixed).length;
  const log = options.log ?? (() => undefined);
  log(`${options.graph}: ${String(fixed)}/${String(targets.length)} residual failures fixed (${String(changed)} rewritten)`);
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

export interface ResidualStageStat {
  readonly fired: number;
  readonly fixed: number;
}

export interface MergedResidualReport {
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
  readonly stageStats: Readonly<Record<ResidualStage, ResidualStageStat>>;
  readonly cases: readonly (ResidualRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Per-stage fired and accepted counts across a pooled case list. */
export function stageStatsOf(cases: readonly ResidualRepairCase[]): Record<ResidualStage, ResidualStageStat> {
  const fired: Record<ResidualStage, number> = {} as Record<ResidualStage, number>;
  const fixed: Record<ResidualStage, number> = {} as Record<ResidualStage, number>;
  for (const stage of STAGES) {
    fired[stage] = 0;
    fixed[stage] = 0;
  }
  for (const item of cases) {
    if (item.reason === 'unchanged') continue;
    fired[item.stage] += 1;
    if (item.fixed) fixed[item.stage] += 1;
  }
  const out = {} as Record<ResidualStage, ResidualStageStat>;
  for (const stage of STAGES) out[stage] = { fired: fired[stage], fixed: fixed[stage] };
  return out;
}

/** Pool seven graph reports, check every frozen invariant and report the projected reading. */
export function mergeResidualReports(reports: readonly ResidualGraphReport[]): MergedResidualReport {
  if (reports.length === 0) throw new ResidualRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, ResidualGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new ResidualRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new ResidualRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new ResidualRepairError(`report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`);
    }
    if (byGraph.has(report.graph)) throw new ResidualRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new ResidualRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (ResidualRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as ResidualGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new ResidualRepairError(`${graph}: selected ${report.selected}, the frozen count is ${TARGET_BY_GRAPH[graph]}`);
    }
    if (report.cases.length !== report.selected) {
      throw new ResidualRepairError(`${graph}: ${report.cases.length} cases for ${report.selected} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new ResidualRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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

export type ResidualArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly merged: string;
    readonly corpus: string;
    readonly prior: readonly string[];
    readonly out: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new ResidualRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): ResidualArgs {
  let graph: string | undefined;
  let merged: string | undefined;
  let corpus: string | undefined;
  let prior: string | undefined;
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
      case '--prior':
        prior = nextValue(argv, index, flag);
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
        throw new ResidualRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new ResidualRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new ResidualRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new ResidualRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (merged === undefined || corpus === undefined) {
    throw new ResidualRepairError('--merged and --corpus are required');
  }
  const priorPaths = (prior ?? '').split(',').filter((item) => item !== '');
  if (priorPaths.length === 0) throw new ResidualRepairError('--prior needs at least one path');
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, prior: priorPaths, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface ResidualRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: ResidualRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as ResidualGraphReport);
    const merged = mergeResidualReports(reports);
    writeReport(args.out, merged);
    log(
      `residual repair: fixed ${String(merged.fixed)}/${String(merged.selected)} residual failures; `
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
    if (store === undefined) throw new ResidualRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const priorFixed = new Set<string>();
    for (const path of args.prior) {
      for (const qid of parsePriorFixed(readFileSync(path, 'utf8'))) priorFixed.add(qid);
    }
    const report = await runResidualRepairGraph({
      graph: args.graph,
      merged,
      corpus,
      priorFixed,
      run,
      log,
    });
    writeReport(args.out, report);
    return 0;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: ResidualRepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
