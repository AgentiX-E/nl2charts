/**
 * Zero-call structural repair on the residual failures of the official protocol.
 *
 * Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat`: 1,612/2,348 =
 * 68.65% EX. Three zero-call passes repaired disjoint slices of the 736 failures — composed
 * stack (round 493, 310 fixed), case projection (round 494, 35 fixed) and union branch (round
 * 495, 36 fixed) — leaving 355 failures (movie 56, politics 75, fictional_character 67, geography
 * 40, company 63, nba 38, flight_accident 16). Five residual buckets share the same cause: the
 * prediction writes a query that differs from the reference only in shape — an extra WHERE
 * predicate the pattern already enforces, a MATCH where the reference aggregates optionally, a
 * projected property instead of the node identity, or auxiliary columns beside the answer.
 *
 * This round explores seven query-only rules that restore that shape, with zero model calls:
 *
 * 1. `count-node-projection`: `count(DISTINCT x.p)` becomes `count(DISTINCT x)` when `x` is a
 *    node variable, so homonymous nodes are counted by identity rather than by property value.
 * 2. `predicate-relaxation`: a WHERE whose every top-level conjunct is a relaxable guard —
 *    node-variable disequality, `x.p <> 'literal'`, `x.p IS NOT NULL`, or a start/end year
 *    interval comparison — is dropped.
 * 3. `optional-match-promotion`: the last MATCH clause of a multi-clause query becomes
 *    `OPTIONAL MATCH` so a filtered entity keeps its zero-count row.
 * 4. `distinct-node-wrap`: a final RETURN projected on one node variable gains `WITH DISTINCT x`
 *    in front (and drops a redundant `RETURN DISTINCT`), both for row projections and for a
 *    single aggregate over that node.
 * 5. `unwind-list-projection`: a single `RETURN x.p [AS a]` on a node property becomes
 *    `UNWIND x.p AS prop RETURN DISTINCT prop` (a list-valued property expanded to its distinct
 *    scalar values, after the node dedup that rule 4 adds).
 * 6. `return-case-trim`: a multi-item RETURN whose last item is a `CASE ... END AS alias`
 *    expression projects only that CASE item.
 * 7. `return-first-column-trim`: a multi-item non-aggregate RETURN projects only its first item.
 *
 * Rules run in that fixed order and each fired rule is a cumulative candidate. For every prefix
 * candidate, the round-489 literal grounding, round-490/491 identity restoration and round-492
 * direction orientation stages are also composed (read-only store lookups), so a shape rewrite
 * that needs one of them is judged too. Every candidate is executed once on the same Neo4j
 * 5.26-community store and judged with the same `rowsAgree` rule and the same `orderMatters` rule
 * as the benchmark. Only residual failures not fixed by the prior three rounds are selected, so
 * the paired comparison has zero losses by construction.
 * This round is exploratory: it reports fixed counts, the projected accuracy and the paired exact
 * McNemar p, but registers no bar and no verdict.
 *
 *   pnpm bench:graph:shape-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json \
 *     --prior eval/out/repair-stack.json,eval/out/case-repair.json,eval/out/union-repair.json \
 *     --out eval/out/shape-repair-movie.json
 *   pnpm bench:graph:shape-repair --merge a.json,b.json --out eval/out/shape-repair-merged.json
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
import { splitClauses, topLevelItems, nodeVariables, rewriteIdentity } from './identity-repair.js';
import type { Clause } from './identity-repair.js';
import { createValueSource, repairLiterals } from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import { createDirectionSource, rewriteDirection } from './direction-repair.js';
import type { DirectionSource } from './direction-repair.js';
import { parsePriorFixed, parseProtocolMerged } from './union-repair.js';
import type { ProtocolMerged } from './union-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-shape-repair-graph';
export const MERGED_KIND = 'cypher-shape-repair-merged';
export const MECHANISM_ID = 'cypher-structural-shape-repair';
export const ARM = 'official-zero-shot-structural-shape-repair';
export const SHAPE_RULES = [
  'count-node-projection',
  'predicate-relaxation',
  'optional-match-promotion',
  'distinct-node-wrap',
  'unwind-list-projection',
  'return-case-trim',
  'return-first-column-trim',
] as const;
export type ShapeRule = (typeof SHAPE_RULES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 355;
export const DEFAULT_OUT = 'eval/out/shape-repair.json';

/** Frozen residual failure counts per graph (round 487 failures minus rounds 493, 494 and 495). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 56,
  politics: 75,
  fictional_character: 67,
  geography: 40,
  company: 63,
  nba: 38,
  flight_accident: 16,
};

export class ShapeRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShapeRepairError';
  }
}

const AGGREGATE_SOURCE = /\b(?:count|sum|avg|min|max|collect)\s*\(/i;
const RETURN_CASE_SOURCE = /^CASE\b[\s\S]*\bEND(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const UNWIND_ITEM_SOURCE = /^([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const ITEM_SOURCE = /^([A-Za-z_]\w*)(?:\s*\.\s*[A-Za-z_]\w*)?(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const AGGREGATE_ITEM_SOURCE =
  /^(?:avg|sum|min|max|count)\s*\(\s*(?:DISTINCT\s+)?([A-Za-z_]\w*)(?:\s*\.\s*[A-Za-z_]\w*)*\s*\)(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const COUNT_PROPERTY_SOURCE = /\bcount\s*\(\s*DISTINCT\s+([A-Za-z_]\w*)\s*\.\s*[A-Za-z_]\w*\s*\)/gi;
const IDENT_DISEQUALITY_SOURCE = /^[A-Za-z_]\w*\s*(?:<>|!=)\s*[A-Za-z_]\w*$/;
const NOT_NULL_SOURCE = /^[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)?\s+IS\s+NOT\s+NULL$/i;
const PROPERTY_LITERAL_DISEQUALITY_SOURCE = new RegExp(
  String.raw`^[A-Za-z_]\w*\s*\.\s*[A-Za-z_]\w*\s*(?:<>|!=)\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$`,
);
const YEAR_INTERVAL_SOURCE =
  /^[A-Za-z_]\w*\s*\.\s*(?:start_year|end_year)\s*(?:<=|>=|<|>)\s*[A-Za-z_]\w*\s*\.\s*(?:start_year|end_year)$/i;

/** Split a boolean body on top-level `AND` keywords, through brackets and quoted text. */
export function splitConjuncts(body: string): readonly string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index] as string;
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
    if (depth === 0 && /^AND\b/i.test(body.slice(index)) && !/[A-Za-z0-9_]/.test(body[index - 1] ?? '')) {
      out.push(body.slice(start, index).trim());
      start = index + 3;
      index += 2;
    }
  }
  out.push(body.slice(start).trim());
  return out.filter((part) => part !== '');
}

function joinClauses(clauses: readonly Clause[]): string {
  return clauses.map((clause) => clause.body).join(' ');
}

function topLevelKeyword(query: string, keyword: string): readonly Clause[] {
  return splitClauses(query).filter((clause) => clause.keyword === keyword);
}

/** Split the body of a RETURN clause into its optional DISTINCT flag and projection items. */
export function returnProjection(body: string): {
  readonly distinct: boolean;
  readonly content: string;
  readonly items: readonly string[];
} | undefined {
  const match = /^RETURN\s+/i.exec(body);
  if (match === null) return undefined;
  const rest = body.slice(match[0].length).trim();
  const distinct = /^DISTINCT\b/i.test(rest);
  const content = distinct ? rest.replace(/^DISTINCT\s+/i, '').trim() : rest;
  const items = topLevelItems(content);
  return { distinct, content, items };
}

function replaceReturn(query: string, replacement: string, distinct: boolean): string {
  const clauses = splitClauses(query);
  return joinClauses(clauses.map((clause) => (
    clause.keyword === 'RETURN'
      ? { ...clause, body: `RETURN ${distinct ? 'DISTINCT ' : ''}${replacement}` }
      : clause
  )));
}

/** 1. `count(DISTINCT x.p)` -> `count(DISTINCT x)` when x is bound as a node variable. */
export function rewriteCountNode(query: string): string | undefined {
  const nodes = nodeVariables(query);
  let changed = false;
  const next = query.replace(COUNT_PROPERTY_SOURCE, (whole, variable: string) => {
    if (!nodes.has(variable)) return whole;
    changed = true;
    return `count(DISTINCT ${variable})`;
  });
  return changed ? next : undefined;
}

function isRelaxablePredicate(conjunct: string): boolean {
  return IDENT_DISEQUALITY_SOURCE.test(conjunct)
    || NOT_NULL_SOURCE.test(conjunct)
    || PROPERTY_LITERAL_DISEQUALITY_SOURCE.test(conjunct)
    || YEAR_INTERVAL_SOURCE.test(conjunct);
}

/** 2. Drop a WHERE clause whose every top-level conjunct is a relaxable guard. */
export function rewritePredicateRelaxation(query: string): string | undefined {
  const clauses = splitClauses(query);
  const whereIndices = clauses
    .map((clause, index) => (clause.keyword === 'WHERE' ? index : -1))
    .filter((index) => index !== -1);
  if (whereIndices.length !== 1) return undefined;
  const whereIndex = whereIndices[0] as number;
  const body = (clauses[whereIndex] as Clause).body.replace(/^WHERE\b/i, '').trim();
  const conjuncts = splitConjuncts(body);
  if (conjuncts.length === 0 || !conjuncts.every(isRelaxablePredicate)) return undefined;
  return joinClauses(clauses.filter((_clause, index) => index !== whereIndex));
}

/** 3. Promote the last MATCH clause to OPTIONAL MATCH when earlier clauses can drive the row. */
export function rewriteOptionalMatch(query: string): string | undefined {
  if (/\bOPTIONAL\s+MATCH\b/i.test(query) || /\bCALL\s*\{/i.test(query)) return undefined;
  const clauses = splitClauses(query);
  let lastMatch = -1;
  let returnIndex = -1;
  for (let index = 0; index < clauses.length; index += 1) {
    const keyword = (clauses[index] as Clause).keyword;
    if (keyword === 'MATCH') lastMatch = index;
    if (keyword === 'RETURN') returnIndex = index;
  }
  if (lastMatch <= 0 || returnIndex <= lastMatch) return undefined;
  const earlier = clauses.slice(0, lastMatch).some((item) => item.keyword === 'MATCH' || item.keyword === 'WITH');
  if (!earlier) return undefined;
  return joinClauses(clauses.map((clause, index) => (
    index === lastMatch
      ? { ...clause, body: clause.body.replace(/^MATCH\b/i, 'OPTIONAL MATCH') }
      : clause
  )));
}

/** 4. Keep only the trailing `CASE ... END` projection of a multi-item non-aggregate RETURN. */
export function rewriteReturnCaseTrim(query: string): string | undefined {
  const returns = topLevelKeyword(query, 'RETURN');
  if (returns.length !== 1) return undefined;
  const projection = returnProjection((returns[0] as Clause).body);
  if (projection === undefined || projection.items.length < 2) return undefined;
  if (projection.items.some((item) => AGGREGATE_SOURCE.test(item))) return undefined;
  const last = projection.items[projection.items.length - 1] as string;
  if (!RETURN_CASE_SOURCE.test(last)) return undefined;
  return replaceReturn(query, last, projection.distinct);
}

/** 5. Keep only the first projection item of a multi-item non-aggregate RETURN. */
export function rewriteReturnFirstColumnTrim(query: string): string | undefined {
  const returns = topLevelKeyword(query, 'RETURN');
  if (returns.length !== 1) return undefined;
  const projection = returnProjection((returns[0] as Clause).body);
  if (projection === undefined || projection.items.length < 2) return undefined;
  if (projection.items.some((item) => AGGREGATE_SOURCE.test(item))) return undefined;
  const first = projection.items[0] as string;
  if (RETURN_CASE_SOURCE.test(first)) return undefined;
  return replaceReturn(query, first, projection.distinct);
}

function orderByReferencesOnly(query: string, variable: string): boolean {
  for (const clause of topLevelKeyword(query, 'ORDER BY')) {
    const body = clause.body.replace(/^ORDER\s+BY\b/i, '').replace(new RegExp(String.raw`\b${variable}\s*\.\s*[A-Za-z_]\w*`, 'g'), ' ');
    const tokens = body.match(/[A-Za-z_]\w*/g) ?? [];
    if (tokens.some((token) => token.toUpperCase() !== 'ASC' && token.toUpperCase() !== 'DESC')) return false;
  }
  return true;
}

/** 6. Wrap a single-node RETURN in `WITH DISTINCT x`, mirroring node-identity dedup. */
export function rewriteDistinctNodeWrap(query: string): string | undefined {
  const clauses = splitClauses(query);
  const returnIndex = clauses.findIndex((clause) => clause.keyword === 'RETURN');
  if (returnIndex === -1) return undefined;
  if (clauses.filter((clause) => clause.keyword === 'RETURN').length !== 1) return undefined;
  const returnClause = clauses[returnIndex] as Clause;
  const projection = returnProjection(returnClause.body);
  if (projection === undefined || projection.items.length === 0) return undefined;
  const nodes = nodeVariables(query);
  let variable: string | undefined;
  if (projection.items.length === 1 && AGGREGATE_SOURCE.test(projection.items[0] as string)) {
    const match = AGGREGATE_ITEM_SOURCE.exec(projection.items[0] as string);
    if (match === null) return undefined;
    variable = match[1] as string;
  } else {
    for (const item of projection.items) {
      if (AGGREGATE_SOURCE.test(item)) return undefined;
      const match = ITEM_SOURCE.exec(item);
      if (match === null) return undefined;
      const name = match[1] as string;
      if (variable === undefined) variable = name;
      else if (variable !== name) return undefined;
    }
  }
  if (variable === undefined || !nodes.has(variable)) return undefined;
  const previous = clauses[returnIndex - 1];
  if (previous !== undefined && previous.keyword === 'WITH'
    && new RegExp(String.raw`^WITH\s+DISTINCT\s+${variable}\b`, 'i').test(previous.body)) {
    return undefined;
  }
  if (!orderByReferencesOnly(query, variable)) return undefined;
  const next = [...clauses];
  next.splice(returnIndex, 0, {
    keyword: 'WITH',
    start: returnClause.start,
    body: `WITH DISTINCT ${variable}`,
  });
  next[returnIndex + 1] = {
    ...returnClause,
    body: `RETURN ${projection.content}`,
  };
  return joinClauses(next);
}

/** 5. Unwind a single node-list projection and return its distinct scalar values. */
export function rewriteUnwindListProjection(query: string): string | undefined {
  const clauses = splitClauses(query);
  const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
  if (returns.length !== 1) return undefined;
  if (clauses.some((clause) => clause.keyword === 'ORDER BY' || clause.keyword === 'LIMIT')) return undefined;
  const returnIndex = clauses.findIndex((clause) => clause.keyword === 'RETURN');
  const projection = returnProjection((clauses[returnIndex] as Clause).body);
  if (projection === undefined || projection.items.length !== 1) return undefined;
  const match = UNWIND_ITEM_SOURCE.exec(projection.items[0] as string);
  if (match === null) return undefined;
  const variable = match[1] as string;
  const property = match[2] as string;
  if (!nodeVariables(query).has(variable)) return undefined;
  const alias = /\bprop\b/.test(query) ? 'prop_value' : 'prop';
  return joinClauses(clauses.map((clause, index) => (
    index === returnIndex
      ? { ...clause, body: `UNWIND ${variable}.${property} AS ${alias} RETURN DISTINCT ${alias}` }
      : clause
  )));
}

export interface ShapeStageRewrite {
  readonly rule: ShapeRule;
  readonly query: string;
}

const RULE_REWRITERS: Readonly<Record<ShapeRule, (query: string) => string | undefined>> = {
  'count-node-projection': rewriteCountNode,
  'predicate-relaxation': rewritePredicateRelaxation,
  'optional-match-promotion': rewriteOptionalMatch,
  'distinct-node-wrap': rewriteDistinctNodeWrap,
  'unwind-list-projection': rewriteUnwindListProjection,
  'return-case-trim': rewriteReturnCaseTrim,
  'return-first-column-trim': rewriteReturnFirstColumnTrim,
};

/** Every stage rewrite that fires on a residual query, cumulative in the fixed rule order. */
export function collectShapeRewrites(query: string): readonly ShapeStageRewrite[] {
  const out: ShapeStageRewrite[] = [];
  let current = query;
  for (const rule of SHAPE_RULES) {
    const next = RULE_REWRITERS[rule](current);
    if (next === undefined) continue;
    current = next;
    out.push({ rule, query: current });
  }
  return out;
}

export const COMPOSED_STAGES = [
  'literal-grounding',
  'identity-restoration',
  'direction-orientation',
] as const;
export type ComposedStage = (typeof COMPOSED_STAGES)[number];

export interface ShapeSources {
  readonly values: LiteralValueSource;
  readonly direction: DirectionSource;
}

export interface ShapeCandidate {
  readonly query: string;
  readonly rule: ShapeRule;
  readonly rules: readonly ShapeRule[];
  readonly stage: 'shape-rule' | ComposedStage;
}

/**
 * Every shape candidate plus the literal-grounding, identity-restoration and direction-orientation
 * stages composed after each prefix, in execution order.
 */
export async function collectShapeCandidates(
  query: string,
  sources: ShapeSources,
): Promise<readonly ShapeCandidate[]> {
  const base = collectShapeRewrites(query);
  if (base.length === 0) return [];
  const out: ShapeCandidate[] = base.map((item, index) => ({
    query: item.query,
    rule: item.rule,
    rules: base.slice(0, index + 1).map((entry) => entry.rule),
    stage: 'shape-rule',
  }));
  for (let index = 0; index < base.length; index += 1) {
    const start = base[index] as ShapeStageRewrite;
    const rules = base.slice(0, index + 1).map((entry) => entry.rule);
    let current = start.query;
    const literal = await repairLiterals(current, sources.values);
    if (literal.edits.length > 0) {
      current = literal.query;
      out.push({ query: current, rule: start.rule, rules, stage: 'literal-grounding' });
    }
    const identity = rewriteIdentity(current);
    if (identity !== undefined) {
      current = identity.query;
      out.push({ query: current, rule: start.rule, rules, stage: 'identity-restoration' });
    }
    const direction = await rewriteDirection(current, sources.direction);
    if (direction !== undefined) {
      current = direction.query;
      out.push({ query: current, rule: start.rule, rules, stage: 'direction-orientation' });
    }
  }
  return out;
}

export interface ShapeTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly outcome: string;
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * The graph's residual baseline failures: every round-487 failure not already fixed by the
 * rounds 493-495 reports. The count is checked against the frozen per-graph count before any
 * query runs.
 */
export function selectShapeTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
  priorFixed: ReadonlySet<string>,
): readonly ShapeTarget[] {
  const known = new Set(merged.failures.map((failure) => failure.qid));
  for (const qid of priorFixed) {
    if (!known.has(qid)) {
      throw new ShapeRepairError(`prior fixed ${qid} is not a failure of the merged protocol`);
    }
  }
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: ShapeTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome === 'passed') continue;
    if (priorFixed.has(failure.qid)) continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new ShapeRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new ShapeRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new ShapeRepairError(`failure ${failure.qid} has no query`);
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
    throw new ShapeRepairError(
      `${graph}: selected ${String(targets.length)} failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type ShapeReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface ShapeRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly rules: readonly ShapeRule[];
  readonly stage: 'shape-rule' | ComposedStage;
  readonly fixed: boolean;
  readonly reason: ShapeReason;
  readonly error?: string;
}

export interface ShapeGraphReport {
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
  readonly cases: readonly ShapeRepairCase[];
}

export interface ShapeGraphOptions {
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

/** Run the structural exploration over one graph's residual failures; never touches a pass. */
export async function runShapeRepairGraph(
  options: ShapeGraphOptions,
): Promise<ShapeGraphReport> {
  const targets = selectShapeTargets(options.merged, options.corpus, options.graph, options.priorFixed);
  const sources: ShapeSources = {
    values: createValueSource(options.run),
    direction: createDirectionSource(options.run),
  };
  const cases: ShapeRepairCase[] = [];
  for (const target of targets) {
    const candidates = await collectShapeCandidates(target.query, sources);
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
    let stage: 'shape-rule' | ComposedStage = 'shape-rule';
    let reason: ShapeReason = 'still-wrong';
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

export interface MergedShapeReport {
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
  readonly ruleStats: Readonly<Record<ShapeRule, StageStat>>;
  readonly cases: readonly (ShapeRepairCase & { readonly graph: CypherBenchGraph })[];
}

export interface StageStat {
  readonly fired: number;
  readonly fixed: number;
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Per-rule fired and accepted counts across a pooled case list. */
export function ruleStatsOf(cases: readonly ShapeRepairCase[]): Record<ShapeRule, StageStat> {
  const fired: Record<ShapeRule, number> = {} as Record<ShapeRule, number>;
  const fixed: Record<ShapeRule, number> = {} as Record<ShapeRule, number>;
  for (const rule of SHAPE_RULES) {
    fired[rule] = 0;
    fixed[rule] = 0;
  }
  for (const item of cases) {
    for (const rule of item.rules) fired[rule] += 1;
    if (item.fixed) {
      const last = item.rules[item.rules.length - 1] as ShapeRule;
      fixed[last] += 1;
    }
  }
  const out = {} as Record<ShapeRule, StageStat>;
  for (const rule of SHAPE_RULES) {
    out[rule] = { fired: fired[rule], fixed: fixed[rule] };
  }
  return out;
}

/** Pool seven graph reports, check every frozen invariant and report the projected reading. */
export function mergeShapeReports(reports: readonly ShapeGraphReport[]): MergedShapeReport {
  if (reports.length === 0) throw new ShapeRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, ShapeGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new ShapeRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new ShapeRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new ShapeRepairError(`report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`);
    }
    if (byGraph.has(report.graph)) throw new ShapeRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new ShapeRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (ShapeRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as ShapeGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new ShapeRepairError(`${graph}: selected ${report.selected}, the frozen count is ${TARGET_BY_GRAPH[graph]}`);
    }
    if (report.cases.length !== report.selected) {
      throw new ShapeRepairError(`${graph}: ${report.cases.length} cases for ${report.selected} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new ShapeRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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
    ruleStats: ruleStatsOf(cases),
    cases,
  };
}

export type ShapeArgs =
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
  if (value === undefined || value.startsWith('--')) throw new ShapeRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): ShapeArgs {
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
        throw new ShapeRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new ShapeRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new ShapeRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new ShapeRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (merged === undefined || corpus === undefined) {
    throw new ShapeRepairError('--merged and --corpus are required');
  }
  const priorPaths = (prior ?? '').split(',').filter((item) => item !== '');
  if (priorPaths.length === 0) throw new ShapeRepairError('--prior needs at least one path');
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, prior: priorPaths, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface ShapeRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: ShapeRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as ShapeGraphReport);
    const merged = mergeShapeReports(reports);
    writeReport(args.out, merged);
    log(
      `shape repair: fixed ${String(merged.fixed)}/${String(merged.selected)} residual failures; `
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
    if (store === undefined) throw new ShapeRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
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
    const report = await runShapeRepairGraph({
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

export function main(argv: readonly string[] = process.argv.slice(2), deps: ShapeRepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
