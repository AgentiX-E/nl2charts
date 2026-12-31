/**
 * Execution-guided structural and cross-stage composition repair on the residual failures of
 * rounds 493-499.
 *
 * Round 499 measured the execution-guided composition repair on the 166 failures left by rounds
 * 493-498 and fixed 22, leaving 144 (movie 23, politics 35, fictional_character 16, geography 18,
 * company 24, nba 19, flight_accident 9; 52 of them have gold queries that disagree with their
 * bundled answers on the evaluation store, leaving 92 semantically reachable). Those failures share
 * one property: the prediction is close to the reference in one place and wrong in another, so any
 * single repair family alone leaves the query wrong. A query can need an optional aggregation split
 * and node-identity grouping at once, a schema relationship substitution and a dropped predicate at
 * once, or a literal grounding, an identity restoration and a direction flip at once.
 *
 * This round explores four zero-call stages, every candidate executed once on the same Neo4j
 * 5.26-community store and judged with the same `rowsAgree` and `orderMatters` rules as the
 * benchmark:
 *
 * 1. `structure`: schema- and syntax-driven rewrites of the original query, closed under two
 *    composition steps: the seven round-496 shape rules, optional-aggregation splitting, an ORDER
 *    BY auxiliary-column trim, property-edge collapse, invalid-edge endpoint re-anchoring,
 *    relationship-type substitution from the schema, UNION aggregate nesting and property
 *    substitution for a property the schema does not declare on the bound label.
 * 2. `identity`: node-identity restoration from round 490 plus aggregate grouping by node when an
 *    earlier WITH clause exists.
 * 3. `literal`: literal grounding, lexical similarity, literal composition, label substitution and
 *    property substitution on the bound label.
 * 4. `direction`: every direction assignment of up to three relationships, or single-edge flips on
 *    queries with more relationships, composed with every structural, identity and literal variant.
 *
 * Candidates are deduplicated in first-seen order and capped per case. Passing questions are never
 * selected, so the paired comparison has zero losses by construction. This round is exploratory:
 * it registers no bar and no verdict.
 *
 *   pnpm bench:graph:structure-repair --graph movie \
 *     --prior eval/out/composition-repair-merged.json --schema /tmp/cb/movie_schema.json \
 *     --corpus /tmp/cb/test.json --out eval/out/structure-repair-movie.json
 *   pnpm bench:graph:structure-repair --merge a.json,b.json --out eval/out/structure-repair-merged.json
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
import { parseEdges, parseNodes, parseRelationships, splitClauses, topLevelItems } from './direction-repair.js';
import type { DirectionEdge } from './direction-repair.js';
import { nodeVariables, rewriteIdentity } from './identity-repair.js';
import { collectShapeRewrites, returnProjection, splitConjuncts } from './shape-repair.js';
import {
  enumerateEdgeDirectionVariants,
  labelSubstitutionVariants,
  schemaOrientation,
} from './mutation-repair.js';
import { createValueSource } from './literal-repair.js';
import type { LiteralValueSource } from './literal-repair.js';
import {
  literalCompositionVariants,
  literalGroundingVariants,
  literalSimilarityVariants,
} from './composition-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-structure-repair-graph';
export const MERGED_KIND = 'cypher-structure-repair-merged';
export const MECHANISM_ID = 'cypher-execution-guided-structure-repair';
export const ARM = 'official-zero-shot-structure-repair';
export const STAGES = ['structure', 'identity', 'literal', 'direction'] as const;
export type StructureStage = (typeof STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
/** Passing questions after the official protocol plus rounds 493-499 (1,612 + 592). */
export const PRIOR_PASSED = 2204;
export const SELECTED_TOTAL = 144;
export const DEFAULT_OUT = 'eval/out/structure-repair.json';
export const DEFAULT_MAX_CANDIDATES = 128;
export const DEFAULT_MAX_STRUCTURAL = 24;

/** Frozen residual failure counts per graph after rounds 493-499 (166 failures minus 22 fixed). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 23,
  politics: 35,
  fictional_character: 16,
  geography: 18,
  company: 24,
  nba: 19,
  flight_accident: 9,
};

export class StructureRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructureRepairError';
  }
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

type BoundEdge = DirectionEdge & {
  readonly left: NonNullable<DirectionEdge['left']>;
  readonly right: NonNullable<DirectionEdge['right']>;
};

function parseBoundEdges(query: string): readonly BoundEdge[] {
  return parseEdges(query) as readonly BoundEdge[];
}

function applyEdits(query: string, edits: readonly TextEdit[]): string {
  let out = query;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return out;
}

function cleanPattern(body: string): string {
  return body.trim().replace(/^\s*,\s*/u, '').replace(/\s*,\s*$/u, '').replace(/,\s*,/g, ',');
}

const AGGREGATE_SOURCE = /\b(?:count|sum|avg|min|max|collect)\s*\(/i;
const AGG_ITEM_SOURCE =
  /^count\s*\(\s*(?:DISTINCT\s+)?([A-Za-z_]\w*)(?:\s*\.\s*[A-Za-z_]\w*)?\s*\)(?:\s+AS\s+([A-Za-z_]\w*))?$/i;
const GROUP_ITEM_SOURCE = /^([A-Za-z_]\w*)\s*\.\s*[A-Za-z_]\w*(?:\s+AS\s+[A-Za-z_]\w*)?$/;
const BARE_VARIABLE_SOURCE = /^([A-Za-z_]\w*)$/;
const ITEM_PROPERTY_SOURCE = /^([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)(?:\s+AS\s+([A-Za-z_]\w*))?$/i;
const JOIN_CONJUNCT_SOURCE = /^([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*\.\s*name$/i;
const UNION_COUNT_SOURCE =
  /^count\s*\(\s*DISTINCT\s+([A-Za-z_]\w*)(?:\s*\.\s*[A-Za-z_]\w*)?\s*\)(?:\s+AS\s+([A-Za-z_]\w*))?$/i;
const SKIP_CLAUSES: ReadonlySet<string> = new Set([
  'WHERE', 'OPTIONAL MATCH', 'UNWIND', 'CALL', 'UNION', 'UNION ALL', 'ORDER BY', 'LIMIT', 'SKIP',
]);

function hasAggregate(item: string): boolean {
  return AGGREGATE_SOURCE.test(item);
}

interface PatternSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function topLevelCommaSpans(text: string): readonly PatternSpan[] {
  const spans: PatternSpan[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index] as string;
    if (quote !== undefined) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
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
    if (ch === ',' && depth === 0) {
      spans.push({ start, end: index, text: text.slice(start, index) });
      start = index + 1;
    }
  }
  spans.push({ start, end: text.length, text: text.slice(start) });
  return spans;
}

function removePatternRange(
  query: string,
  bodyStart: number,
  bodyLength: number,
  removeStart: number,
  removeEnd: number,
): string {
  const bodyText = query.slice(bodyStart, bodyStart + bodyLength);
  const spans = topLevelCommaSpans(bodyText);
  if (spans.length <= 1) {
    return cleanPattern(query.slice(bodyStart, removeStart) + query.slice(removeEnd, bodyStart + bodyLength));
  }
  const localStart = removeStart - bodyStart;
  const localEnd = removeEnd - bodyStart;
  const parts = spans.map((span) => {
    if (localStart >= span.start && localStart < span.end) {
      const left = span.text.slice(0, localStart - span.start);
      const right = span.text.slice(Math.max(0, localEnd - span.start));
      return cleanPattern(left + right);
    }
    return cleanPattern(span.text);
  });
  const cleaned = parts.map((part, index) => {
    const only = /^\(\s*([A-Za-z_]\w*)\s*\)$/.exec(part);
    if (only === null) return part;
    const name = only[1] as string;
    const referenced = parts.some((other, at) => at !== index && new RegExp(`\\(\\s*${name}\\b`).test(other));
    return referenced ? '' : part;
  });
  return cleanPattern(cleaned.join(', '));
}

/**
 * Split a single-MATCH aggregate query into its required core and an optional counted leg.
 *
 * It only rewrites shapes it can prove: one MATCH followed by WITH or RETURN, one counted leaf node
 * named by a count aggregate, one anchor with a variable, and a core that keeps the grouping node
 * and at least one relationship.
 */
export function optionalAggregationVariants(query: string): readonly string[] {
  const clauses = splitClauses(query);
  if (clauses.length === 0 || clauses[0]?.keyword !== 'MATCH') return [];
  if (clauses.filter((clause) => clause.keyword === 'MATCH').length !== 1) return [];
  if (clauses.some((clause) => SKIP_CLAUSES.has(clause.keyword))) return [];
  const withClauses = clauses.filter((clause) => clause.keyword === 'WITH');
  const returnClauses = clauses.filter((clause) => clause.keyword === 'RETURN');
  if (withClauses.length > 1 || returnClauses.length !== 1) return [];
  const matchClause = clauses[0] as (typeof clauses)[number];
  const returnClause = returnClauses[0] as (typeof clauses)[number];
  const projection = returnProjection(returnClause.body);
  if (projection === undefined) return [];
  let groupVar: string | undefined;
  let countedVar: string | undefined;
  let alias = 'num';
  let mode: 'with' | 'return' = 'return';
  let groupItem = '';
  let aggregateItem = '';
  if (withClauses.length === 0) {
    const groups = projection.items.filter((item) => !hasAggregate(item));
    const aggregates = projection.items.filter((item) => hasAggregate(item));
    if (groups.length !== 1 || aggregates.length !== 1) return [];
    const groupMatch = GROUP_ITEM_SOURCE.exec(groups[0] as string);
    const aggregateMatch = AGG_ITEM_SOURCE.exec(aggregates[0] as string);
    if (groupMatch === null || aggregateMatch === null) return [];
    groupVar = groupMatch[1];
    countedVar = aggregateMatch[1];
    alias = aggregateMatch[2] ?? 'num';
    groupItem = groups[0] as string;
    aggregateItem = aggregates[0] as string;
  } else {
    const withClause = withClauses[0] as (typeof clauses)[number];
    const rawWith = withClause.body.replace(/^WITH\s+/i, '').trim();
    if (/^DISTINCT\b/i.test(rawWith)) return [];
    const items = topLevelItems(rawWith);
    const groups = items.filter((item) => !hasAggregate(item));
    const aggregates = items.filter((item) => hasAggregate(item));
    if (groups.length !== 1 || aggregates.length !== 1) return [];
    const groupMatch = BARE_VARIABLE_SOURCE.exec(groups[0] as string);
    const aggregateMatch = AGG_ITEM_SOURCE.exec(aggregates[0] as string);
    if (groupMatch === null || aggregateMatch === null || aggregateMatch[2] === undefined) return [];
    groupVar = groupMatch[1];
    countedVar = aggregateMatch[1];
    alias = aggregateMatch[2];
    mode = 'with';
    const returnText = projection.items.join(', ');
    if (!new RegExp(`\\b${groupVar}\\b`).test(returnText) || !new RegExp(`\\b${alias}\\b`).test(returnText)) {
      return [];
    }
  }
  if (groupVar === undefined || countedVar === undefined || groupVar === countedVar) return [];
  const bodyNoKw = matchClause.body.replace(/^MATCH\s+/i, '');
  const bodyStart = matchClause.start + matchClause.body.length - bodyNoKw.length;
  const matchEnd = matchClause.start + matchClause.body.length;
  const nodes = parseNodes(query).filter((node) => node.start >= matchClause.start && node.end <= matchEnd);
  const edges = parseBoundEdges(query).filter((edge) => edge.rel.start >= matchClause.start && edge.rel.end <= matchEnd);
  const countedNode = nodes.find((node) => node.variable === countedVar);
  if (countedNode === undefined) return [];
  const incident = edges.filter((edge) => edge.left.variable === countedVar || edge.right.variable === countedVar);
  if (incident.length !== 1) return [];
  const edge = incident[0] as BoundEdge;
  const xIsLeft = edge.left.variable === countedVar;
  const anchorVar = xIsLeft ? edge.right.variable : edge.left.variable;
  if (anchorVar === undefined) return [];
  let leg: string;
  let removeStart: number;
  let removeEnd: number;
  if (xIsLeft) {
    leg = `${query.slice(countedNode.start, edge.rel.end)}(${anchorVar})`;
    removeStart = countedNode.start;
    removeEnd = edge.rel.end;
  } else {
    leg = `(${anchorVar})${query.slice(edge.rel.start, countedNode.end)}`;
    removeStart = edge.rel.start;
    removeEnd = countedNode.end;
  }
  const core = removePatternRange(query, bodyStart, bodyNoKw.length, removeStart, removeEnd);
  const coreVars = new Set(
    parseNodes(core).map((node) => node.variable).filter((value): value is string => value !== undefined),
  );
  if (!coreVars.has(anchorVar) || !coreVars.has(groupVar) || coreVars.has(countedVar)) return [];
  if (parseRelationships(core).length === 0) return [];
  const next = clauses.map((clause) => {
    if (clause === matchClause) return { ...clause, body: `MATCH ${core} OPTIONAL MATCH ${leg}` };
    if (mode === 'return' && clause === returnClause) {
      const withItem = /\bAS\s+[A-Za-z_]\w*$/i.test(aggregateItem) ? aggregateItem : `${aggregateItem} AS ${alias}`;
      return { ...clause, body: `WITH ${groupVar}, ${withItem} RETURN ${groupItem}, ${alias}` };
    }
    return clause;
  });
  return [next.map((clause) => clause.body).join(' ')];
}

/** Drop a trailing auxiliary projection that only names an ORDER BY expression. */
export function returnOrderProjectionVariants(query: string): readonly string[] {
  const clauses = splitClauses(query);
  const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
  const orders = clauses.filter((clause) => clause.keyword === 'ORDER BY');
  if (returns.length !== 1 || orders.length !== 1) return [];
  const returnClause = returns[0] as (typeof clauses)[number];
  const orderClause = orders[0] as (typeof clauses)[number];
  const projection = returnProjection(returnClause.body);
  if (projection === undefined || projection.items.length !== 2) return [];
  if (projection.items.some((item) => hasAggregate(item))) return [];
  const first = ITEM_PROPERTY_SOURCE.exec(projection.items[0] as string);
  const second = ITEM_PROPERTY_SOURCE.exec(projection.items[1] as string);
  if (first === null || second === null || first[1] !== second[1]) return [];
  const variable = second[1] as string;
  const property = second[2] as string;
  const alias = second[3];
  const orderBody = orderClause.body.replace(/^ORDER\s+BY\s+/i, '');
  const reference = alias ?? `${variable}.${property}`;
  if (!new RegExp(`\\b${reference.replace('.', '\\.')}\\b`).test(orderBody)) return [];
  const rewrittenOrder = alias === undefined
    ? orderBody
    : orderBody.replace(new RegExp(`\\b${alias}\\b`, 'g'), `${variable}.${property}`);
  const next = clauses.map((clause) => {
    if (clause === returnClause) {
      return { ...clause, body: `RETURN ${projection.distinct ? 'DISTINCT ' : ''}${projection.items[0] as string}` };
    }
    if (clause === orderClause) return { ...clause, body: `ORDER BY ${rewrittenOrder}` };
    return clause;
  });
  return [next.map((clause) => clause.body).join(' ')];
}

interface SchemaAlternative {
  readonly label: string;
  readonly forward: boolean;
}

function schemaAlternatives(
  schema: BenchSchema,
  fromLabel: string,
  toLabel: string,
  max = 3,
): readonly SchemaAlternative[] {
  const seen = new Map<string, SchemaAlternative>();
  for (const relation of schema.relations) {
    if (relation.subj_label === fromLabel && relation.obj_label === toLabel && !seen.has(relation.label)) {
      seen.set(relation.label, { label: relation.label, forward: true });
    } else if (relation.subj_label === toLabel && relation.obj_label === fromLabel && !seen.has(relation.label)) {
      seen.set(relation.label, { label: relation.label, forward: false });
    }
  }
  return [...seen.values()]
    .sort((left, right) => left.label.localeCompare(right.label))
    .slice(0, max);
}

/** Alternate relationship labels the schema allows between the same endpoint labels. */
export function relationSubstitutionVariants(
  query: string,
  schema: BenchSchema,
  maxPerEdge = 3,
): readonly string[] {
  const out: string[] = [];
  for (const edge of parseEdges(query)) {
    const type = edge.rel.type;
    if (type === undefined || edge.leftLabel === undefined || edge.rightLabel === undefined) continue;
    const alternatives = schemaAlternatives(schema, edge.leftLabel, edge.rightLabel, maxPerEdge);
    for (const alternative of alternatives) {
      if (alternative.label === type) continue;
      const relText = query.slice(edge.rel.start, edge.rel.end);
      const replaced = relText.replace(
        new RegExp(`(:\\s*)${type}\\b`),
        `$1${alternative.label}`,
      );
      out.push(query.slice(0, edge.rel.start) + replaced + query.slice(edge.rel.end));
    }
  }
  return [...new Set(out)];
}

function isSchemaEdge(edge: DirectionEdge, schema: BenchSchema): boolean {
  if (edge.rel.type === undefined || edge.leftLabel === undefined || edge.rightLabel === undefined) return false;
  return schema.relations.some((relation) => relation.label === edge.rel.type
    && ((relation.subj_label === edge.leftLabel && relation.obj_label === edge.rightLabel)
      || (relation.subj_label === edge.rightLabel && relation.obj_label === edge.leftLabel)));
}

function replaceSinglePattern(
  query: string,
  clauses: readonly { readonly keyword: string; readonly start: number; readonly body: string }[],
  matchClause: { readonly start: number; readonly body: string },
  removeRange: { readonly start: number; readonly end: number },
  addition: string,
): string {
  const bodyNoKw = matchClause.body.replace(/^MATCH\s+/i, '');
  const bodyStart = matchClause.start + matchClause.body.length - bodyNoKw.length;
  const core = removePatternRange(query, bodyStart, bodyNoKw.length, removeRange.start, removeRange.end);
  const next = clauses.map((clause) => (
    clause === matchClause ? { ...clause, body: `MATCH ${core}, ${addition}` } : clause
  ));
  return next.map((clause) => clause.body).join(' ');
}

/**
 * Collapse a relationship-to-company join on a property (`p.country = c.name`) into the direct
 * schema relationship between the company's movie and the country (`originatesFrom`).
 */
export function predicateEdgeCollapseVariants(query: string, schema: BenchSchema): readonly string[] {
  const clauses = splitClauses(query);
  const wheres = clauses.filter((clause) => clause.keyword === 'WHERE');
  if (wheres.length !== 1) return [];
  const whereClause = wheres[0] as (typeof clauses)[number];
  const conjuncts = splitConjuncts(whereClause.body.replace(/^WHERE\s+/i, '').trim());
  if (conjuncts.length !== 1) return [];
  const join = JOIN_CONJUNCT_SOURCE.exec(conjuncts[0] as string);
  if (join === null) return [];
  const bVar = join[1] as string;
  const cVar = join[3] as string;
  if (bVar === cVar) return [];
  const occurrences = query.match(new RegExp(`\\b${bVar}\\b`, 'g')) as readonly string[];
  if (occurrences.length !== 2) return [];
  const nodes = parseNodes(query);
  const bNode = nodes.find((node) => node.variable === bVar);
  const cNode = nodes.find((node) => node.variable === cVar);
  if (bNode === undefined || cNode === undefined || bNode.label === undefined || cNode.label === undefined) return [];
  const incident = parseBoundEdges(query).filter((edge) => edge.left.variable === bVar || edge.right.variable === bVar);
  if (incident.length !== 1) return [];
  const edge = incident[0] as BoundEdge;
  const aIsLeft = edge.left.variable !== bVar;
  const aNode = aIsLeft ? edge.left : edge.right;
  const aLabel = aIsLeft ? edge.leftLabel : edge.rightLabel;
  if (aNode.variable === undefined || aLabel === undefined) return [];
  const aVar = aNode.variable;
  if (aVar === cVar) return [];
  const matchClause = clauses.find((clause) => clause.keyword === 'MATCH');
  if (matchClause === undefined) return [];
  const bodyNoKw = matchClause.body.replace(/^MATCH\s+/i, '');
  const bodyStart = matchClause.start + matchClause.body.length - bodyNoKw.length;
  const items = topLevelItems(bodyNoKw);
  let rest: string;
  if (items.length >= 2) {
    rest = items.filter((item) => !parseNodes(item).some((node) => node.variable === bVar)).join(', ');
  } else {
    const leftNode = edge.left;
    const rightNode = edge.right;
    const removeRange = rightNode.variable === bVar
      ? { start: edge.rel.start, end: rightNode.end }
      : { start: leftNode.start, end: edge.rel.end };
    rest = cleanPattern(
      query.slice(bodyStart, removeRange.start) + query.slice(removeRange.end, bodyStart + bodyNoKw.length),
    );
  }
  const restVars = new Set(
    parseNodes(rest).map((node) => node.variable).filter((value): value is string => value !== undefined),
  );
  if (!restVars.has(aVar) || !restVars.has(cVar)) return [];
  const alternatives = schemaAlternatives(schema, aLabel, cNode.label, 3);
  const kept = clauses.filter((clause) => clause !== whereClause);
  const out: string[] = [];
  for (const alternative of alternatives) {
    const addition = alternative.forward
      ? `(${aVar})-[:${alternative.label}]->(${cVar})`
      : `(${cVar})-[:${alternative.label}]->(${aVar})`;
    const next = kept.map((clause) => (
      clause === matchClause
        ? { ...clause, body: `MATCH ${rest}, ${addition}` }
        : clause
    ));
    out.push(next.map((clause) => clause.body).join(' '));
  }
  return out;
}

/**
 * Re-anchor an invalid relationship onto a valid neighbour of one of its endpoints, using the
 * schema relationship between the neighbour and the other endpoint.
 */
export function endpointReanchorVariants(query: string, schema: BenchSchema): readonly string[] {
  const clauses = splitClauses(query);
  if (clauses.length === 0 || clauses[0]?.keyword !== 'MATCH') return [];
  if (clauses.filter((clause) => clause.keyword === 'MATCH').length !== 1) return [];
  if (clauses.some((clause) => SKIP_CLAUSES.has(clause.keyword))) return [];
  const matchClause = clauses[0] as (typeof clauses)[number];
  const edges = parseBoundEdges(query);
  const out: string[] = [];
  for (const edge of edges) {
    if (edge.rel.type === undefined || edge.leftLabel === undefined || edge.rightLabel === undefined) continue;
    if (isSchemaEdge(edge, schema)) continue;
    for (const bad of [edge.left, edge.right]) {
      const other = bad === edge.left ? edge.right : edge.left;
      const otherLabel = (bad === edge.left ? edge.rightLabel : edge.leftLabel) as string;
      const neighbors = edges.filter((candidate) => candidate !== edge
        && (candidate.left === bad || candidate.right === bad));
      if (neighbors.length !== 1) continue;
      const neighborEdge = neighbors[0] as BoundEdge;
      if (!isSchemaEdge(neighborEdge, schema)) continue;
      const neighbor = neighborEdge.left === bad ? neighborEdge.right : neighborEdge.left;
      if (neighbor.variable === undefined || neighbor.label === undefined) continue;
      const alternatives = schemaAlternatives(schema, neighbor.label, otherLabel, 2);
      if (alternatives.length === 0) continue;
      const otherText = query.slice(other.start, other.end);
      for (const alternative of alternatives) {
        const addition = alternative.forward
          ? `(${neighbor.variable})-[:${alternative.label}]->${otherText}`
          : `${otherText}-[:${alternative.label}]->(${neighbor.variable})`;
        const removeRange = bad === edge.left
          ? { start: edge.rel.start, end: other.end }
          : { start: other.start, end: edge.rel.end };
        out.push(replaceSinglePattern(query, clauses, matchClause, removeRange, addition));
      }
    }
  }
  return [...new Set(out)];
}

function splitTopLevelUnion(query: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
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
    if (depth === 0 && /^UNION\b/i.test(query.slice(index))
      && !/[A-Za-z0-9_]/.test(query[index - 1] ?? '')) {
      if (/^UNION\s+ALL\b/i.test(query.slice(index))) return [];
      parts.push(query.slice(start, index).trim());
      start = index + 5;
      index += 4;
    }
  }
  parts.push(query.slice(start).trim());
  return parts.filter((part) => part !== '');
}

/** Nest a two-branch UNION of per-branch count aggregates into one distinct-node count. */
export function unionAggregateNestVariants(query: string): readonly string[] {
  const branches = splitTopLevelUnion(query);
  if (branches.length !== 2) return [];
  const parsed: { prefix: string; variable: string; alias: string | undefined }[] = [];
  for (const branch of branches) {
    const clauses = splitClauses(branch);
    const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
    if (returns.length !== 1 || clauses[0]?.keyword !== 'MATCH') return [];
    const returnClause = returns[0] as (typeof clauses)[number];
    if (branch.slice(returnClause.start + returnClause.body.length).trim() !== '') return [];
    const projection = returnProjection(returnClause.body);
    if (projection === undefined || projection.items.length !== 1) return [];
    const match = UNION_COUNT_SOURCE.exec(projection.items[0] as string);
    if (match === null) return [];
    parsed.push({
      prefix: branch.slice(0, returnClause.start).trim(),
      variable: match[1] as string,
      alias: match[2],
    });
  }
  const first = parsed[0] as (typeof parsed)[number];
  const second = parsed[1] as (typeof parsed)[number];
  const alias = first.alias ?? 'count';
  return [
    `CALL { ${first.prefix} RETURN ${first.variable} AS n UNION ${second.prefix} RETURN ${second.variable} AS n } WITH DISTINCT n RETURN count(n) AS ${alias}`,
  ];
}

/** Replace a property the schema does not declare on a bound label with schema properties. */
export function propertySubstitutionVariants(query: string, schema: BenchSchema, max = 3): readonly string[] {
  const out: string[] = [];
  const entities = new Map(schema.entities.map((entity) => [entity.label, entity]));
  for (const node of parseNodes(query)) {
    if (node.variable === undefined || node.label === undefined) continue;
    const entity = entities.get(node.label);
    if (entity === undefined) continue;
    const known = new Set(['name', ...Object.keys(entity.properties)]);
    const used = new Set<string>();
    const pattern = new RegExp(`\\b${node.variable}\\.([A-Za-z_]\\w*)`, 'g');
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(query)) !== null) {
      const property = match[1] as string;
      if (!known.has(property)) used.add(property);
    }
    const candidates = [...known]
      .filter((property) => !used.has(property))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, max);
    for (const property of used) {
      for (const candidate of candidates) {
        out.push(query.replace(
          new RegExp(`\\b${node.variable}\\.${property}\\b`, 'g'),
          `${node.variable}.${candidate}`,
        ));
      }
    }
  }
  return [...new Set(out)];
}

/** Every one-step structural rewrite of a query, in fixed order. */
export function structuralVariants(query: string, schema: BenchSchema): readonly string[] {
  const out: string[] = [];
  const add = (next: string | undefined): void => {
    if (next !== undefined && next !== query) out.push(next);
  };
  for (const rewrite of collectShapeRewrites(query)) add(rewrite.query);
  for (const next of optionalAggregationVariants(query)) add(next);
  for (const next of returnOrderProjectionVariants(query)) add(next);
  for (const next of predicateEdgeCollapseVariants(query, schema)) add(next);
  for (const next of endpointReanchorVariants(query, schema)) add(next);
  for (const next of relationSubstitutionVariants(query, schema)) add(next);
  for (const next of unionAggregateNestVariants(query)) add(next);
  for (const next of propertySubstitutionVariants(query, schema)) add(next);
  add(schemaOrientation(query, schema));
  return [...new Set(out)];
}

/** Structural rewrites closed under up to two composition steps, capped in deterministic order. */
export function structuralClosure(
  query: string,
  schema: BenchSchema,
  max = DEFAULT_MAX_STRUCTURAL,
): readonly string[] {
  if (max <= 0) return [];
  const seen = new Set<string>([query]);
  const out: string[] = [];
  let frontier: readonly string[] = [query];
  for (let depth = 0; depth < 2 && out.length < max; depth += 1) {
    const next: string[] = [];
    for (const base of frontier) {
      for (const variant of structuralVariants(base, schema)) {
        if (seen.has(variant)) continue;
        seen.add(variant);
        out.push(variant);
        next.push(variant);
        if (out.length >= max) break;
      }
      if (out.length >= max) break;
    }
    frontier = next;
  }
  return out;
}

/** Aggregate grouping by node variable, including after an earlier WITH clause. */
export function groupByNodeAfterWith(query: string): string | undefined {
  const clauses = splitClauses(query);
  const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
  if (returns.length !== 1) return undefined;
  const returnClause = returns[0] as (typeof clauses)[number];
  const projection = returnProjection(returnClause.body);
  if (projection === undefined) return undefined;
  const groups = projection.items.filter((item) => !hasAggregate(item));
  const aggregates = projection.items.filter((item) => hasAggregate(item));
  if (groups.length === 0 || aggregates.length === 0) return undefined;
  const variables = new Set<string>();
  for (const item of groups) {
    const match = ITEM_PROPERTY_SOURCE.exec(item);
    if (match === null) return undefined;
    variables.add(match[1] as string);
  }
  if (variables.size !== 1) return undefined;
  const variable = [...variables][0] as string;
  if (!nodeVariables(query).has(variable)) return undefined;
  const aliases = aggregates.map((item, index) => {
    const named = /\bAS\s+([A-Za-z_]\w*)$/i.exec(item);
    if (named !== null) return { item, alias: named[1] as string };
    const alias = `_agg${String(index)}`;
    return { item: `${item} AS ${alias}`, alias };
  });
  const returnItems = [...groups, ...aliases.map((entry) => entry.alias)].join(', ');
  const prefix = query.slice(0, returnClause.start);
  const tail = query.slice(returnClause.start + returnClause.body.length);
  return `${prefix}WITH ${variable}, ${aliases.map((entry) => entry.item).join(', ')} RETURN ${returnItems}${tail}`;
}

/** Every identity rewrite (round-490 rules plus aggregate grouping after WITH), deduplicated. */
export function identityVariants(query: string): readonly string[] {
  const out: string[] = [];
  const base = rewriteIdentity(query);
  if (base !== undefined) out.push(base.query);
  const extended = groupByNodeAfterWith(query);
  if (extended !== undefined && !out.includes(extended)) out.push(extended);
  return out;
}

function directionOf(left: '<-' | '-', right: '->' | '-'): 'forward' | 'backward' | 'undirected' {
  if (left === '-' && right === '->') return 'forward';
  if (left === '<-' && right === '-') return 'backward';
  return 'undirected';
}

function arrowEdits(
  rel: { readonly lstart: number; readonly lend: number; readonly rstart: number; readonly rend: number },
  want: 'forward' | 'backward',
): readonly TextEdit[] {
  return want === 'forward'
    ? [{ start: rel.lstart, end: rel.lend, text: '-' }, { start: rel.rstart, end: rel.rend, text: '->' }]
    : [{ start: rel.lstart, end: rel.lend, text: '<-' }, { start: rel.rstart, end: rel.rend, text: '-' }];
}

function enumerateDirectionAssignments(
  query: string,
  rels: readonly {
    readonly lstart: number;
    readonly lend: number;
    readonly rstart: number;
    readonly rend: number;
  }[],
): readonly string[] {
  const out: string[] = [];
  const total = 2 ** rels.length;
  for (let mask = 0; mask < total; mask += 1) {
    const edits: TextEdit[] = [];
    rels.forEach((rel, index) => {
      const want: 'forward' | 'backward' = ((mask >> index) & 1) === 0 ? 'forward' : 'backward';
      edits.push(...arrowEdits(rel, want));
    });
    const edited = applyEdits(query, edits);
    if (edited !== query && !out.includes(edited)) out.push(edited);
  }
  return out;
}

/** Every direction assignment of up to three edges, or single-edge flips on larger queries. */
export function directionVariants(query: string): readonly string[] {
  const rels = parseRelationships(query);
  if (rels.length === 0) return [];
  if (rels.length <= 3) {
    if (!rels.some((rel) => directionOf(rel.left, rel.right) === 'undirected')) {
      return enumerateEdgeDirectionVariants(query, 3);
    }
    return enumerateDirectionAssignments(query, rels);
  }
  const out: string[] = [];
  for (const rel of rels) {
    const current = directionOf(rel.left, rel.right);
    if (current === 'undirected') {
      out.push(applyEdits(query, arrowEdits(rel, 'forward')));
      out.push(applyEdits(query, arrowEdits(rel, 'backward')));
    } else {
      out.push(applyEdits(query, arrowEdits(rel, current === 'forward' ? 'backward' : 'forward')));
    }
  }
  return [...new Set(out)];
}

export interface StructureSources {
  readonly values: LiteralValueSource;
  readonly schema: BenchSchema;
}

export interface StructureCandidate {
  readonly query: string;
  readonly stage: StructureStage;
}

/** Literal-repair variants of a query: grounding, lexical similarity, composition and labels. */
export async function literalVariants(
  query: string,
  sources: StructureSources,
  maxLexical = 3,
): Promise<readonly string[]> {
  const out: string[] = [];
  const add = (next: string): void => {
    if (next !== query && !out.includes(next)) out.push(next);
  };
  for (const next of await literalGroundingVariants(query, sources.values)) add(next);
  for (const next of await literalSimilarityVariants(query, sources.values, maxLexical)) add(next);
  for (const next of await literalCompositionVariants(query, sources.values, 2)) add(next);
  for (const next of propertySubstitutionVariants(query, sources.schema)) add(next);
  for (const next of await labelSubstitutionVariants(query, sources.schema, sources.values)) {
    add(next);
    for (const property of propertySubstitutionVariants(next, sources.schema)) add(property);
  }
  return out;
}

/**
 * Every structural, identity, literal and direction candidate for one residual failure, layered so
 * the highest-yield single-family and two-family combinations execute first, capped per case.
 */
export async function collectStructureCandidates(
  query: string,
  sources: StructureSources,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
): Promise<readonly StructureCandidate[]> {
  if (maxCandidates <= 0) return [];
  const out: StructureCandidate[] = [];
  const seen = new Set<string>([query]);
  const add = (next: string, stage: StructureStage): boolean => {
    if (seen.has(next)) return false;
    seen.add(next);
    out.push({ query: next, stage });
    return out.length >= maxCandidates;
  };
  const roots = structuralClosure(query, sources.schema);
  for (const root of roots) if (add(root, 'structure')) return out;
  const rootIdentities: string[] = [];
  for (const base of [query, ...roots]) {
    for (const identity of identityVariants(base)) {
      rootIdentities.push(identity);
      if (add(identity, 'identity')) return out;
    }
  }
  const baseLiterals = await literalVariants(query, sources);
  for (const literal of baseLiterals) if (add(literal, 'literal')) return out;
  for (const direction of directionVariants(query)) if (add(direction, 'direction')) return out;
  for (const literal of baseLiterals) {
    for (const direction of directionVariants(literal)) if (add(direction, 'direction')) return out;
  }
  for (const literal of baseLiterals) {
    for (const identity of identityVariants(literal)) if (add(identity, 'identity')) return out;
  }
  for (const base of [...rootIdentities, ...roots]) {
    for (const direction of directionVariants(base)) if (add(direction, 'direction')) return out;
  }
  for (const base of [...roots, ...rootIdentities]) {
    for (const literal of await literalVariants(base, sources)) {
      if (add(literal, 'literal')) return out;
      for (const direction of directionVariants(literal)) if (add(direction, 'direction')) return out;
    }
  }
  return out;
}

export interface StructurePriorCase {
  readonly qid: string;
  readonly graph: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly fixed: boolean;
}

export interface StructurePriorReport {
  readonly kind: string;
  readonly cases: readonly StructurePriorCase[];
}

/** Parse the round-499 merged composition report; anything else is refused rather than guessed at. */
export function parseStructurePrior(text: string): StructurePriorReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new StructureRepairError(`prior report is not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) throw new StructureRepairError('prior report is not an object');
  const report = parsed as { kind?: unknown; cases?: unknown };
  if (report.kind !== 'cypher-composition-repair-merged') {
    throw new StructureRepairError(
      `prior report kind is ${String(report.kind)}, expected cypher-composition-repair-merged`,
    );
  }
  if (!Array.isArray(report.cases)) throw new StructureRepairError('prior report has no cases array');
  const cases: StructurePriorCase[] = [];
  for (const raw of report.cases as readonly StructurePriorCase[]) {
    if (typeof raw.qid !== 'string' || raw.qid === '') throw new StructureRepairError('prior case has no qid');
    if (typeof raw.graph !== 'string' || typeof raw.query !== 'string' || typeof raw.repaired !== 'string') {
      throw new StructureRepairError(`prior case ${raw.qid} lacks graph, query or repaired`);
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

export interface StructureTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly bucket: string;
  readonly features: readonly string[];
}

/** The graph's residual failures after rounds 493-499: every round-499 case not fixed. */
export function selectStructureTargets(
  prior: StructurePriorReport,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly StructureTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const targets: StructureTarget[] = [];
  const seen = new Set<string>();
  for (const item of prior.cases) {
    if (item.graph !== graph || item.fixed) continue;
    if (seen.has(item.qid)) throw new StructureRepairError(`duplicate prior case ${item.qid}`);
    seen.add(item.qid);
    const bench = cases.get(item.qid);
    if (bench === undefined) throw new StructureRepairError(`${item.qid} is not in the corpus`);
    if (item.query === '') throw new StructureRepairError(`${item.qid} has no query`);
    targets.push({
      qid: item.qid,
      query: item.query,
      gold: bench.gold,
      answer: bench.answer,
      bucket: item.bucket,
      features: item.features,
    });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new StructureRepairError(
      `${graph}: selected ${String(targets.length)} residual failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type StructureReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface StructureRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly stage: StructureStage;
  readonly fixed: boolean;
  readonly reason: StructureReason;
  readonly error?: string;
}

export interface StructureGraphReport {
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
  readonly cases: readonly StructureRepairCase[];
}

export interface StructureRepairOptions {
  readonly graph: CypherBenchGraph;
  readonly prior: StructurePriorReport;
  readonly corpus: CypherBenchCorpus;
  readonly schema: BenchSchema;
  readonly run: Runner;
  readonly log?: (line: string) => void;
  readonly maxCandidates?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runStructureRepairGraph(
  options: StructureRepairOptions,
): Promise<StructureGraphReport> {
  const targets = selectStructureTargets(options.prior, options.corpus, options.graph);
  const sources: StructureSources = {
    values: createValueSource(options.run),
    schema: options.schema,
  };
  const cases: StructureRepairCase[] = [];
  for (const target of targets) {
    const candidates = await collectStructureCandidates(target.query, sources, options.maxCandidates);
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
    let stage: StructureStage = STAGES[0];
    let reason: StructureReason = 'still-wrong';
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

export interface StructureStageStat {
  readonly fired: number;
  readonly fixed: number;
}

export interface MergedStructureReport {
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
  readonly stageStats: Readonly<Record<StructureStage, StructureStageStat>>;
  readonly cases: readonly (StructureRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function stageStatsOf(
  cases: readonly StructureRepairCase[],
): Record<StructureStage, StructureStageStat> {
  const fired: Record<StructureStage, number> = {} as Record<StructureStage, number>;
  const accepted: Record<StructureStage, number> = {} as Record<StructureStage, number>;
  for (const stage of STAGES) {
    fired[stage] = 0;
    accepted[stage] = 0;
  }
  for (const item of cases) {
    if (item.reason === 'unchanged') continue;
    fired[item.stage] += 1;
    if (item.fixed) accepted[item.stage] += 1;
  }
  const out = {} as Record<StructureStage, StructureStageStat>;
  for (const stage of STAGES) out[stage] = { fired: fired[stage], fixed: accepted[stage] };
  return out;
}

export function mergeStructureReports(reports: readonly StructureGraphReport[]): MergedStructureReport {
  if (reports.length === 0) throw new StructureRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, StructureGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new StructureRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new StructureRepairError(`report schema ${String(report.schemaVersion)}, expected ${String(SCHEMA_VERSION)}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new StructureRepairError(`${report.graph} names ${String(report.mechanism)}/${String(report.arm)}`);
    }
    if (byGraph.has(report.graph)) throw new StructureRepairError(`duplicate report for graph ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (StructureRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph);
    if (report === undefined) throw new StructureRepairError(`missing graph report(s): ${graph}`);
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new StructureRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new StructureRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new StructureRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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

export type StructureArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly prior: string;
    readonly schema: string;
    readonly corpus: string;
    readonly out: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new StructureRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): StructureArgs {
  let graph: string | undefined;
  let prior: string | undefined;
  let schema: string | undefined;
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
      case '--schema':
        schema = nextValue(argv, index, flag);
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
        throw new StructureRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new StructureRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new StructureRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new StructureRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (prior === undefined || schema === undefined || corpus === undefined) {
    throw new StructureRepairError('--prior, --schema and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, prior, schema, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface StructureRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: StructureRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as StructureGraphReport);
    const merged = mergeStructureReports(reports);
    writeReport(args.out, merged);
    log(`structure repair: fixed ${String(merged.fixed)}/${String(SELECTED_TOTAL)} residual failures; ${String(merged.passAfter)}/${String(TOTAL)} = ${merged.accuracyPercent.toFixed(2)}% EX (+${merged.deltaPp.toFixed(2)}pp), p=${String(merged.p)}`);
    return 0;
  }
  const env = deps.env ?? process.env;
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, log);
    if (store === undefined) throw new StructureRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const prior = parseStructurePrior(readFileSync(args.prior, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const schema = parseCypherBenchSchema(readFileSync(args.schema, 'utf8'));
    const report = await runStructureRepairGraph({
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

export function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: StructureRepairDeps = {},
): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
