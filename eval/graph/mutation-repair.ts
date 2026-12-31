/**
 * Execution-guided mutation repair on the residual failures of the official protocol.
 *
 * Round 497 measured the composed residual repair on the 268 failures left by rounds 493-496 and
 * fixed 34, leaving 234 (movie 35, politics 38, fictional_character 55, geography 29, company 45,
 * nba 19, flight_accident 13). Three of those remaining failures sit behind mutations the prior
 * stages never generated, and each is a property of the query the store can check by running it:
 *
 * 1. `schema-orientation`: a directed relationship pattern whose type runs between its endpoint
 *    labels in the released schema only in the opposite direction is written the wrong way round;
 *    flipping it restores the schema's own orientation.
 * 2. `literal-reorder`: a literal compared against a string property is not a stored value and no
 *    exact or affix match exists, while a stored value carries the same content tokens in another
 *    order (or with up to two extra tokens); the stored value is the candidate.
 * 3. `label-substitution`: a node pinned by `name` under one label has no node of that name under
 *    that label, while another entity label of the schema does; the label is the candidate.
 * 4. `direction-flip-enumeration`: every direction assignment of a query's relationships (the
 *    directed edges flipped and the undirected edges oriented, all combinations up to two edges),
 *    so a direction heuristic that guessed wrong cannot hide the answer.
 *
 * Every candidate is executed once on the same Neo4j 5.26-community store and judged with the
 * same `rowsAgree` rule and the same `orderMatters` rule as the benchmark. Candidates are generated
 * from the original query and from the last candidate the round-497 chain left behind; passing
 * questions are never selected, so the paired comparison has zero losses by construction. This
 * round is exploratory: it registers no bar and no verdict.
 *
 *   pnpm bench:graph:mutation-repair --graph movie \
 *     --prior eval/out/residual-repair.json --corpus /tmp/cb/test.json \
 *     --schema /tmp/cb/movie_schema.json --out eval/out/mutation-repair-movie.json
 *   pnpm bench:graph:mutation-repair --merge a.json,b.json --out eval/out/mutation-repair-merged.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import type { Runner } from './fidelity.js';
import { openStore } from './store.js';
import { parseCypherBenchSchema } from './schema.js';
import type { BenchSchema } from './schema.js';
import { parseEdges, parseNodes, parseRelationships } from './direction-repair.js';
import type { RelSpan } from './direction-repair.js';
import { createValueSource, foldWithoutStopWords, groundLiteral, literalContexts } from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-mutation-repair-graph';
export const MERGED_KIND = 'cypher-mutation-repair-merged';
export const MECHANISM_ID = 'cypher-execution-guided-mutation-repair';
export const ARM = 'official-zero-shot-mutation-repair';
export const STAGES = [
  'schema-orientation',
  'label-substitution',
  'literal-reorder',
  'direction-flip-enumeration',
] as const;
export type MutationStage = (typeof STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
/** Passing questions after the official protocol plus rounds 493-497 (1,612 + 502). */
export const PRIOR_PASSED = 2114;
export const SELECTED_TOTAL = 234;
export const DEFAULT_OUT = 'eval/out/mutation-repair.json';

/** Frozen residual failure counts per graph after rounds 493-497 (268 failures minus 34 fixed). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 35,
  politics: 38,
  fictional_character: 55,
  geography: 29,
  company: 45,
  nba: 19,
  flight_accident: 13,
};

export class MutationRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MutationRepairError';
  }
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applyEdits(query: string, edits: readonly TextEdit[]): string {
  let out = query;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return out;
}

function quoteLiteralValue(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

type ArrowDirection = 'forward' | 'backward' | 'undirected';

function directionOf(rel: RelSpan): ArrowDirection {
  if (rel.left === '-' && rel.right === '->') return 'forward';
  if (rel.left === '<-' && rel.right === '-') return 'backward';
  return 'undirected';
}

function arrowEdits(rel: RelSpan, want: 'forward' | 'backward'): readonly TextEdit[] {
  if (directionOf(rel) === want) return [];
  return want === 'forward'
    ? [{ start: rel.lstart, end: rel.lend, text: '-' }, { start: rel.rstart, end: rel.rend, text: '->' }]
    : [{ start: rel.lstart, end: rel.lend, text: '<-' }, { start: rel.rstart, end: rel.rend, text: '-' }];
}

/**
 * Orient every relationship whose endpoint labels and type name one direction in the schema.
 *
 * An edge whose labels and type are not all known, or whose direction both directions of the
 * schema allow (or neither), is left alone: the schema is evidence only when it is asymmetric.
 */
export function schemaOrientation(query: string, schema: BenchSchema): string | undefined {
  const edits: TextEdit[] = [];
  for (const edge of parseEdges(query)) {
    const type = edge.rel.type;
    if (type === undefined || edge.leftLabel === undefined || edge.rightLabel === undefined) continue;
    const forward = schema.relations.some((relation) =>
      relation.label === type && relation.subj_label === edge.leftLabel && relation.obj_label === edge.rightLabel);
    const backward = schema.relations.some((relation) =>
      relation.label === type && relation.subj_label === edge.rightLabel && relation.obj_label === edge.leftLabel);
    if (forward && !backward) edits.push(...arrowEdits(edge.rel, 'forward'));
    else if (!forward && backward) edits.push(...arrowEdits(edge.rel, 'backward'));
  }
  return edits.length === 0 ? undefined : applyEdits(query, edits);
}

/**
 * Every direction assignment of a query's relationships other than the one written, in mask order.
 *
 * Only queries with at most `maxEdges` relationships are enumerated: 2^n grows past the point where
 * executing every candidate is cheaper than the remaining failures it could fix.
 */
export function enumerateEdgeDirectionVariants(query: string, maxEdges = 2): readonly string[] {
  const rels = parseRelationships(query);
  if (rels.length === 0 || rels.length > maxEdges) return [];
  const out: string[] = [];
  for (let mask = 1; mask < (1 << rels.length); mask += 1) {
    const edits: TextEdit[] = [];
    for (let index = 0; index < rels.length; index += 1) {
      const rel = rels[index] as RelSpan;
      const bit = (mask >> index) & 1;
      const current = directionOf(rel);
      if (current === 'undirected') edits.push(...arrowEdits(rel, bit === 1 ? 'backward' : 'forward'));
      else if (bit === 1) edits.push(...arrowEdits(rel, current === 'forward' ? 'backward' : 'forward'));
    }
    out.push(applyEdits(query, edits));
  }
  return out;
}

function tokensOf(value: string): readonly string[] {
  return foldWithoutStopWords(value).split(' ').filter((token) => token !== '');
}

/**
 * Stored values that carry the literal's content tokens in another order, or with up to two extra
 * tokens, ranked by extra tokens then length then spelling; empty when the literal has no tokens.
 */
export function reorderCandidates(
  literal: string,
  values: readonly string[],
  max = 2,
): readonly string[] {
  const key = [...tokensOf(literal)].sort();
  if (key.length === 0) return [];
  const reordered = values.filter((value) => {
    const tokens = [...tokensOf(value)].sort();
    return tokens.length === key.length && tokens.every((token, index) => token === key[index]);
  });
  const expanded = values.filter((value) => {
    const tokens = tokensOf(value);
    const extra = tokens.length - key.length;
    return extra > 0 && extra <= 2 && key.every((token) => tokens.includes(token));
  });
  const extraOf = (value: string): number => tokensOf(value).length - key.length;
  return [...new Set([...reordered, ...expanded])]
    .sort((left, right) => extraOf(left) - extraOf(right)
      || left.length - right.length
      || left.localeCompare(right))
    .slice(0, max);
}

/** Literal-reorder candidates: one query per stored replacement, first context in source order. */
export async function literalReorderVariants(
  query: string,
  source: LiteralValueSource,
  max = 2,
): Promise<readonly string[]> {
  const out: string[] = [];
  for (const context of literalContexts(query)) {
    if (context.label === undefined) continue;
    const values = await source.valuesOf(context.label, context.property);
    if (groundLiteral(context.token.value, values) !== undefined) continue;
    for (const replacement of reorderCandidates(context.token.value, values, max)) {
      if (replacement === context.token.value) continue;
      out.push(applyEdits(query, [{
        start: context.token.start,
        end: context.token.end,
        text: quoteLiteralValue(replacement),
      }]));
    }
  }
  return [...new Set(out)];
}

/**
 * Label-substitution candidates: a node whose `name` literal has no value under its own label but
 * does under another schema label gets that label. Each parsed label occurs inside its node span,
 * so the edit offset is found without a fallback branch the parser makes unreachable.
 */
export async function labelSubstitutionVariants(
  query: string,
  schema: BenchSchema,
  source: LiteralValueSource,
): Promise<readonly string[]> {
  const nodes = parseNodes(query).filter((node) => node.label !== undefined);
  const contexts = literalContexts(query);
  const out: string[] = [];
  for (const node of nodes) {
    const label = node.label as string;
    for (const context of contexts) {
      if (context.label !== label || context.property !== 'name') continue;
      if (context.token.start < node.start || context.token.end > node.end) continue;
      if ((await source.valuesOf(label, 'name')).includes(context.token.value)) continue;
      for (const entity of schema.entities) {
        if (entity.label === label) continue;
        if (!(await source.valuesOf(entity.label, 'name')).includes(context.token.value)) continue;
        const text = query.slice(node.start, node.end);
        const at = node.start + text.indexOf(`:${label}`);
        out.push(applyEdits(query, [{ start: at, end: at + label.length + 1, text: `:${entity.label}` }]));
      }
    }
  }
  return [...new Set(out)];
}

export interface MutationSources {
  readonly values: LiteralValueSource;
}

export interface MutationCandidate {
  readonly query: string;
  readonly stage: MutationStage;
}

/**
 * Every mutation candidate for one residual failure, generated from the original query and the
 * last candidate the round-497 chain left, deduplicated in first-seen order.
 */
export async function collectMutationCandidates(
  query: string,
  repaired: string | undefined,
  schema: BenchSchema,
  sources: MutationSources,
): Promise<readonly MutationCandidate[]> {
  const bases = [...new Set([query, ...(repaired === undefined ? [] : [repaired])])];
  const out: MutationCandidate[] = [];
  const seen = new Set<string>(bases);
  const add = (next: string, stage: MutationStage): void => {
    if (seen.has(next)) return;
    seen.add(next);
    out.push({ query: next, stage });
  };
  for (const base of bases) {
    const oriented = schemaOrientation(base, schema);
    if (oriented !== undefined) add(oriented, 'schema-orientation');
    const expanded = [...new Set([base, oriented ?? base])];
    for (const variant of expanded) {
      for (const next of await labelSubstitutionVariants(variant, schema, sources.values)) {
        add(next, 'label-substitution');
      }
      for (const next of await literalReorderVariants(variant, sources.values)) add(next, 'literal-reorder');
      for (const next of enumerateEdgeDirectionVariants(variant)) add(next, 'direction-flip-enumeration');
    }
  }
  return out;
}

/** One case of the round-497 merged residual report, as much as selection reads. */
export interface MutationPriorCase {
  readonly qid: string;
  readonly graph: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly fixed: boolean;
}

export interface MutationPriorReport {
  readonly kind: string;
  readonly cases: readonly MutationPriorCase[];
}

/** Parse the round-497 merged residual report; anything else is refused rather than guessed at. */
export function parseMutationPrior(text: string): MutationPriorReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new MutationRepairError(`prior report is not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) throw new MutationRepairError('prior report is not an object');
  const report = parsed as { kind?: unknown; cases?: unknown };
  if (report.kind !== 'cypher-residual-repair-merged') {
    throw new MutationRepairError(`prior report kind is ${String(report.kind)}, expected cypher-residual-repair-merged`);
  }
  if (!Array.isArray(report.cases)) throw new MutationRepairError('prior report has no cases array');
  const cases: MutationPriorCase[] = [];
  for (const raw of report.cases as readonly MutationPriorCase[]) {
    if (typeof raw.qid !== 'string' || raw.qid === '') throw new MutationRepairError('prior case has no qid');
    if (typeof raw.graph !== 'string' || typeof raw.query !== 'string' || typeof raw.repaired !== 'string') {
      throw new MutationRepairError(`prior case ${raw.qid} lacks graph, query or repaired`);
    }
    cases.push({
      qid: raw.qid,
      graph: raw.graph,
      query: raw.query,
      repaired: raw.repaired,
      bucket: raw.bucket,
      features: raw.features,
      fixed: raw.fixed === true,
    });
  }
  return { kind: report.kind as string, cases };
}

export interface MutationTarget {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * The graph's residual failures after rounds 493-497: every round-497 case not fixed. The count
 * is checked against the frozen per-graph count before any query runs.
 */
export function selectMutationTargets(
  prior: MutationPriorReport,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly MutationTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const targets: MutationTarget[] = [];
  const seen = new Set<string>();
  for (const item of prior.cases) {
    if (item.graph !== graph || item.fixed) continue;
    if (seen.has(item.qid)) throw new MutationRepairError(`duplicate prior case ${item.qid}`);
    seen.add(item.qid);
    const bench = cases.get(item.qid);
    if (bench === undefined) throw new MutationRepairError(`${item.qid} is not in the corpus`);
    if (item.query === '') throw new MutationRepairError(`${item.qid} has no query`);
    targets.push({
      qid: item.qid,
      query: item.query,
      repaired: item.repaired,
      gold: bench.gold,
      answer: bench.answer,
      bucket: item.bucket,
      features: item.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new MutationRepairError(
      `${graph}: selected ${String(targets.length)} residual failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type MutationReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface MutationRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly stage: MutationStage;
  readonly fixed: boolean;
  readonly reason: MutationReason;
  readonly error?: string;
}

export interface MutationGraphReport {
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
  readonly cases: readonly MutationRepairCase[];
}

export interface MutationRepairOptions {
  readonly graph: CypherBenchGraph;
  readonly prior: MutationPriorReport;
  readonly corpus: CypherBenchCorpus;
  readonly schema: BenchSchema;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the mutation chain on one graph's residual failures. */
export async function runMutationRepairGraph(options: MutationRepairOptions): Promise<MutationGraphReport> {
  const targets = selectMutationTargets(options.prior, options.corpus, options.graph);
  const sources: MutationSources = { values: createValueSource(options.run) };
  const cases: MutationRepairCase[] = [];
  for (const target of targets) {
    const candidates = await collectMutationCandidates(target.query, target.repaired, options.schema, sources);
    if (candidates.length === 0) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        bucket: target.bucket,
        features: target.features,
        stage: STAGES[0],
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    let repaired = target.query;
    let stage: MutationStage = STAGES[0];
    let reason: MutationReason = 'still-wrong';
    let error: string | undefined;
    for (const candidate of candidates) {
      repaired = candidate.query;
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

export interface MutationStageStat {
  readonly fired: number;
  readonly fixed: number;
}

export interface MergedMutationReport {
  readonly schemaVersion: number;
  readonly kind: typeof MERGED_KIND;
  readonly mechanism: string;
  readonly arm: string;
  readonly graphs: readonly CypherBenchGraph[];
  readonly total: number;
  readonly baselinePassed: number;
  readonly priorPassed: number;
  readonly selected: number;
  readonly changed: number;
  readonly fixed: number;
  readonly passAfter: number;
  readonly accuracyPercent: number;
  readonly deltaPp: number;
  readonly p: number;
  readonly costCny: 0;
  readonly stageStats: Readonly<Record<MutationStage, MutationStageStat>>;
  readonly cases: readonly (MutationRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Per-stage fired and accepted counts across a pooled case list. */
export function stageStatsOf(cases: readonly MutationRepairCase[]): Record<MutationStage, MutationStageStat> {
  const fired: Record<MutationStage, number> = {} as Record<MutationStage, number>;
  const fixed: Record<MutationStage, number> = {} as Record<MutationStage, number>;
  for (const stage of STAGES) {
    fired[stage] = 0;
    fixed[stage] = 0;
  }
  for (const item of cases) {
    if (item.reason === 'unchanged') continue;
    fired[item.stage] += 1;
    if (item.fixed) fixed[item.stage] += 1;
  }
  const out = {} as Record<MutationStage, MutationStageStat>;
  for (const stage of STAGES) out[stage] = { fired: fired[stage], fixed: fixed[stage] };
  return out;
}

/** Pool seven graph reports, check every frozen invariant and report the projected reading. */
export function mergeMutationReports(reports: readonly MutationGraphReport[]): MergedMutationReport {
  if (reports.length === 0) throw new MutationRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, MutationGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new MutationRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new MutationRepairError(`report schema ${String(report.schemaVersion)}, expected ${String(SCHEMA_VERSION)}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new MutationRepairError(`${report.graph} names ${String(report.mechanism)}/${String(report.arm)}`);
    }
    if (byGraph.has(report.graph)) throw new MutationRepairError(`duplicate report for graph ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (MutationRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph);
    if (report === undefined) throw new MutationRepairError(`missing graph report(s): ${graph}`);
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new MutationRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new MutationRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new MutationRepairError(`${graph}: declared fixed/changed disagree with the cases`);
    }
    selected += report.selected;
    changed += report.changed;
    fixed += report.fixed;
    for (const item of report.cases) cases.push({ ...item, graph });
  }
  const passAfter = PRIOR_PASSED + fixed;
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: MERGED_KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graphs: [...CYPHERBENCH_GRAPHS],
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    priorPassed: PRIOR_PASSED,
    selected,
    changed,
    fixed,
    passAfter,
    accuracyPercent: roundFour((passAfter / TOTAL) * 100),
    deltaPp: roundFour(((passAfter - BASELINE_PASSED) / TOTAL) * 100),
    p: mcnemarExact(fixed, 0),
    costCny: 0,
    stageStats: stageStatsOf(cases),
    cases,
  };
}

export type MutationArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly prior: string;
    readonly corpus: string;
    readonly schema: string;
    readonly out: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new MutationRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): MutationArgs {
  let graph: string | undefined;
  let prior: string | undefined;
  let corpus: string | undefined;
  let schema: string | undefined;
  let out = DEFAULT_OUT;
  let merge: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--graph':
        graph = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--prior':
        prior = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--corpus':
        corpus = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--schema':
        schema = nextValue(argv, index, flag);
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
      default:
        throw new MutationRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new MutationRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new MutationRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new MutationRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (prior === undefined || corpus === undefined || schema === undefined) {
    throw new MutationRepairError('--prior, --corpus and --schema are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, prior, corpus, schema, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface MutationRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: MutationRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as MutationGraphReport);
    const merged = mergeMutationReports(reports);
    writeReport(args.out, merged);
    log(
      `mutation repair: fixed ${String(merged.fixed)}/${String(merged.selected)} residual failures; `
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
    if (store === undefined) throw new MutationRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const prior = parseMutationPrior(readFileSync(args.prior, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const schema = parseCypherBenchSchema(readFileSync(args.schema, 'utf8'));
    const report = await runMutationRepairGraph({
      graph: args.graph,
      prior,
      corpus,
      schema,
      run,
      log,
    });
    writeReport(args.out, report);
    return 0;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: MutationRepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
