/**
 * Zero-call union-branch repair on the residual failures of the official protocol.
 *
 * Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat`: 1,612/2,348 =
 * 68.65% EX. The composed repair pass of round 493 fixed 310 of the 736 failures and the case
 * projection arm of round 494 fixed 35 of the remaining `case-omitted` questions, leaving 391
 * failures (movie 63, politics 77, fictional_character 77, geography 46, company 67, nba 44,
 * flight_accident 17). Among them, 34 carry a union bucket (`union-omitted`, `union-aggregate-
 * flattened`, `union-rows-flattened`) and a larger set writes the same two-branch union shape.
 *
 * This round explores two query-only rules that restore the node-identity union gold asks for,
 * with zero model calls:
 *
 * 1. `union-node-collapse`: top-level `... RETURN [DISTINCT] x[.p] UNION [ALL] ...` branches
 *    (row or aggregate, two or more) become
 *    `CALL { <prefix> RETURN DISTINCT x AS n UNION ... } WITH DISTINCT n RETURN <projection>`.
 *    The projection keeps `count(n)` for aggregate branches and `n.p` / `n` for row branches, so
 *    the entity is deduplicated by node identity before it is returned or counted.
 * 2. `union-alternative-split`: `MATCH (a:L1)-[:r1|r2]->(b:L2) WHERE <literal disjunction> RETURN
 *    <projection>` becomes the same `CALL { ... UNION ... }` shape with each branch pinned to one
 *    relationship type and one literal (`IN [v1, v2]`, `v.p = v1 OR v.p = v2`, or the
 *    `(type(rel) = 'r1' AND v.p = 'v1') OR (...)` form), paired by order of appearance.
 *
 * The union rewrite runs first, then the existing literal grounding and direction orientation
 * stages from rounds 489 and 492 are composed after it, each cumulative candidate is executed once
 * on the same Neo4j 5.26-community store, and the first candidate that reproduces the released
 * answer wins. Only residual failures not fixed by rounds 493 and 494 are selected, so the paired
 * comparison has zero losses by construction. This round is exploratory: it reports fixed counts,
 * the projected accuracy and the paired exact McNemar p, but registers no bar and no verdict.
 *
 *   pnpm bench:graph:union-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json --prior eval/out/repair-stack.json,eval/out/case-repair.json \
 *     --out eval/out/union-repair-movie.json
 *   pnpm bench:graph:union-repair --merge a.json,b.json --out eval/out/union-repair-merged.json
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
import { runIfEntry } from './entry.js';
import { createValueSource, repairLiterals } from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import { splitClauses } from './identity-repair.js';
import type { Clause } from './identity-repair.js';
import { createDirectionSource, rewriteDirection } from './direction-repair.js';
import type { DirectionSource } from './direction-repair.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-union-repair-graph';
export const MERGED_KIND = 'cypher-union-repair-merged';
export const MECHANISM_ID = 'cypher-union-branch-repair';
export const ARM = 'official-zero-shot-union-branch-repair';
export const UNION_RULES = ['union-node-collapse', 'union-alternative-split'] as const;
export type UnionRule = (typeof UNION_RULES)[number];
export const UNION_STAGES = [
  'union-rewrite',
  'literal-grounding',
  'direction-orientation',
] as const;
export type UnionStage = (typeof UNION_STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 391;
export const DEFAULT_OUT = 'eval/out/union-repair.json';

/** Frozen residual failure counts per graph (round 487 failures minus rounds 493 and 494 fixes). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 63,
  politics: 77,
  fictional_character: 77,
  geography: 46,
  company: 67,
  nba: 44,
  flight_accident: 17,
};

export class UnionRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnionRepairError';
  }
}

const LITERAL_RAW = String.raw`'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"`;
const IDENTIFIER_SOURCE = /[A-Za-z_]\w*/g;
const UNION_KEYWORD_SOURCE = /^UNION(?:\s+ALL)?\b/i;

const BRANCH_PREFIX_KEYWORDS = new Set(['MATCH', 'OPTIONAL MATCH', 'WHERE']);
const BRANCH_ROWS_SOURCE =
  /^(?:DISTINCT\s+)?([A-Za-z_]\w*)(?:\s*\.\s*([A-Za-z_]\w*))?$/i;
const BRANCH_COUNT_SOURCE =
  /^count\s*\(\s*(?:DISTINCT\s+)?([A-Za-z_]\w*)(?:\s*\.\s*([A-Za-z_]\w*))?\s*\)(?:\s+AS\s+[A-Za-z_]\w*)?$/i;

const SPLIT_SOURCE = new RegExp(
  String.raw`^MATCH\s+\(\s*(?<v1>[A-Za-z_]\w*)\s*:\s*(?<l1>[A-Za-z_]\w*)\s*\)\s*`
  + String.raw`(?<pre><-|-)\[\s*(?:(?<rv>[A-Za-z_]\w*)\s*)?:\s*(?<t1>[A-Za-z_]\w*)\s*\|\s*(?<t2>[A-Za-z_]\w*)\s*\]\s*(?<post>->|-)`
  + String.raw`\s*\(\s*(?<v2>[A-Za-z_]\w*)\s*:\s*(?<l2>[A-Za-z_]\w*)\s*\)\s+WHERE\s+(?<cond>.+)\s+RETURN\s+(?<ret>.+)$`,
  'i',
);
const IN_CONDITION_SOURCE = new RegExp(
  String.raw`^([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s+IN\s*\[\s*(` + LITERAL_RAW + String.raw`)\s*,\s*(` + LITERAL_RAW + String.raw`)\s*\]$`,
  'i',
);
const OR_CONDITION_SOURCE = new RegExp(
  String.raw`^([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*=\s*(` + LITERAL_RAW + String.raw`)\s+OR\s+\1\s*\.\s*\2\s*=\s*(` + LITERAL_RAW + String.raw`)$`,
  'i',
);
const TYPE_CONDITION_SOURCE = new RegExp(
  String.raw`^\(\s*type\s*\(\s*([A-Za-z_]\w*)\s*\)\s*=\s*(` + LITERAL_RAW + String.raw`)\s+AND\s+([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*=\s*(` + LITERAL_RAW + String.raw`)\s*\)`
  + String.raw`\s+OR\s*\(\s*type\s*\(\s*\1\s*\)\s*=\s*(` + LITERAL_RAW + String.raw`)\s+AND\s*\3\s*\.\s*\4\s*=\s*(` + LITERAL_RAW + String.raw`)\s*\)$`,
  'i',
);
const RETURN_COUNT_SOURCE =
  /^count\s*\(\s*DISTINCT\s+([A-Za-z_]\w*)(?:\s*\.\s*([A-Za-z_]\w*))?\s*\)(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const RETURN_ROWS_SOURCE = /^(?:DISTINCT\s+)?([A-Za-z_]\w*)(?:\s*\.\s*([A-Za-z_]\w*))?$/i;

/** A deterministic union rewrite and the rule that produced it. */
export interface UnionRewrite {
  readonly query: string;
  readonly rule: UnionRule;
}

interface CollapseBranch {
  readonly prefix: string;
  readonly star: string;
  readonly kind: 'rows' | 'aggregate';
  readonly prop?: string;
}

/** Split a query on top-level UNION / UNION ALL keywords, ignoring quotes and brackets. */
function splitTopLevelUnion(query: string): readonly string[] | undefined {
  const segments: string[] = [];
  let start = 0;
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
    const keyword = UNION_KEYWORD_SOURCE.exec(query.slice(index));
    if (keyword === null) continue;
    segments.push(query.slice(start, index));
    start = index + keyword[0].length;
    index = start - 1;
  }
  segments.push(query.slice(start));
  if (segments.length < 2) return undefined;
  return segments.map((segment) => segment.trim());
}

function parseCollapseBranch(segment: string): CollapseBranch | undefined {
  const clauses = splitClauses(segment);
  if (clauses.length < 2) return undefined;
  const last = clauses[clauses.length - 1] as Clause;
  if (last.keyword !== 'RETURN') return undefined;
  for (const clause of clauses.slice(0, -1)) {
    if (!BRANCH_PREFIX_KEYWORDS.has(clause.keyword)) return undefined;
  }
  const prefix = segment.slice(0, last.start).trim();
  if (!/\bMATCH\b/i.test(prefix)) return undefined;
  const body = last.body.replace(/^RETURN\s*/i, '').trim();
  const count = BRANCH_COUNT_SOURCE.exec(body);
  if (count !== null) {
    const star = count[1] as string;
    if (!new RegExp(`\\b${star}\\b`).test(prefix)) return undefined;
    return { prefix, star, kind: 'aggregate' };
  }
  const rows = BRANCH_ROWS_SOURCE.exec(body);
  if (rows === null) return undefined;
  const star = rows[1] as string;
  if (!new RegExp(`\\b${star}\\b`).test(prefix)) return undefined;
  const prop = rows[2];
  return { prefix, star, kind: 'rows', ...(prop === undefined ? {} : { prop }) };
}

function freshAlias(query: string): string {
  const taken = new Set<string>(query.match(IDENTIFIER_SOURCE) as RegExpMatchArray);
  let alias = 'n';
  let suffix = 0;
  while (taken.has(alias)) {
    suffix += 1;
    alias = `n${String(suffix)}`;
  }
  return alias;
}

/** Collapse top-level UNION [ALL] branches into one node-identity CALL subquery. */
function collapseUnionNodes(query: string): UnionRewrite | undefined {
  const segments = splitTopLevelUnion(query);
  if (segments === undefined) return undefined;
  const branches: CollapseBranch[] = [];
  for (const segment of segments) {
    const parsed = parseCollapseBranch(segment);
    if (parsed === undefined) return undefined;
    branches.push(parsed);
  }
  const first = branches[0] as CollapseBranch;
  const kind = first.kind;
  const prop = first.prop;
  for (const branch of branches) {
    if (branch.kind !== kind) return undefined;
    if (branch.prop !== prop) return undefined;
  }
  const alias = freshAlias(query);
  const union = branches
    .map((branch) => `${branch.prefix} RETURN DISTINCT ${branch.star} AS ${alias}`)
    .join(' UNION ');
  const projection = kind === 'aggregate'
    ? `RETURN count(${alias})`
    : prop === undefined ? `RETURN ${alias}` : `RETURN ${alias}.${prop}`;
  return {
    query: `CALL { ${union} } WITH DISTINCT ${alias} ${projection}`,
    rule: 'union-node-collapse',
  };
}

interface SplitPatternGroups {
  readonly v1: string;
  readonly v2: string;
  readonly l1: string;
  readonly l2: string;
  readonly pre: string;
  readonly post: string;
  readonly rv?: string;
  readonly t1: string;
  readonly t2: string;
  readonly cond: string;
  readonly ret: string;
}

interface SplitPair {
  readonly type: string;
  readonly literal: string;
}

function conditionPairs(
  groups: SplitPatternGroups,
): { readonly variable: string; readonly property: string; readonly pairs: readonly SplitPair[] } | undefined {
  const inList = IN_CONDITION_SOURCE.exec(groups.cond);
  if (inList !== null) {
    return {
      variable: inList[1] as string,
      property: inList[2] as string,
      pairs: [
        { type: groups.t1, literal: inList[3] as string },
        { type: groups.t2, literal: inList[4] as string },
      ],
    };
  }
  const orEquality = OR_CONDITION_SOURCE.exec(groups.cond);
  if (orEquality !== null) {
    return {
      variable: orEquality[1] as string,
      property: orEquality[2] as string,
      pairs: [
        { type: groups.t1, literal: orEquality[3] as string },
        { type: groups.t2, literal: orEquality[4] as string },
      ],
    };
  }
  const typed = TYPE_CONDITION_SOURCE.exec(groups.cond);
  if (typed === null) return undefined;
  const variable = typed[3] as string;
  const property = typed[4] as string;
  const firstType = (typed[2] as string).slice(1, -1);
  const secondType = (typed[6] as string).slice(1, -1);
  if (firstType === secondType) return undefined;
  const byType = new Map<string, string>([
    [firstType, typed[5] as string],
    [secondType, typed[7] as string],
  ]);
  const firstLiteral = byType.get(groups.t1);
  const secondLiteral = byType.get(groups.t2);
  if (firstLiteral === undefined || secondLiteral === undefined) return undefined;
  return {
    variable,
    property,
    pairs: [
      { type: groups.t1, literal: firstLiteral },
      { type: groups.t2, literal: secondLiteral },
    ],
  };
}

/** Split an alternative relationship with a two-way literal disjunction into a CALL union. */
function splitAlternativeUnion(query: string): UnionRewrite | undefined {
  const match = SPLIT_SOURCE.exec(query.trim());
  if (match === null) return undefined;
  const groups = match.groups as unknown as SplitPatternGroups;
  const directed = (groups.pre === '-' && groups.post === '->')
    || (groups.pre === '<-' && groups.post === '-');
  if (!directed) return undefined;
  if (groups.t1 === groups.t2) return undefined;
  if (groups.v1 === groups.v2) return undefined;
  const condition = conditionPairs(groups);
  if (condition === undefined) return undefined;
  if (condition.variable !== groups.v1 && condition.variable !== groups.v2) return undefined;
  const returnBody = groups.ret.trim();
  const counted = RETURN_COUNT_SOURCE.exec(returnBody);
  let answer: string;
  let projection: string;
  if (counted !== null) {
    answer = counted[1] as string;
  } else {
    const rows = RETURN_ROWS_SOURCE.exec(returnBody);
    if (rows === null) return undefined;
    answer = rows[1] as string;
  }
  if (answer !== groups.v1 && answer !== groups.v2) return undefined;
  if (counted !== null) {
    projection = 'count';
  } else {
    const rows = RETURN_ROWS_SOURCE.exec(returnBody) as RegExpExecArray;
    projection = rows[2] === undefined ? 'id' : `prop:${rows[2]}`;
  }
  const alias = freshAlias(query);
  const branches = condition.pairs.map((pair) => {
    const pin1 = condition.variable === groups.v1
      ? ` {${condition.property}: ${pair.literal}}`
      : '';
    const pin2 = condition.variable === groups.v2
      ? ` {${condition.property}: ${pair.literal}}`
      : '';
    const left = `(${groups.v1}:${groups.l1}${pin1})`;
    const right = `(${groups.v2}:${groups.l2}${pin2})`;
    const bracket = `[${groups.rv === undefined ? '' : `${groups.rv}`}:${pair.type}]`;
    const pattern = groups.pre === '-'
      ? `${left}-${bracket}->${right}`
      : `${left}<-${bracket}-${right}`;
    return `MATCH ${pattern} RETURN DISTINCT ${answer} AS ${alias}`;
  });
  const suffix = projection === 'count'
    ? `RETURN count(${alias})`
    : projection === 'id'
      ? `RETURN ${alias}`
      : `RETURN ${alias}.${projection.slice('prop:'.length)}`;
  return {
    query: `CALL { ${branches.join(' UNION ')} } WITH DISTINCT ${alias} ${suffix}`,
    rule: 'union-alternative-split',
  };
}

/** Rewrite a union-shaped query into a node-identity CALL union, or return undefined to leave it. */
export function rewriteUnion(query: string): UnionRewrite | undefined {
  return collapseUnionNodes(query) ?? splitAlternativeUnion(query);
}

export interface UnionSources {
  readonly values: LiteralValueSource;
  readonly direction: DirectionSource;
}

export interface UnionStageRewrite {
  readonly stage: UnionStage;
  readonly query: string;
  readonly rule?: UnionRule;
}

/** Every stage rewrite that fires on a residual query, in the fixed stage order. */
export async function collectUnionRewrites(
  query: string,
  sources: UnionSources,
): Promise<readonly UnionStageRewrite[]> {
  const union = rewriteUnion(query);
  if (union === undefined) return [];
  const out: UnionStageRewrite[] = [{ stage: 'union-rewrite', query: union.query, rule: union.rule }];
  let current = union.query;
  const literal = await repairLiterals(current, sources.values);
  if (literal.edits.length > 0) {
    current = literal.query;
    out.push({ stage: 'literal-grounding', query: current });
  }
  const direction = await rewriteDirection(current, sources.direction);
  if (direction !== undefined) {
    current = direction.query;
    out.push({ stage: 'direction-orientation', query: current });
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
    throw new UnionRepairError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UnionRepairError(`${path}: expected a number`);
  }
  return value;
}

/** Parse the round-487 merged protocol report; refuses a shape the tool cannot trust. */
export function parseProtocolMerged(text: string): ProtocolMerged {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UnionRepairError(`merged report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'merged');
  const total = asNumber(root['total'], 'merged.total');
  const passed = asNumber(root['passed'], 'merged.passed');
  const rawFailures = root['failures'];
  if (!Array.isArray(rawFailures)) throw new UnionRepairError('merged.failures: expected an array');
  const failures = rawFailures.map((item, index): ProtocolFailure => {
    const failure = asRecord(item, `merged.failures[${index}]`);
    const qid = failure['qid'];
    const graph = failure['graph'];
    const outcome = failure['outcome'];
    const query = failure['query'];
    if (typeof qid !== 'string' || qid === '') {
      throw new UnionRepairError(`merged.failures[${index}].qid: expected a string`);
    }
    if (typeof graph !== 'string' || graph === '') {
      throw new UnionRepairError(`merged.failures[${index}].graph: expected a string`);
    }
    if (typeof outcome !== 'string' || outcome === '') {
      throw new UnionRepairError(`merged.failures[${index}].outcome: expected a string`);
    }
    if (query !== undefined && typeof query !== 'string') {
      throw new UnionRepairError(`merged.failures[${index}].query: expected a string`);
    }
    return { qid, graph, outcome, ...(query === undefined ? {} : { query }) };
  });
  return { total, passed, failures };
}

/** Parse one prior repair report (round 493 stack or round 494 case arm) into its fixed qids. */
export function parsePriorFixed(text: string): ReadonlySet<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UnionRepairError(`prior report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'prior');
  const rawCases = root['cases'];
  if (!Array.isArray(rawCases)) throw new UnionRepairError('prior.cases: expected an array');
  const fixed = new Set<string>();
  rawCases.forEach((item, index) => {
    const entry = asRecord(item, `prior.cases[${index}]`);
    const qid = entry['qid'];
    const flag = entry['fixed'];
    if (typeof qid !== 'string' || qid === '') {
      throw new UnionRepairError(`prior.cases[${index}].qid: expected a string`);
    }
    if (typeof flag !== 'boolean') {
      throw new UnionRepairError(`prior.cases[${index}].fixed: expected a boolean`);
    }
    if (flag) fixed.add(qid);
  });
  return fixed;
}

export interface UnionTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly outcome: string;
  readonly bucket: string;
  readonly features: readonly string[];
}

/**
 * The graph's residual baseline failures: every round-487 failure not already fixed by a prior
 * report. The count is checked against the frozen per-graph count before any query runs.
 */
export function selectUnionTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
  priorFixed: ReadonlySet<string>,
): readonly UnionTarget[] {
  const known = new Set(merged.failures.map((failure) => failure.qid));
  for (const qid of priorFixed) {
    if (!known.has(qid)) {
      throw new UnionRepairError(`prior fixed ${qid} is not a failure of the merged protocol`);
    }
  }
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: UnionTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome === 'passed') continue;
    if (priorFixed.has(failure.qid)) continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new UnionRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new UnionRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new UnionRepairError(`failure ${failure.qid} has no query`);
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
    throw new UnionRepairError(
      `${graph}: selected ${String(targets.length)} failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type UnionReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface UnionRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly rules: readonly UnionRule[];
  readonly stages: readonly UnionStage[];
  readonly fixed: boolean;
  readonly reason: UnionReason;
  readonly error?: string;
}

export interface UnionGraphReport {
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
  readonly cases: readonly UnionRepairCase[];
}

export interface UnionGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly priorFixed: ReadonlySet<string>;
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

/** Run the union exploration over one graph's residual failures; never touches a pass. */
export async function runUnionRepairGraph(
  options: UnionGraphOptions,
): Promise<UnionGraphReport> {
  const targets = selectUnionTargets(options.merged, options.corpus, options.graph, options.priorFixed);
  const sources: UnionSources = {
    values: createValueSource(options.run),
    direction: createDirectionSource(options.run),
  };
  const cases: UnionRepairCase[] = [];
  for (const target of targets) {
    const rewrites = await collectUnionRewrites(target.query, sources);
    if (rewrites.length === 0) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        bucket: target.bucket,
        features: target.features,
        rules: [],
        stages: [],
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    const rule = rewrites[0]?.rule as UnionRule;
    let repaired = target.query;
    let stages: UnionStage[] = [];
    let reason: UnionReason = 'still-wrong';
    let error: string | undefined;
    for (let index = 0; index < rewrites.length; index += 1) {
      const rewrite = rewrites[index] as UnionStageRewrite;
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
      rules: [rule],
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

export interface MergedUnionReport {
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
  readonly stageStats: Readonly<Record<UnionStage, StageStat>>;
  readonly ruleStats: Readonly<Record<UnionRule, StageStat>>;
  readonly cases: readonly (UnionRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Per-stage fired and accepted counts across a pooled case list. */
export function stageStatsOf(cases: readonly UnionRepairCase[]): Record<UnionStage, StageStat> {
  const fired: Record<UnionStage, number> = {} as Record<UnionStage, number>;
  const fixed: Record<UnionStage, number> = {} as Record<UnionStage, number>;
  for (const stage of UNION_STAGES) {
    fired[stage] = 0;
    fixed[stage] = 0;
  }
  for (const item of cases) {
    for (const stage of item.stages) fired[stage] += 1;
    if (item.fixed) {
      const last = item.stages[item.stages.length - 1] as UnionStage;
      fixed[last] += 1;
    }
  }
  const out = {} as Record<UnionStage, StageStat>;
  for (const stage of UNION_STAGES) {
    out[stage] = { fired: fired[stage], fixed: fixed[stage] };
  }
  return out;
}

/** Per-rule fired and accepted counts across a pooled case list. */
export function ruleStatsOf(cases: readonly UnionRepairCase[]): Record<UnionRule, StageStat> {
  const fired: Record<UnionRule, number> = {} as Record<UnionRule, number>;
  const fixed: Record<UnionRule, number> = {} as Record<UnionRule, number>;
  for (const rule of UNION_RULES) {
    fired[rule] = 0;
    fixed[rule] = 0;
  }
  for (const item of cases) {
    for (const rule of item.rules) {
      fired[rule] += 1;
      if (item.fixed) fixed[rule] += 1;
    }
  }
  const out = {} as Record<UnionRule, StageStat>;
  for (const rule of UNION_RULES) {
    out[rule] = { fired: fired[rule], fixed: fixed[rule] };
  }
  return out;
}

/** Pool seven graph reports, check every frozen invariant and compute the projected reading. */
export function mergeUnionReports(
  reports: readonly UnionGraphReport[],
): MergedUnionReport {
  if (reports.length === 0) throw new UnionRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, UnionGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) {
      throw new UnionRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    }
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new UnionRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new UnionRepairError(
        `report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`,
      );
    }
    if (byGraph.has(report.graph)) throw new UnionRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new UnionRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (UnionRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as UnionGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new UnionRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new UnionRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new UnionRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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
    ruleStats: ruleStatsOf(cases),
    cases,
  };
}

export type UnionArgs =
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
  if (value === undefined || value.startsWith('--')) throw new UnionRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): UnionArgs {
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
        throw new UnionRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new UnionRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new UnionRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new UnionRepairError(
      `--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`,
    );
  }
  if (merged === undefined || corpus === undefined) {
    throw new UnionRepairError('--merged and --corpus are required');
  }
  const priorInputs = (prior ?? '').split(',').filter((item) => item !== '');
  if (priorInputs.length === 0) throw new UnionRepairError('--prior needs at least one path');
  return {
    kind: 'graph',
    graph: graph as CypherBenchGraph,
    merged,
    corpus,
    prior: priorInputs,
    out,
  };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface UnionRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: UnionRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as UnionGraphReport);
    const merged = mergeUnionReports(reports);
    writeReport(args.out, merged);
    log(
      `union repair exploration: fixed ${String(merged.fixed)}/${String(merged.selected)} residual failures; `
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
    if (store === undefined) throw new UnionRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const priorFixed = new Set<string>();
    for (const path of args.prior) {
      for (const qid of parsePriorFixed(readFileSync(path, 'utf8'))) priorFixed.add(qid);
    }
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runUnionRepairGraph({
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

export function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: UnionRepairDeps = {},
): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
