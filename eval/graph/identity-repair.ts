/**
 * Zero-call node-identity restoration on the identity-collapse failures of the official protocol.
 *
 * Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat`: 1,612/2,348 =
 * 68.65% EX, 690 wrong. Round 488 bucketed all 690 without a model call: 153 of them (22.17%) are
 * `identity-collapse`, where the human query dedups or groups by a whole node variable while the
 * prediction does it on a projected scalar property, merging homonyms or double-counting
 * multiplicities. Round 489 repaired the 190 literal failures from the store with zero model calls;
 * round 490 explores whether the 153 identity failures can be repaired the same way.
 *
 * The exploration is deterministic and free: it never calls a model, opens only the evaluation
 * Neo4j store, and touches only the 153 wrong questions the bucket names. It cannot lose a question
 * the baseline passed because it rewrites none of them. Three query-only rules restore the node
 * identity the prediction collapsed, each guarded so a shape outside the rule is left unchanged:
 *
 * 1. `with-distinct-node`: a final `RETURN DISTINCT x.p...` becomes `WITH DISTINCT x RETURN x.p...`;
 * 2. `group-by-node`: a final aggregate `RETURN x.p..., agg(...)` becomes
 *    `WITH x, agg(...) AS alias RETURN x.p..., alias`;
 * 3. `with-aggregate-group-by-node`: an aggregate `WITH x.p AS alias, agg(...)` gains `x` as a key.
 *
 * A query is rewritten only when every grouping item is a property of one variable bound as a node
 * in a `MATCH` or `OPTIONAL MATCH` pattern, the grouping items name that same variable, and the
 * shape matches one of the three rules. The rewritten statement is executed once on the same store
 * and judged by the same `rowsAgree` rule and the same `orderMatters` rule (the gold query has an
 * `ORDER BY`) as the benchmark. Round 490 explored the mechanism without a bar; round 491 registers
 * it as a confirmatory arm with the same 24-fix bar as the literal arm (1,636/2,348 = 69.68%,
 * +1.02pp) and reports a locked verdict of `cleared` when at least 24 identity failures are fixed.
 *
 *   pnpm bench:graph:identity-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json --out eval/out/identity-repair-movie.json
 *   pnpm bench:graph:identity-repair --merge a.json,b.json --out eval/out/identity-repair-merged.json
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

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-identity-repair-graph';
export const MERGED_KIND = 'cypher-identity-repair-merged';
export const MECHANISM_ID = 'cypher-node-identity-restoration';
export const ARM = 'official-zero-shot-node-identity-restoration';
export const TARGET_BUCKET = 'identity-collapse';
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 153;
export const BAR_FIXED = 24;
export const DEFAULT_OUT = 'eval/out/identity-repair.json';

export const IDENTITY_RULES = [
  'with-distinct-node',
  'group-by-node',
  'with-aggregate-group-by-node',
] as const;
export type IdentityRule = (typeof IDENTITY_RULES)[number];

/** Frozen identity-collapse failure counts per graph from the round-487 merged report. */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 25,
  politics: 9,
  fictional_character: 60,
  geography: 18,
  company: 25,
  nba: 12,
  flight_accident: 4,
};

const KEYWORD_SOURCE =
  /\b(OPTIONAL\s+MATCH|MATCH|WHERE|WITH|RETURN|ORDER\s+BY|LIMIT|UNION\s+ALL|UNION|UNWIND|CALL)\b/gi;
const NODE_PATTERN_SOURCE =
  /\(\s*([A-Za-z_]\w*)?\s*(?::\s*[A-Za-z_]\w*(?:\s*\|\s*[A-Za-z_]\w*)*)?[^()]*\)/g;
const AGGREGATE_SOURCE = /\b(?:count|sum|avg|min|max|collect)\s*\(/i;
const PROPERTY_ITEM_SOURCE = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)(?:\s+AS\s+[A-Za-z_]\w*)?$/i;
const AGGREGATE_ALIAS_SOURCE = /\s+AS\s+([A-Za-z_]\w*)$/i;

export class IdentityRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityRepairError';
  }
}

/** One top-level clause, with the index where its keyword starts. */
export interface Clause {
  readonly keyword: string;
  readonly start: number;
  readonly body: string;
}

/** Split a query on its top-level clause keywords, ignoring brackets and quoted text. */
export function splitClauses(query: string): readonly Clause[] {
  const out: Clause[] = [];
  const pattern = new RegExp(KEYWORD_SOURCE.source, 'gi');
  let depth = 0;
  let quote: string | null = null;
  let last: { keyword: string; start: number } | undefined;
  let index = 0;
  while (index < query.length) {
    const ch = query[index] as string;
    if (quote !== null) {
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === quote) quote = null;
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      index += 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0) {
      pattern.lastIndex = index;
      const match = pattern.exec(query);
      if (match !== null && match.index === index) {
        if (last !== undefined) {
          out.push({ keyword: last.keyword, start: last.start, body: query.slice(last.start, index).trim() });
        }
        last = { keyword: match[0].toUpperCase().replace(/\s+/g, ' '), start: index };
        index = match.index + match[0].length;
        continue;
      }
    }
    index += 1;
  }
  if (last !== undefined) {
    out.push({ keyword: last.keyword, start: last.start, body: query.slice(last.start).trim() });
  }
  return out;
}

/** Split a clause body on top-level commas, through brackets and quoted text. */
export function topLevelItems(body: string): readonly string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index] as string;
    if (quote !== null) {
      current += ch;
      if (ch === '\\') {
        current += body[index + 1] ?? '';
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  items.push(current.trim());
  return items.filter((item) => item !== '');
}

function maskQuoted(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index] as string;
    if (quote !== null) {
      if (ch === '\\') {
        out += '  ';
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

/** Node variables bound in MATCH or OPTIONAL MATCH patterns. */
export function nodeVariables(query: string): ReadonlySet<string> {
  const variables = new Set<string>();
  for (const clause of splitClauses(query)) {
    if (clause.keyword !== 'MATCH' && clause.keyword !== 'OPTIONAL MATCH') continue;
    const masked = maskQuoted(clause.body);
    const pattern = new RegExp(NODE_PATTERN_SOURCE.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(masked)) !== null) {
      const variable = match[1];
      if (variable !== undefined) variables.add(variable);
    }
  }
  return variables;
}

function hasAggregate(item: string): boolean {
  return AGGREGATE_SOURCE.test(item);
}

function groupVariable(groups: readonly string[]): string | undefined {
  if (groups.length === 0) return undefined;
  let name: string | undefined;
  for (const item of groups) {
    const match = new RegExp(PROPERTY_ITEM_SOURCE.source, 'i').exec(item);
    if (match === null) return undefined;
    const variable = match[1] as string;
    if (name === undefined) name = variable;
    else if (name !== variable) return undefined;
  }
  return name;
}

/** A deterministic node-identity rewrite and the rule that produced it. */
export interface IdentityRewrite {
  readonly query: string;
  readonly rule: IdentityRule;
}

/** Restore node-level grouping or dedup on a supported query, or return undefined to leave it. */
export function rewriteIdentity(query: string): IdentityRewrite | undefined {
  const clauses = splitClauses(query);
  if (clauses.some((clause) => clause.keyword.startsWith('UNION'))) return undefined;
  const returnClause = [...clauses].reverse().find((clause) => clause.keyword.startsWith('RETURN'));
  if (returnClause === undefined) return undefined;
  const raw = returnClause.body.replace(/^RETURN\s*/i, '').trim();
  const hadDistinct = /^DISTINCT\s+/i.test(raw);
  const stripped = raw.replace(/^DISTINCT\s+/i, '');
  const items = topLevelItems(stripped);
  const aggregates = items.filter((item) => hasAggregate(item));
  const groups = items.filter((item) => !hasAggregate(item));
  const variable = groupVariable(groups);
  const hasWith = clauses.some((clause) => clause.keyword === 'WITH');
  if (variable !== undefined && nodeVariables(query).has(variable)) {
    if (aggregates.length === 0) {
      if (hadDistinct && !hasWith) {
        const prefix = query.slice(0, returnClause.start);
        const tail = query.slice(returnClause.start + returnClause.body.length);
        return {
          query: `${prefix}WITH DISTINCT ${variable} RETURN ${stripped}${tail}`,
          rule: 'with-distinct-node',
        };
      }
    } else if (!hasWith) {
      const withItems = aggregates.map((item, index) => (
        AGGREGATE_ALIAS_SOURCE.test(item) ? item : `${item} AS _agg${String(index)}`
      ));
      const aggregateNames = aggregates.map((item, index) => {
        const alias = new RegExp(AGGREGATE_ALIAS_SOURCE.source, 'i').exec(item);
        return alias === null ? `_agg${String(index)}` : (alias[1] as string);
      });
      const returnItems = [...groups, ...aggregateNames].join(', ');
      const prefix = query.slice(0, returnClause.start);
      const tail = query.slice(returnClause.start + returnClause.body.length);
      return {
        query: `${prefix}WITH ${variable}, ${withItems.join(', ')} RETURN ${returnItems}${tail}`,
        rule: 'group-by-node',
      };
    }
  }
  const withClause = clauses.filter((clause) => clause.keyword === 'WITH').pop();
  if (withClause === undefined) return undefined;
  const rawWith = withClause.body.replace(/^WITH\s*/i, '').trim();
  const withDistinct = /^DISTINCT\s+/i.test(rawWith);
  const withItems = topLevelItems(rawWith.replace(/^DISTINCT\s+/i, ''));
  const withAggregates = withItems.filter((item) => hasAggregate(item));
  const withGroups = withItems.filter((item) => !hasAggregate(item));
  if (withAggregates.length === 0 || withGroups.length === 0) return undefined;
  const parsed = withGroups.map((item) => new RegExp(PROPERTY_ITEM_SOURCE.source, 'i').exec(item));
  if (!parsed.every((match) => match !== null)) return undefined;
  const variables = new Set(parsed.map((match) => (match as RegExpExecArray)[1] as string));
  if (variables.size !== 1) return undefined;
  const groupVar = [...variables][0] as string;
  if (!nodeVariables(query).has(groupVar)) return undefined;
  const rest = query.slice(withClause.start + withClause.body.length);
  const newWith = `WITH ${withDistinct ? 'DISTINCT ' : ''}${groupVar}, ${withItems.join(', ')}`;
  return {
    query: `${query.slice(0, withClause.start)}${newWith}${rest}`,
    rule: 'with-aggregate-group-by-node',
  };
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
    throw new IdentityRepairError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new IdentityRepairError(`${path}: expected a number`);
  }
  return value;
}

/** Parse the round-487 merged protocol report; refuses a shape the tool cannot trust. */
export function parseProtocolMerged(text: string): ProtocolMerged {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new IdentityRepairError(`merged report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'merged');
  const total = asNumber(root['total'], 'merged.total');
  const passed = asNumber(root['passed'], 'merged.passed');
  const rawFailures = root['failures'];
  if (!Array.isArray(rawFailures)) throw new IdentityRepairError('merged.failures: expected an array');
  const failures = rawFailures.map((item, index): ProtocolFailure => {
    const failure = asRecord(item, `merged.failures[${index}]`);
    const qid = failure['qid'];
    const graph = failure['graph'];
    const outcome = failure['outcome'];
    const query = failure['query'];
    if (typeof qid !== 'string' || qid === '') {
      throw new IdentityRepairError(`merged.failures[${index}].qid: expected a string`);
    }
    if (typeof graph !== 'string' || graph === '') {
      throw new IdentityRepairError(`merged.failures[${index}].graph: expected a string`);
    }
    if (typeof outcome !== 'string' || outcome === '') {
      throw new IdentityRepairError(`merged.failures[${index}].outcome: expected a string`);
    }
    if (query !== undefined && typeof query !== 'string') {
      throw new IdentityRepairError(`merged.failures[${index}].query: expected a string`);
    }
    return { qid, graph, outcome, ...(query === undefined ? {} : { query }) };
  });
  return { total, passed, failures };
}

export interface IdentityTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly features: readonly string[];
}

/**
 * The graph's round-487 wrong questions whose primary bucket is `identity-collapse`.
 * The count is checked against the frozen per-graph count before any query runs.
 */
export function selectIdentityTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly IdentityTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: IdentityTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome !== 'wrong') continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new IdentityRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new IdentityRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new IdentityRepairError(`failure ${failure.qid} has no query`);
    }
    const verdict = classifyWrong(failure.query, bench.gold);
    if (verdict.bucket !== TARGET_BUCKET) continue;
    targets.push({
      qid: failure.qid,
      query: failure.query,
      gold: bench.gold,
      answer: bench.answer,
      features: verdict.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new IdentityRepairError(
      `${graph}: selected ${String(targets.length)} identity failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type IdentityReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface IdentityRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly rule?: IdentityRule;
  readonly features: readonly string[];
  readonly fixed: boolean;
  readonly reason: IdentityReason;
  readonly error?: string;
}

export interface IdentityGraphReport {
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
  readonly cases: readonly IdentityRepairCase[];
}

export interface IdentityGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the node-identity exploration over one graph's identity failures; never touches a pass. */
export async function runIdentityRepairGraph(options: IdentityGraphOptions): Promise<IdentityGraphReport> {
  const targets = selectIdentityTargets(options.merged, options.corpus, options.graph);
  const cases: IdentityRepairCase[] = [];
  for (const target of targets) {
    const rewrite = rewriteIdentity(target.query);
    if (rewrite === undefined) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        features: target.features,
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    try {
      const result = await options.run(rewrite.query);
      const predicted = result.rows.map((row) => result.columns.map((column) => row[column]));
      const agree = rowsAgree(predicted, target.answer, { orderMatters: /\border\s+by\b/i.test(target.gold) }).agree;
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: rewrite.query,
        rule: rewrite.rule,
        features: target.features,
        fixed: agree,
        reason: agree ? 'fixed' : 'still-wrong',
      });
    } catch (error) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: rewrite.query,
        rule: rewrite.rule,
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
  log(`${options.graph}: ${String(fixed)}/${String(targets.length)} identity failures fixed (${String(changed)} rewritten)`);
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

export type IdentityVerdict = 'cleared' | 'not-cleared';

export interface MergedIdentityReport {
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
  readonly barFixed: number;
  readonly p: number;
  readonly verdict: IdentityVerdict;
  readonly costCny: 0;
  readonly cases: readonly (IdentityRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Pool seven graph reports, check every invariant and apply the 24-fix bar. */
export function mergeIdentityReports(reports: readonly IdentityGraphReport[]): MergedIdentityReport {
  if (reports.length === 0) throw new IdentityRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, IdentityGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new IdentityRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new IdentityRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new IdentityRepairError(
        `report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`,
      );
    }
    if (byGraph.has(report.graph)) throw new IdentityRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new IdentityRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (IdentityRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as IdentityGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new IdentityRepairError(`${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`);
    }
    if (report.cases.length !== report.selected) {
      throw new IdentityRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new IdentityRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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
    barFixed: BAR_FIXED,
    p: mcnemarExact(fixed, 0),
    verdict: fixed >= BAR_FIXED ? 'cleared' : 'not-cleared',
    costCny: 0,
    cases,
  };
}

export type IdentityArgs =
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
  if (value === undefined || value.startsWith('--')) throw new IdentityRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): IdentityArgs {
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
        throw new IdentityRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new IdentityRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new IdentityRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new IdentityRepairError(
      `--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`,
    );
  }
  if (merged === undefined || corpus === undefined) {
    throw new IdentityRepairError('--merged and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface IdentityRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: IdentityRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as IdentityGraphReport);
    const merged = mergeIdentityReports(reports);
    writeReport(args.out, merged);
    log(
      `identity repair: fixed ${String(merged.fixed)}/${String(merged.selected)} identity failures; `
      + `${String(merged.passAfter)}/${String(merged.total)} = ${merged.accuracyPercent.toFixed(2)}% EX `
      + `(+${merged.deltaPp.toFixed(2)}pp), p=${merged.p.toExponential(2)}, verdict ${merged.verdict}`,
    );
    return 0;
  }
  const env = deps.env ?? process.env;
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, log);
    if (store === undefined) throw new IdentityRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runIdentityRepairGraph({ graph: args.graph, merged, corpus, run, log });
    writeReport(args.out, report);
    return 0;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: IdentityRepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
