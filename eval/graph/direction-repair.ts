/**
 * Zero-call relationship-direction repair on the direction-bucketed failures of the official protocol.
 *
 * Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat`: 1,612/2,348 =
 * 68.65% EX, 690 wrong. Round 488 bucketed all 690 without a model call; 80 of them (11.59%) have a
 * primary bucket that names a relationship-direction defect: `relationship-undirected` (58),
 * `relationship-role-same-label` (10), `relationship-reversed` (7) and
 * `relationship-endpoint-mismatch` (5). Round 489 repaired the literal failures and round 490 the
 * identity-collapse failures; this round explores whether the direction failures can also be
 * repaired with zero model calls.
 *
 * The exploration is deterministic and free: it never calls a model, touches only the 80 wrong
 * questions the four buckets name, and never edits a passing question. Three query-level rules
 * restore the direction of a relationship pattern, each guarded so a shape it cannot decide is
 * left unchanged:
 *
 * 1. `orient-undirected-toward-projection`: an undirected `-[:T]-` becomes directed toward the
 *    node variable nearer to the query's projected variables (traced through WITH/UNWIND aliases);
 *    when the distance ties or cannot be computed the pattern takes the default right-to-left
 *    orientation.
 * 2. `flip-missing-store-direction`: a directed pattern whose current direction has no stored
 *    relationship between the two endpoint labels while the reverse direction does is flipped to
 *    the direction the store holds.
 * 3. `orient-same-label-toward-projection`: a directed pattern whose two endpoints carry the
 *    same single node label cannot be ordered by the store (both label pairs are the same
 *    triple), so when the projection distances tie or are unknown it takes the same default
 *    right-to-left orientation; a strictly ordered pair keeps its written direction.
 *
 * The rewritten statement is executed once on the same Neo4j 5.26-community store and judged with
 * the same `rowsAgree` rule and the same `orderMatters` rule as the benchmark. This round is
 * exploratory: it reports fixed counts, the projected accuracy and the paired exact McNemar p, but
 * registers no bar and no verdict.
 *
 *   pnpm bench:graph:direction-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json --out eval/out/direction-repair-movie.json
 *   pnpm bench:graph:direction-repair --merge a.json,b.json --out eval/out/direction-repair-merged.json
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
export const KIND = 'cypher-direction-repair-graph';
export const MERGED_KIND = 'cypher-direction-repair-merged';
export const MECHANISM_ID = 'cypher-relationship-direction-repair';
export const ARM = 'official-zero-shot-relationship-direction-repair';
export const TARGET_BUCKETS = [
  'relationship-undirected',
  'relationship-role-same-label',
  'relationship-reversed',
  'relationship-endpoint-mismatch',
] as const;
export type DirectionBucket = (typeof TARGET_BUCKETS)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 80;
export const DEFAULT_OUT = 'eval/out/direction-repair.json';

export const DIRECTION_RULES = [
  'orient-undirected-toward-projection',
  'flip-missing-store-direction',
  'orient-same-label-toward-projection',
] as const;
export type DirectionRule = (typeof DIRECTION_RULES)[number];

/** Frozen direction-bucket failure counts per graph from the round-487 merged report. */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 3,
  politics: 41,
  fictional_character: 24,
  geography: 1,
  company: 11,
  nba: 0,
  flight_accident: 0,
};

const CLAUSE_SOURCE =
  /\b(OPTIONAL\s+MATCH|MATCH|WHERE|WITH|RETURN|ORDER\s+BY|LIMIT|SKIP|UNION\s+ALL|UNION|UNWIND|CALL)\b/gi;
const NODE_PATTERN_SOURCE =
  /(?<![A-Za-z0-9_])\(\s*([A-Za-z_]\w*)?\s*(?::\s*[A-Za-z_]\w*(?:\s*\|\s*[A-Za-z_]\w*)*)?[^()]*\)/g;
const NODE_LABEL_SOURCE = /^\s*\(\s*([A-Za-z_]\w*)?\s*(?::\s*([A-Za-z_]\w*(?:\s*\|\s*[A-Za-z_]\w*)*))?/;
const RELATIONSHIP_SOURCE = /(<-|-)\[([^\]]*)\](->|-)/g;
const RELATIONSHIP_TYPE_SOURCE = /^\s*(?:[A-Za-z_]\w*\s*)?:\s*([A-Za-z_]\w*)\s*$/;
const AGGREGATE_SOURCE = /\b(?:count|sum|avg|min|max|collect)\s*\(/i;
const ALIAS_SOURCE = /^(.+?)\s+AS\s+([A-Za-z_]\w*)\s*$/i;
const IDENTIFIER_SOURCE = /\b([A-Za-z_]\w*)\b/g;

export class DirectionRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectionRepairError';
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
  const pattern = new RegExp(CLAUSE_SOURCE.source, 'gi');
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

/** A node pattern with its span, bound variable and first label. */
export interface NodeSpan {
  readonly start: number;
  readonly end: number;
  readonly variable?: string;
  readonly label?: string;
}

/** A relationship pattern with its span, arrows, bracket text and optional single type. */
export interface RelSpan {
  readonly start: number;
  readonly end: number;
  readonly left: '<-' | '-';
  readonly right: '->' | '-';
  readonly body: string;
  readonly type?: string;
  readonly lstart: number;
  readonly lend: number;
  readonly rstart: number;
  readonly rend: number;
}

/** Every node pattern in a query (including anonymous unlabelled ones), in source order. */
function scanNodes(query: string): readonly NodeSpan[] {
  const masked = maskQuoted(query);
  const out: NodeSpan[] = [];
  const pattern = new RegExp(NODE_PATTERN_SOURCE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    const text = query.slice(match.index, match.index + match[0].length);
    const parsed = NODE_LABEL_SOURCE.exec(text);
    const variable = parsed?.[1];
    const label = parsed?.[2]?.split('|')[0]?.trim();
    out.push({
      start: match.index,
      end: match.index + match[0].length,
      ...(variable === undefined ? {} : { variable }),
      ...(label === undefined ? {} : { label }),
    });
  }
  return out;
}

/** Every named or labelled node pattern in a query, in source order. */
export function parseNodes(query: string): readonly NodeSpan[] {
  return scanNodes(query).filter((node) => node.variable !== undefined || node.label !== undefined);
}

/** Every relationship pattern in a query, in source order. */
export function parseRelationships(query: string): readonly RelSpan[] {
  const masked = maskQuoted(query);
  const out: RelSpan[] = [];
  const pattern = new RegExp(RELATIONSHIP_SOURCE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    const left = match[1] as '<-' | '-';
    const right = match[3] as '->' | '-';
    const bodyStart = match.index + left.length + 1;
    const bodyEnd = match.index + match[0].length - right.length - 1;
    const body = query.slice(bodyStart, bodyEnd);
    const typeMatch = RELATIONSHIP_TYPE_SOURCE.exec(maskQuoted(body));
    const type = typeMatch?.[1];
    out.push({
      start: match.index,
      end: match.index + match[0].length,
      left,
      right,
      body,
      ...(type === undefined ? {} : { type }),
      lstart: match.index,
      lend: match.index + left.length,
      rstart: match.index + match[0].length - right.length,
      rend: match.index + match[0].length,
    });
  }
  return out;
}

/** One relationship pattern joined to its two adjacent node patterns. */
export interface DirectionEdge {
  readonly rel: RelSpan;
  readonly left?: NodeSpan;
  readonly right?: NodeSpan;
  readonly leftLabel?: string;
  readonly rightLabel?: string;
}

function bindLabels(nodes: readonly NodeSpan[]): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const node of nodes) {
    if (node.variable !== undefined && node.label !== undefined && !labels.has(node.variable)) {
      labels.set(node.variable, node.label);
    }
  }
  return labels;
}

function labelOf(node: NodeSpan, labels: ReadonlyMap<string, string>): string | undefined {
  return node.label ?? (node.variable === undefined ? undefined : labels.get(node.variable));
}

/** Pair every relationship pattern with the node patterns on its two sides. */
export function parseEdges(query: string): readonly DirectionEdge[] {
  const nodes = scanNodes(query);
  const relationships = parseRelationships(query);
  const labels = bindLabels(nodes);
  const tokens = [
    ...nodes.map((node) => ({ pos: node.start, kind: 'node' as const, node })),
    ...relationships.map((rel) => ({ pos: rel.start, kind: 'rel' as const, rel })),
  ].sort((left, right) => left.pos - right.pos);
  const edges: DirectionEdge[] = [];
  let last: NodeSpan | undefined;
  let pending: RelSpan | undefined;
  for (const token of tokens) {
    if (token.kind === 'rel') {
      pending = token.rel;
      continue;
    }
    if (pending !== undefined && last !== undefined) {
      const leftLabel = labelOf(last, labels);
      const rightLabel = labelOf(token.node, labels);
      edges.push({
        rel: pending,
        left: last,
        right: token.node,
        ...(leftLabel === undefined ? {} : { leftLabel }),
        ...(rightLabel === undefined ? {} : { rightLabel }),
      });
    }
    last = token.node;
    pending = undefined;
  }
  return edges;
}

function resolveVariable(
  name: string,
  clauses: readonly Clause[],
  beforeIndex: number,
  nodeVariables: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): string | undefined {
  if (nodeVariables.has(name)) return name;
  if (seen.has(name)) return undefined;
  const nextSeen = new Set(seen);
  nextSeen.add(name);
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const clause = clauses[index] as Clause;
    if (clause.keyword === 'MATCH' || clause.keyword === 'OPTIONAL MATCH' || clause.keyword === 'WHERE') continue;
    const body = clause.body.replace(/^(?:WITH|UNWIND|RETURN)\s*/i, '').replace(/^DISTINCT\s+/i, '');
    for (const item of topLevelItems(body)) {
      const alias = ALIAS_SOURCE.exec(item);
      if (alias === null || alias[2] !== name) continue;
      for (const match of maskQuoted(alias[1] as string).matchAll(new RegExp(IDENTIFIER_SOURCE.source, 'g'))) {
        const resolved = resolveVariable(match[1] as string, clauses, index, nodeVariables, nextSeen);
        if (resolved !== undefined) return resolved;
      }
    }
  }
  return undefined;
}

/**
 * Node variables the final RETURN projects, traced through WITH/UNWIND aliases. Non-aggregate
 * items are preferred; when every returned item aggregates, the aggregated variables are used.
 */
export function projectedVariables(query: string): readonly string[] {
  const clauses = splitClauses(query);
  const nodeVariables = new Set<string>();
  for (const node of parseNodes(query)) if (node.variable !== undefined) nodeVariables.add(node.variable);
  let returnIndex: number | undefined;
  for (let index = clauses.length - 1; index >= 0; index -= 1) {
    if ((clauses[index] as Clause).keyword.startsWith('RETURN')) {
      returnIndex = index;
      break;
    }
  }
  if (returnIndex === undefined) return [];
  const body = (clauses[returnIndex] as Clause).body
    .replace(/^RETURN\s*/i, '')
    .replace(/^DISTINCT\s+/i, '');
  const items = topLevelItems(body);
  const plain = items.filter((item) => !AGGREGATE_SOURCE.test(item));
  const chosen = plain.length > 0 ? plain : items;
  const found = new Set<string>();
  for (const item of chosen) {
    for (const match of maskQuoted(item).matchAll(new RegExp(IDENTIFIER_SOURCE.source, 'g'))) {
      const resolved = resolveVariable(match[1] as string, clauses, returnIndex, nodeVariables, new Set());
      if (resolved !== undefined) found.add(resolved);
    }
  }
  return [...found].sort();
}

function projectedDistances(
  edges: readonly DirectionEdge[],
  projected: readonly string[],
): ReadonlyMap<string, number> {
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    const a = edge.left?.variable;
    const b = edge.right?.variable;
    if (a === undefined || b === undefined) continue;
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    if (!adjacency.has(b)) adjacency.set(b, new Set());
    (adjacency.get(a) as Set<string>).add(b);
    (adjacency.get(b) as Set<string>).add(a);
  }
  const distances = new Map<string, number>();
  const queue: string[] = [];
  for (const variable of projected) {
    distances.set(variable, 0);
    queue.push(variable);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head] as string;
    for (const next of adjacency.get(current) ?? []) {
      if (distances.has(next)) continue;
      distances.set(next, (distances.get(current) as number) + 1);
      queue.push(next);
    }
  }
  return distances;
}

/** Direction lookups against the evaluation store, cached per label/type/label triple. */
export type DirectionSource = (left: string, type: string, right: string) => Promise<boolean>;

export function createDirectionSource(run: Runner): DirectionSource {
  const cache = new Map<string, boolean>();
  return async (left, type, right) => {
    const key = `${left}\u0000${type}\u0000${right}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let present = false;
    try {
      const result = await run(
        `RETURN EXISTS { MATCH (a:\`${left}\`)-[:\`${type}\`]->(b:\`${right}\`) } AS ok`,
      );
      const first = result.rows[0];
      present = first !== undefined && first['ok'] === true;
    } catch {
      present = false;
    }
    cache.set(key, present);
    return present;
  };
}

/** A deterministic direction rewrite and the rules that produced it. */
export interface DirectionRewrite {
  readonly query: string;
  readonly rules: readonly DirectionRule[];
}

type DirectionPlan = 'fwd' | 'bwd';

function arrowText(edge: DirectionEdge, plan: DirectionPlan, query: string): string {
  const bracket = query.slice(edge.rel.lstart + edge.rel.left.length, edge.rel.rstart);
  return plan === 'fwd' ? `-${bracket}->` : `<-${bracket}-`;
}

/** Restore relationship directions on a supported query, or return undefined to leave it. */
export async function rewriteDirection(
  query: string,
  source: DirectionSource,
): Promise<DirectionRewrite | undefined> {
  const edges = parseEdges(query);
  if (edges.length === 0) return undefined;
  const distances = projectedDistances(edges, projectedVariables(query));
  const plan = new Map<DirectionEdge, DirectionPlan>();
  const rules = new Set<DirectionRule>();
  for (const edge of edges) {
    if (edge.rel.type === undefined) continue;
    const undirected = edge.rel.left === '-' && edge.rel.right === '-';
    if (undirected) {
      const a = edge.left?.variable;
      const b = edge.right?.variable;
      const da = a === undefined ? undefined : distances.get(a);
      const db = b === undefined ? undefined : distances.get(b);
      if (da !== undefined && db !== undefined && da !== db) {
        plan.set(edge, da < db ? 'bwd' : 'fwd');
      } else {
        plan.set(edge, 'bwd');
      }
      rules.add('orient-undirected-toward-projection');
      continue;
    }
    const forward = edge.rel.left === '-' && edge.rel.right === '->';
    const backward = edge.rel.left === '<-' && edge.rel.right === '-';
    if (!forward && !backward) continue;
    if (edge.leftLabel !== undefined && edge.rightLabel !== undefined) {
      const okLeftToRight = await source(edge.leftLabel, edge.rel.type, edge.rightLabel);
      const okRightToLeft = await source(edge.rightLabel, edge.rel.type, edge.leftLabel);
      const okCurrent = forward ? okLeftToRight : okRightToLeft;
      const okReverse = forward ? okRightToLeft : okLeftToRight;
      if (!okCurrent && okReverse) {
        plan.set(edge, forward ? 'bwd' : 'fwd');
        rules.add('flip-missing-store-direction');
        continue;
      }
    }
    if (edge.leftLabel === undefined || edge.leftLabel !== edge.rightLabel) continue;
    const a = edge.left?.variable;
    const b = edge.right?.variable;
    const da = a === undefined ? undefined : distances.get(a);
    const db = b === undefined ? undefined : distances.get(b);
    if (da !== undefined && db !== undefined && da !== db) continue;
    if (!forward) continue;
    plan.set(edge, 'bwd');
    rules.add('orient-same-label-toward-projection');
  }
  if (plan.size === 0) return undefined;
  const edits = [...plan.entries()]
    .map(([edge, direction]) => ({
      start: edge.rel.start,
      end: edge.rel.end,
      text: arrowText(edge, direction, query),
    }))
    .sort((left, right) => right.start - left.start);
  let rewritten = query;
  for (const edit of edits) rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
  return {
    query: rewritten,
    rules: DIRECTION_RULES.filter((rule) => rules.has(rule)),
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
    throw new DirectionRepairError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DirectionRepairError(`${path}: expected a number`);
  }
  return value;
}

/** Parse the round-487 merged protocol report; refuses a shape the tool cannot trust. */
export function parseProtocolMerged(text: string): ProtocolMerged {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new DirectionRepairError(`merged report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'merged');
  const total = asNumber(root['total'], 'merged.total');
  const passed = asNumber(root['passed'], 'merged.passed');
  const rawFailures = root['failures'];
  if (!Array.isArray(rawFailures)) throw new DirectionRepairError('merged.failures: expected an array');
  const failures = rawFailures.map((item, index): ProtocolFailure => {
    const failure = asRecord(item, `merged.failures[${index}]`);
    const qid = failure['qid'];
    const graph = failure['graph'];
    const outcome = failure['outcome'];
    const query = failure['query'];
    if (typeof qid !== 'string' || qid === '') {
      throw new DirectionRepairError(`merged.failures[${index}].qid: expected a string`);
    }
    if (typeof graph !== 'string' || graph === '') {
      throw new DirectionRepairError(`merged.failures[${index}].graph: expected a string`);
    }
    if (typeof outcome !== 'string' || outcome === '') {
      throw new DirectionRepairError(`merged.failures[${index}].outcome: expected a string`);
    }
    if (query !== undefined && typeof query !== 'string') {
      throw new DirectionRepairError(`merged.failures[${index}].query: expected a string`);
    }
    return { qid, graph, outcome, ...(query === undefined ? {} : { query }) };
  });
  return { total, passed, failures };
}

export interface DirectionTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly bucket: DirectionBucket;
  readonly features: readonly string[];
}

/**
 * The graph's round-487 wrong questions whose primary bucket names a direction defect.
 * The count is checked against the frozen per-graph count before any query runs.
 */
export function selectDirectionTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly DirectionTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: DirectionTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome !== 'wrong') continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new DirectionRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new DirectionRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new DirectionRepairError(`failure ${failure.qid} has no query`);
    }
    const verdict = classifyWrong(failure.query, bench.gold);
    if (!(TARGET_BUCKETS as readonly string[]).includes(verdict.bucket)) continue;
    targets.push({
      qid: failure.qid,
      query: failure.query,
      gold: bench.gold,
      answer: bench.answer,
      bucket: verdict.bucket as DirectionBucket,
      features: verdict.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new DirectionRepairError(
      `${graph}: selected ${String(targets.length)} direction failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type DirectionReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface DirectionRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: DirectionBucket;
  readonly rules: readonly DirectionRule[];
  readonly features: readonly string[];
  readonly fixed: boolean;
  readonly reason: DirectionReason;
  readonly error?: string;
}

export interface DirectionGraphReport {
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
  readonly cases: readonly DirectionRepairCase[];
}

export interface DirectionGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the direction exploration over one graph's direction failures; never touches a pass. */
export async function runDirectionRepairGraph(
  options: DirectionGraphOptions,
): Promise<DirectionGraphReport> {
  const targets = selectDirectionTargets(options.merged, options.corpus, options.graph);
  const source = createDirectionSource(options.run);
  const cases: DirectionRepairCase[] = [];
  for (const target of targets) {
    const rewrite = await rewriteDirection(target.query, source);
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
        rules: rewrite.rules,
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
        rules: rewrite.rules,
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
  log(`${options.graph}: ${String(fixed)}/${String(targets.length)} direction failures fixed (${String(changed)} rewritten)`);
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

export interface MergedDirectionReport {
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
  readonly cases: readonly (DirectionRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Pool seven graph reports, check every frozen invariant and compute the projected reading. */
export function mergeDirectionReports(
  reports: readonly DirectionGraphReport[],
): MergedDirectionReport {
  if (reports.length === 0) throw new DirectionRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, DirectionGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) {
      throw new DirectionRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    }
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new DirectionRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new DirectionRepairError(
        `report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`,
      );
    }
    if (byGraph.has(report.graph)) throw new DirectionRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new DirectionRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (DirectionRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as DirectionGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new DirectionRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new DirectionRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new DirectionRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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

export type DirectionArgs =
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
  if (value === undefined || value.startsWith('--')) throw new DirectionRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): DirectionArgs {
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
        throw new DirectionRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new DirectionRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new DirectionRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new DirectionRepairError(
      `--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`,
    );
  }
  if (merged === undefined || corpus === undefined) {
    throw new DirectionRepairError('--merged and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface DirectionRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: DirectionRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as DirectionGraphReport);
    const merged = mergeDirectionReports(reports);
    writeReport(args.out, merged);
    log(
      `direction repair exploration: fixed ${String(merged.fixed)}/${String(merged.selected)} direction failures; `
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
    if (store === undefined) throw new DirectionRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runDirectionRepairGraph({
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
  deps: DirectionRepairDeps = {},
): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
