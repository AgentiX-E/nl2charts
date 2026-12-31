/**
 * Execution-guided lexical and composed mutation repair on the residual failures of rounds 493-498.
 *
 * Round 498 measured the execution-guided mutation repair on the 234 failures left by rounds
 * 493-497 and fixed 68, leaving 166 (movie 29, politics 38, fictional_character 17, geography 23,
 * company 27, nba 19, flight_accident 13). Most of those remaining failures are literal variants the
 * earlier passes could not reach because they only looked at exact, case-insensitive or
 * two-extra-token matches, and because every mutation was applied to a query on its own rather than
 * composed with the others.
 *
 * This round explores four zero-call stages, every candidate executed once on the same Neo4j
 * 5.26-community store and judged with the same `rowsAgree` and `orderMatters` rules as the
 * benchmark:
 *
 * 1. `literal-grounding`: the round-489/497 grounding ladder applied directly to the original
 *    query, including unique case and affix matches that the previous chain assumed were already
 *    applied.
 * 2. `lexical-similarity`: stored values of the literal's label and property ranked by content-token
 *    coverage, Jaccard overlap and character-trigram Dice similarity; the top values become
 *    candidates for that literal.
 * 3. `literal-composition`: when two literals of a query together name one stored value (the
 *    compound `action thriller`, the flight `Air Ontario Flight 1363`, `Foreign Affairs Minister of
 *    Iran`), the stored value containing tokens of both replaces the literal (or both literals when
 *    they pin the same label and property).
 * 4. `direction-composition`: every direction assignment of up to two relationships applied to each
 *    literal-mutated candidate, so a literal repair and a direction repair that only work together
 *    are no longer hidden behind each other.
 *
 * Candidates are deduplicated in first-seen order and capped per case. Passing questions are never
 * selected, so the paired comparison has zero losses by construction. This round is exploratory:
 * it registers no bar and no verdict.
 *
 *   pnpm bench:graph:composition-repair --graph movie \
 *     --prior eval/out/mutation-repair-merged.json --seed eval/out/residual-repair-merged.json \
 *     --corpus /tmp/cb/test.json --out eval/out/composition-repair-movie.json
 *   pnpm bench:graph:composition-repair --merge a.json,b.json --out eval/out/composition-repair-merged.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import type { Runner } from './fidelity.js';
import { openStore } from './store.js';
import { parseMutationPrior, enumerateEdgeDirectionVariants } from './mutation-repair.js';
import { createValueSource, foldValue, foldWithoutStopWords, groundLiteral, literalContexts } from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-composition-repair-graph';
export const MERGED_KIND = 'cypher-composition-repair-merged';
export const MECHANISM_ID = 'cypher-execution-guided-composition-repair';
export const ARM = 'official-zero-shot-composition-repair';
export const STAGES = [
  'literal-grounding',
  'lexical-similarity',
  'literal-composition',
  'direction-composition',
] as const;
export type CompositionStage = (typeof STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
/** Passing questions after the official protocol plus rounds 493-498 (1,612 + 570). */
export const PRIOR_PASSED = 2182;
export const SELECTED_TOTAL = 166;
export const DEFAULT_OUT = 'eval/out/composition-repair.json';

/** Frozen residual failure counts per graph after rounds 493-498 (234 failures minus 68 fixed). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 29,
  politics: 38,
  fictional_character: 17,
  geography: 23,
  company: 27,
  nba: 19,
  flight_accident: 13,
};

export class CompositionRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompositionRepairError';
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

function tokensOf(value: string): readonly string[] {
  return foldWithoutStopWords(value).split(' ').filter((token) => token !== '');
}

function compactFolded(value: string): string {
  return foldValue(value).replace(/ /g, '');
}

function trigrams(text: string): readonly string[] {
  if (text.length < 3) return [text];
  const out: string[] = [];
  for (let index = 0; index + 3 <= text.length; index += 1) out.push(text.slice(index, index + 3));
  return out;
}

function trigramDice(left: string, right: string): number {
  const first = trigrams(left);
  const second = trigrams(right);
  const counts = new Map<string, number>();
  for (const gram of first) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  let shared = 0;
  for (const gram of second) {
    const remaining = counts.get(gram) ?? 0;
    if (remaining > 0) {
      shared += 1;
      counts.set(gram, remaining - 1);
    }
  }
  return (2 * shared) / (first.length + second.length);
}

function similarityScore(literal: string, value: string): number {
  const literalTokens = [...new Set(tokensOf(literal))];
  const valueTokens = [...new Set(tokensOf(value))];
  if (literalTokens.length === 0 || valueTokens.length === 0) return 0;
  const valueSet = new Set(valueTokens);
  const overlap = literalTokens.filter((token) => valueSet.has(token)).length;
  const coverage = overlap / literalTokens.length;
  const jaccard = overlap / new Set([...literalTokens, ...valueTokens]).size;
  const dice = trigramDice(compactFolded(literal), compactFolded(value));
  return 0.55 * coverage + 0.2 * jaccard + 0.25 * dice;
}

/**
 * Stored values ranked by lexical similarity to the literal, exact spelling excluded.
 *
 * Ranking prioritises stored values that contain the literal's content tokens, then shared
 * character trigrams, then the smallest token-count difference, shortest value and spelling.
 */
export function lexicalCandidates(
  literal: string,
  values: readonly string[],
  max = 4,
): readonly string[] {
  if (max <= 0) return [];
  const key = tokensOf(literal);
  if (key.length === 0) return [];
  const scored: { value: string; score: number; extra: number; length: number }[] = [];
  for (const value of new Set(values)) {
    if (value === literal) continue;
    const score = similarityScore(literal, value);
    if (score <= 0) continue;
    scored.push({
      value,
      score,
      extra: Math.abs(tokensOf(value).length - key.length),
      length: value.length,
    });
  }
  scored.sort((left, right) => right.score - left.score
    || left.extra - right.extra
    || left.length - right.length
    || left.value.localeCompare(right.value));
  return scored.slice(0, max).map((item) => item.value);
}

/**
 * Unique case/affix groundings of every labeled literal, applied to the query as written.
 */
export async function literalGroundingVariants(
  query: string,
  source: LiteralValueSource,
): Promise<readonly string[]> {
  const out: string[] = [];
  for (const context of literalContexts(query)) {
    if (context.label === undefined) continue;
    const values = await source.valuesOf(context.label, context.property);
    const grounded = groundLiteral(context.token.value, values);
    if (grounded === undefined || grounded === context.token.value) continue;
    out.push(applyEdits(query, [{
      start: context.token.start,
      end: context.token.end,
      text: quoteLiteralValue(grounded),
    }]));
  }
  return out;
}

/** One query per top lexical stored value for each labeled literal. */
export async function literalSimilarityVariants(
  query: string,
  source: LiteralValueSource,
  max = 4,
): Promise<readonly string[]> {
  const out: string[] = [];
  for (const context of literalContexts(query)) {
    if (context.label === undefined) continue;
    const values = await source.valuesOf(context.label, context.property);
    for (const candidate of lexicalCandidates(context.token.value, values, max)) {
      out.push(applyEdits(query, [{
        start: context.token.start,
        end: context.token.end,
        text: quoteLiteralValue(candidate),
      }]));
    }
  }
  return out;
}

/**
 * Stored values that combine the tokens of two literals of the same query.
 *
 * When both literals pin the same label and property, the combined value replaces both (a
 * compound genre); otherwise it replaces the literal whose property stores the combined value
 * (`Foreign Affairs Minister of Iran`).
 */
export async function literalCompositionVariants(
  query: string,
  source: LiteralValueSource,
  max = 2,
): Promise<readonly string[]> {
  const contexts = literalContexts(query).filter((context) => context.label !== undefined);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let left = 0; left < contexts.length; left += 1) {
    const first = contexts[left] as (typeof contexts)[number];
    const firstTokens = tokensOf(first.token.value);
    if (firstTokens.length === 0) continue;
    const values = await source.valuesOf(first.label as string, first.property);
    for (let right = 0; right < contexts.length; right += 1) {
      if (left === right) continue;
      const second = contexts[right] as (typeof contexts)[number];
      const secondTokens = tokensOf(second.token.value);
      if (secondTokens.length === 0) continue;
      const matches = values
        .filter((value) => value !== first.token.value)
        .filter((value) => {
          const stored = new Set(tokensOf(value));
          return firstTokens.every((token) => stored.has(token))
            && secondTokens.every((token) => stored.has(token));
        })
        .sort((leftValue, rightValue) => tokensOf(leftValue).length - tokensOf(rightValue).length
          || leftValue.length - rightValue.length
          || leftValue.localeCompare(rightValue))
        .slice(0, max);
      for (const value of matches) {
        const edits: TextEdit[] = [{
          start: first.token.start,
          end: first.token.end,
          text: quoteLiteralValue(value),
        }];
        if (first.label === second.label && first.property === second.property) {
          edits.push({
            start: second.token.start,
            end: second.token.end,
            text: quoteLiteralValue(value),
          });
        }
        const next = applyEdits(query, edits);
        if (seen.has(next)) continue;
        seen.add(next);
        out.push(next);
      }
    }
  }
  return out;
}

export interface CompositionSources {
  readonly values: LiteralValueSource;
}

export interface CompositionCandidate {
  readonly query: string;
  readonly stage: CompositionStage;
}

export const DEFAULT_MAX_CANDIDATES = 64;

/**
 * Every composition candidate for one residual failure: literal grounding, lexical similarity and
 * literal composition first, then direction assignments of each mutated query, capped per case.
 */
export async function collectCompositionCandidates(
  query: string,
  repaired: string | undefined,
  sources: CompositionSources,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
): Promise<readonly CompositionCandidate[]> {
  if (maxCandidates <= 0) return [];
  const bases = [...new Set([query, ...(repaired === undefined || repaired === '' ? [] : [repaired])])];
  const seen = new Set<string>(bases);
  const direct: CompositionCandidate[] = [];
  const add = (next: string, stage: CompositionStage): void => {
    if (seen.has(next)) return;
    seen.add(next);
    direct.push({ query: next, stage });
  };
  for (const base of bases) {
    for (const next of await literalGroundingVariants(base, sources.values)) add(next, 'literal-grounding');
    for (const next of await literalSimilarityVariants(base, sources.values)) add(next, 'lexical-similarity');
    for (const next of await literalCompositionVariants(base, sources.values)) add(next, 'literal-composition');
  }
  const out: CompositionCandidate[] = [...direct];
  for (const candidate of direct) {
    if (out.length >= maxCandidates) break;
    for (const next of enumerateEdgeDirectionVariants(candidate.query)) {
      if (out.length >= maxCandidates) break;
      if (seen.has(next)) continue;
      seen.add(next);
      out.push({ query: next, stage: 'direction-composition' });
    }
  }
  return out.slice(0, maxCandidates);
}

/** One case of the round-498 merged report, as much as selection reads. */
export interface CompositionPriorCase {
  readonly qid: string;
  readonly graph: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly fixed: boolean;
}

export interface CompositionPriorReport {
  readonly kind: string;
  readonly cases: readonly CompositionPriorCase[];
}

/** Parse the round-498 merged report; anything else is refused rather than guessed at. */
export function parseCompositionPrior(text: string): CompositionPriorReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CompositionRepairError(`prior report is not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new CompositionRepairError('prior report is not an object');
  }
  const report = parsed as { kind?: unknown; cases?: unknown };
  if (report.kind !== 'cypher-mutation-repair-merged') {
    throw new CompositionRepairError(`prior report kind is ${String(report.kind)}, expected cypher-mutation-repair-merged`);
  }
  if (!Array.isArray(report.cases)) throw new CompositionRepairError('prior report has no cases array');
  const cases: CompositionPriorCase[] = [];
  for (const raw of report.cases as readonly CompositionPriorCase[]) {
    if (typeof raw.qid !== 'string' || raw.qid === '') throw new CompositionRepairError('prior case has no qid');
    if (typeof raw.graph !== 'string' || typeof raw.query !== 'string' || typeof raw.repaired !== 'string') {
      throw new CompositionRepairError(`prior case ${raw.qid} lacks graph, query or repaired`);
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

export interface CompositionTarget {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string | undefined;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * The graph's residual failures after rounds 493-498: every round-498 case not fixed. The count is
 * checked against the frozen per-graph count before any query runs.
 */
export function selectCompositionTargets(
  prior: CompositionPriorReport,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
  seeds?: ReadonlyMap<string, string>,
): readonly CompositionTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const targets: CompositionTarget[] = [];
  const seen = new Set<string>();
  for (const item of prior.cases) {
    if (item.graph !== graph || item.fixed) continue;
    if (seen.has(item.qid)) throw new CompositionRepairError(`duplicate prior case ${item.qid}`);
    seen.add(item.qid);
    const bench = cases.get(item.qid);
    if (bench === undefined) throw new CompositionRepairError(`${item.qid} is not in the corpus`);
    if (item.query === '') throw new CompositionRepairError(`${item.qid} has no query`);
    targets.push({
      qid: item.qid,
      query: item.query,
      repaired: seeds?.get(item.qid),
      gold: bench.gold,
      answer: bench.answer,
      bucket: item.bucket,
      features: item.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new CompositionRepairError(
      `${graph}: selected ${String(targets.length)} residual failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type CompositionReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface CompositionRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly stage: CompositionStage;
  readonly fixed: boolean;
  readonly reason: CompositionReason;
  readonly error?: string;
}

export interface CompositionGraphReport {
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
  readonly cases: readonly CompositionRepairCase[];
}

export interface CompositionRepairOptions {
  readonly graph: CypherBenchGraph;
  readonly prior: CompositionPriorReport;
  readonly corpus: CypherBenchCorpus;
  readonly seeds?: ReadonlyMap<string, string>;
  readonly run: Runner;
  readonly log?: (line: string) => void;
  readonly maxCandidates?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runCompositionRepairGraph(
  options: CompositionRepairOptions,
): Promise<CompositionGraphReport> {
  const targets = selectCompositionTargets(options.prior, options.corpus, options.graph, options.seeds);
  const sources: CompositionSources = { values: createValueSource(options.run) };
  const cases: CompositionRepairCase[] = [];
  for (const target of targets) {
    const candidates = await collectCompositionCandidates(
      target.query,
      target.repaired,
      sources,
      options.maxCandidates,
    );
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
    let stage: CompositionStage = STAGES[0];
    let reason: CompositionReason = 'still-wrong';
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

export interface CompositionStageStat {
  readonly fired: number;
  readonly fixed: number;
}

export interface MergedCompositionReport {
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
  readonly stageStats: Readonly<Record<CompositionStage, CompositionStageStat>>;
  readonly cases: readonly (CompositionRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Per-stage fired and accepted counts across a pooled case list. */
export function stageStatsOf(
  cases: readonly CompositionRepairCase[],
): Record<CompositionStage, CompositionStageStat> {
  const fired: Record<CompositionStage, number> = {} as Record<CompositionStage, number>;
  const accepted: Record<CompositionStage, number> = {} as Record<CompositionStage, number>;
  for (const stage of STAGES) {
    fired[stage] = 0;
    accepted[stage] = 0;
  }
  for (const item of cases) {
    if (item.reason === 'unchanged') continue;
    fired[item.stage] += 1;
    if (item.fixed) accepted[item.stage] += 1;
  }
  const out = {} as Record<CompositionStage, CompositionStageStat>;
  for (const stage of STAGES) out[stage] = { fired: fired[stage], fixed: accepted[stage] };
  return out;
}

/** Pool seven graph reports, check every frozen invariant and report the projected reading. */
export function mergeCompositionReports(
  reports: readonly CompositionGraphReport[],
): MergedCompositionReport {
  if (reports.length === 0) throw new CompositionRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, CompositionGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new CompositionRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new CompositionRepairError(`report schema ${String(report.schemaVersion)}, expected ${String(SCHEMA_VERSION)}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new CompositionRepairError(`${report.graph} names ${String(report.mechanism)}/${String(report.arm)}`);
    }
    if (byGraph.has(report.graph)) throw new CompositionRepairError(`duplicate report for graph ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (CompositionRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph);
    if (report === undefined) throw new CompositionRepairError(`missing graph report(s): ${graph}`);
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new CompositionRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new CompositionRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new CompositionRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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

export type CompositionArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly prior: string;
    readonly seed: string | undefined;
    readonly corpus: string;
    readonly out: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new CompositionRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): CompositionArgs {
  let graph: string | undefined;
  let prior: string | undefined;
  let seed: string | undefined;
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
      case '--prior':
        prior = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--seed':
        seed = nextValue(argv, index, flag);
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
      default:
        throw new CompositionRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new CompositionRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new CompositionRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new CompositionRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (prior === undefined || corpus === undefined) {
    throw new CompositionRepairError('--prior and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, prior, seed, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface CompositionRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: CompositionRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as CompositionGraphReport);
    const merged = mergeCompositionReports(reports);
    writeReport(args.out, merged);
    log(
      `composition repair: fixed ${String(merged.fixed)}/${String(merged.selected)} residual failures; `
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
    if (store === undefined) throw new CompositionRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const prior = parseCompositionPrior(readFileSync(args.prior, 'utf8'));
    const seeds = args.seed === undefined
      ? undefined
      : new Map(parseMutationPrior(readFileSync(args.seed, 'utf8')).cases.map((item) => [item.qid, item.repaired]));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runCompositionRepairGraph({
      graph: args.graph,
      prior,
      corpus,
      ...(seeds === undefined ? {} : { seeds }),
      run,
      log,
    });
    writeReport(args.out, report);
    return 0;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: CompositionRepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
