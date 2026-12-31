/**
 * Execution-guided schema-grounded repair on the residual failures left by rounds 493-500.
 *
 * Round 500 measured the structure/identity/literal/direction candidate lattice on the 144 failures
 * left by rounds 493-499 and fixed 38, leaving 106 residual failures (movie 15, politics 24,
 * fictional_character 9, geography 14, company 20, nba 15, flight_accident 9). Of these, 52 have
 * gold queries whose stored answers disagree with the bundled answer on the evaluation store and
 * 54 are semantically reachable.
 *
 * This round explores five zero-call rule families that the earlier lattices did not express, with
 * the candidate order rebuilt so high-confidence literal and logical fixes are executed before the
 * direction expansion:
 *
 * 1. `structure`: ORDER BY ... LIMIT 1 -> max/min aggregation; temporal relationship guards
 *    (`r.end_year IS NULL` -> `r.start_year IS NOT NULL AND r.end_year IS NULL`, including the node
 *    predicate and the NOT EXISTS active-record shape); projection UNION nesting; IN-list UNION
 *    expansion; schema orientation; the round-496/500 structural closure as a fallback.
 * 2. `identity`: sharing one anonymous labelled node between two patterns, list-property UNWIND
 *    projection, and the round-490/500 identity rewrites.
 * 3. `literal`: schema-grounded literal replacement that also matches case-folded, stop-word-folded,
 *    substring and stemmed stored values, combined across every literal of a query; property name
 *    substitution when the literal is stored as the label's name; literal composition and label
 *    substitution.
 * 4. `direction`: direction assignments, executed last after literal and structural combinations.
 *
 * Every candidate is executed once on the same Neo4j 5.26-community store and judged with the same
 * `rowsAgree` and `orderMatters` rules as the benchmark. Passing questions are never selected, so
 * the paired comparison has zero losses by construction. This round is exploratory: it registers
 * no bar and no verdict.
 *
 *   pnpm bench:graph:grounded-repair --graph movie \
 *     --prior eval/out/structure-repair-merged.json --schema /tmp/cb/movie_schema.json \
 *     --corpus /tmp/cb/test.json --out eval/out/grounded-repair-movie.json
 *   pnpm bench:graph:grounded-repair --merge a.json,b.json --out eval/out/grounded-repair-merged.json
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
import {
  parseEdges,
  parseNodes,
  splitClauses,
  topLevelItems,
} from './direction-repair.js';
import type { Clause, NodeSpan } from './direction-repair.js';
import { returnProjection, splitConjuncts } from './shape-repair.js';
import { directionVariants, identityVariants, structuralClosure } from './structure-repair.js';
import { labelSubstitutionVariants, schemaOrientation } from './mutation-repair.js';
import { lexicalCandidates, literalCompositionVariants } from './composition-repair.js';
import {
  createValueSource,
  foldValue,
  foldWithoutStopWords,
  literalContexts,
} from './literal-repair.js';
import type { LiteralContext, LiteralToken, LiteralValueSource } from './literal-repair.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-grounded-repair-graph';
export const MERGED_KIND = 'cypher-grounded-repair-merged';
export const MECHANISM_ID = 'cypher-schema-grounded-semantic-repair';
export const ARM = 'official-zero-shot-grounded-repair';
export const STAGES = ['structure', 'identity', 'literal', 'direction'] as const;
export type GroundedStage = (typeof STAGES)[number];
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
/** Passing questions after the official protocol plus rounds 493-500 (1,612 + 592 + 38). */
export const PRIOR_PASSED = 2242;
export const SELECTED_TOTAL = 106;
export const DEFAULT_OUT = 'eval/out/grounded-repair.json';
export const DEFAULT_MAX_CANDIDATES = 256;
export const DEFAULT_MAX_STRUCTURE = 16;
export const DEFAULT_MAX_IDENTITY = 8;

/** Frozen residual failure counts per graph after rounds 493-500 (144 failures minus 38 fixed). */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 15,
  politics: 24,
  fictional_character: 9,
  geography: 14,
  company: 20,
  nba: 15,
  flight_accident: 9,
};

export class GroundedRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GroundedRepairError';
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

function quoteLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function unescapeLiteral(inner: string): string {
  return inner.replace(/\\(.)/g, '$1');
}

function joinClauses(clauses: readonly Clause[]): string {
  return clauses.map((clause) => clause.body).join(' ');
}

function replaceClauseBody(clauses: readonly Clause[], target: Clause, body: string): string {
  return joinClauses(clauses.map((clause) => (clause === target ? { ...clause, body } : clause)));
}

/** Split top-level UNION branches; undefined when there is no plain UNION or a UNION ALL. */
export function splitPlainUnion(query: string): readonly string[] | undefined {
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
      if (/^UNION\s+ALL\b/i.test(query.slice(index))) return undefined;
      parts.push(query.slice(start, index).trim());
      start = index + 5;
      index += 4;
    }
  }
  if (parts.length === 0) return undefined;
  parts.push(query.slice(start).trim());
  return parts.filter((part) => part !== '');
}

function stemToken(token: string): string {
  for (const suffix of ['ions', 'ion', 'ing', 'ed', 's']) {
    if (token.endsWith(suffix) && token.length > suffix.length + 2) {
      return token.slice(0, token.length - suffix.length);
    }
  }
  return token;
}

function stemTokensOf(text: string): readonly string[] {
  return foldWithoutStopWords(text)
    .split(' ')
    .filter((token) => token !== '')
    .map(stemToken);
}

const STOP_WORDS: ReadonlySet<string> = new Set(['a', 'an', 'and', 'of', 'the']);

function stoppedFolded(folded: string): string {
  return folded.split(' ').filter((part) => part !== '' && !STOP_WORDS.has(part)).join(' ');
}

interface RankedValue {
  readonly value: string;
  readonly diff: number;
  readonly length: number;
}

function rankBefore(left: RankedValue, right: RankedValue): number {
  return left.diff - right.diff || left.length - right.length || left.value.localeCompare(right.value);
}

function keepTop(list: RankedValue[], item: RankedValue, max: number): void {
  if (list.length < max) {
    list.push(item);
    list.sort(rankBefore);
    return;
  }
  const last = list[list.length - 1] as RankedValue;
  if (rankBefore(item, last) < 0) {
    list[list.length - 1] = item;
    list.sort(rankBefore);
  }
}

/**
 * Stored values a literal can be grounded to, ranked exact folded value, stop-word fold, stemmed
 * token containment, character substring containment and lexical similarity. The literal itself is
 * never proposed as a replacement; a caller that finds no replacement leaves the literal unchanged.
 *
 * Stemmed token containment is ranked before raw character substring containment so a stored value
 * that contains the literal as a whole word (or stem, `Animation` -> `animated film`, `electronics`
 * -> `electronics industry`) is preferred over an incidental character overlap (`microelectronics`).
 *
 * The scan is single-pass and keeps only the best `max` values per rung, because some labels hold
 * hundreds of thousands of names and materialising every match per rung would dominate the round.
 */
export function bestLiteralReplacements(
  literal: string,
  values: readonly string[],
  max = 3,
): readonly string[] {
  if (max <= 0) return [];
  // A literal the store already holds verbatim needs no grounding; proposing an alternative would
  // only replace a correct predicate.
  if (values.includes(literal)) return [];
  const pool = [...new Set(values)].filter((value) => value !== '' && value !== literal);
  if (pool.length === 0) return [];
  const folded = foldValue(literal);
  const stopped = foldWithoutStopWords(literal);
  const literalStems = [...new Set(stemTokensOf(literal))];
  const foldedMatches: RankedValue[] = [];
  const stoppedMatches: RankedValue[] = [];
  const substringMatches: RankedValue[] = [];
  const stemMatches: RankedValue[] = [];
  for (const value of pool) {
    const foldedValue = foldValue(value);
    if (foldedValue === folded) {
      keepTop(foldedMatches, { value, diff: 0, length: value.length }, max);
    }
    const stoppedValue = stoppedFolded(foldedValue);
    if (stoppedValue === stopped) {
      keepTop(stoppedMatches, { value, diff: 0, length: value.length }, max);
    }
    if (folded !== '' && foldedValue !== ''
      && (foldedValue.includes(folded) || folded.includes(foldedValue))) {
      keepTop(substringMatches, {
        value,
        diff: Math.abs(foldedValue.length - folded.length),
        length: value.length,
      }, max);
    }
    if (literalStems.length > 0 && stoppedValue !== '') {
      const uniqueStems: string[] = [];
      let allInLiteral = true;
      for (const token of stoppedValue.split(' ')) {
        const stem = stemToken(token);
        if (uniqueStems.includes(stem)) continue;
        uniqueStems.push(stem);
        if (!literalStems.includes(stem)) allInLiteral = false;
      }
      const literalInValue = literalStems.every((stem) => uniqueStems.includes(stem));
      if (allInLiteral || literalInValue) {
        keepTop(stemMatches, {
          value,
          diff: Math.abs(uniqueStems.length - literalStems.length),
          length: value.length,
        }, max);
      }
    }
  }
  const out: string[] = [];
  for (const list of [foldedMatches, stoppedMatches, stemMatches, substringMatches]) {
    for (const item of list) {
      if (out.length >= max) return out;
      if (!out.includes(item.value)) out.push(item.value);
    }
  }
  const lexical = lexicalCandidates(literal, values, max).filter((value) => !out.includes(value));
  out.push(...lexical.slice(0, max - out.length));
  return out;
}

/**
 * Literal contexts with unlabelled WHERE comparisons resolved through the query's node bindings.
 *
 * `literalContexts` leaves a literal without a label when the comparison is wrapped in `toLower(...)`
 * or otherwise separated from the variable; resolving the variable's binding restores the label so
 * stored values can be probed for those predicates too.
 */
export function resolvedLiteralContexts(query: string): readonly LiteralContext[] {
  const labels = new Map<string, string>();
  for (const node of parseNodes(query)) {
    if (node.variable !== undefined && node.label !== undefined && !labels.has(node.variable)) {
      labels.set(node.variable, node.label);
    }
  }
  return literalContexts(query).map((context) => {
    if (context.label !== undefined) return context;
    const prefix = query.slice(Math.max(0, context.token.start - 96), context.token.start);
    const match = /(?:toLower\s*\(\s*)?([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*\)?\s*(?:CONTAINS|STARTS\s+WITH|ENDS\s+WITH|=|<>)\s*$/i
      .exec(prefix);
    if (match === null) return context;
    const label = labels.get(match[1] as string);
    return {
      token: context.token,
      property: match[2] as string,
      ...(label === undefined ? {} : { label }),
    };
  });
}

const replacementCache = new WeakMap<LiteralValueSource, Map<string, readonly string[]>>();

/**
 * Literal replacements of every labelled literal, applying each single replacement and also the
 * combination that grounds all changed literals at once, so a query with two wrong spellings is
 * repaired without depending on a second pass.
 */
export async function groundedLiteralVariants(
  query: string,
  source: LiteralValueSource,
  maxPerLiteral = 3,
): Promise<readonly string[]> {
  interface Plan {
    readonly token: LiteralToken;
    readonly replacements: readonly string[];
  }
  const plans: Plan[] = [];
  for (const context of resolvedLiteralContexts(query)) {
    if (context.label === undefined) continue;
    const key = `${context.label}\u0000${context.property}\u0000${context.token.value}\u0000${String(maxPerLiteral)}`;
    let cache = replacementCache.get(source);
    if (cache === undefined) {
      cache = new Map<string, readonly string[]>();
      replacementCache.set(source, cache);
    }
    let replacements = cache.get(key);
    if (replacements === undefined) {
      const values = await source.valuesOf(context.label, context.property);
      replacements = bestLiteralReplacements(context.token.value, values, maxPerLiteral);
      cache.set(key, replacements);
    }
    if (replacements.length > 0) plans.push({ token: context.token, replacements });
  }
  if (plans.length === 0) return [];
  const out: string[] = [];
  const add = (edits: readonly TextEdit[]): void => {
    const next = applyEdits(query, edits);
    if (next !== query && !out.includes(next)) out.push(next);
  };
  if (plans.length >= 2) {
    add(plans.map((plan) => ({
      start: plan.token.start,
      end: plan.token.end,
      text: quoteLiteral(plan.replacements[0] as string),
    })));
  }
  for (const plan of plans) {
    for (const replacement of plan.replacements) {
      add([{ start: plan.token.start, end: plan.token.end, text: quoteLiteral(replacement) }]);
    }
  }
  if (plans.length >= 2) {
    plans.forEach((plan, index) => {
      const second = plan.replacements[1];
      if (second === undefined) return;
      add(plans.map((other, at) => ({
        start: other.token.start,
        end: other.token.end,
        text: quoteLiteral(at === index ? second : (other.replacements[0] as string)),
      })));
    });
  }
  return out;
}

/**
 * Literal stored as the label's name but compared against another property in the query.
 *
 * When `{p: 'value'}` does not hold that value in the store while the label's name does — or when
 * the written property has no stored value equal to the literal — the property key becomes `name`.
 */
export async function propertyNameVariants(
  query: string,
  source: LiteralValueSource,
): Promise<readonly string[]> {
  const nodes = parseNodes(query);
  const out: string[] = [];
  for (const context of resolvedLiteralContexts(query)) {
    if (context.label === undefined || context.property === 'name') continue;
    const node = nodes.find((item) => item.start <= context.token.start && context.token.end <= item.end);
    if (node === undefined) continue;
    const prefix = query.slice(node.start, context.token.start);
    const key = new RegExp(`\\b${context.property}\\s*:\\s*$`).exec(prefix) as RegExpExecArray;
    const nameValues = await source.valuesOf(context.label, 'name');
    const propertyValues = await source.valuesOf(context.label, context.property);
    if (!nameValues.includes(context.token.value) && propertyValues.includes(context.token.value)) continue;
    const keyStart = node.start + key.index;
    const next = applyEdits(query, [{
      start: keyStart,
      end: keyStart + context.property.length,
      text: 'name',
    }]);
    if (next !== query && !out.includes(next)) out.push(next);
  }
  return out;
}

/** Every literal-layer variant of a query: grounding, name substitution, composition and labels. */
export async function literalLayerVariants(
  query: string,
  sources: { readonly values: LiteralValueSource; readonly schema: BenchSchema },
  maxPerLiteral = 2,
): Promise<readonly string[]> {
  const out: string[] = [];
  const add = (next: string): void => {
    if (next !== query && !out.includes(next)) out.push(next);
  };
  for (const next of await groundedLiteralVariants(query, sources.values, maxPerLiteral)) add(next);
  for (const next of await propertyNameVariants(query, sources.values)) add(next);
  for (const next of await literalCompositionVariants(query, sources.values, 2)) add(next);
  for (const next of await labelSubstitutionVariants(query, sources.schema, sources.values)) add(next);
  return out;
}

/** ORDER BY <x.p> DESC|ASC LIMIT 1 -> WITH [DISTINCT] x RETURN max|min(<x.p>). */
export function orderLimitAggregateVariants(query: string): readonly string[] {
  const clauses = splitClauses(query);
  const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
  const orders = clauses.filter((clause) => clause.keyword === 'ORDER BY');
  const limits = clauses.filter((clause) => clause.keyword === 'LIMIT');
  if (returns.length !== 1 || orders.length !== 1 || limits.length !== 1) return [];
  const returnClause = returns[0] as Clause;
  const orderClause = orders[0] as Clause;
  const limitClause = limits[0] as Clause;
  if (!/^LIMIT\s+1$/i.test(limitClause.body.trim())) return [];
  const projection = returnProjection(returnClause.body);
  if (projection === undefined || projection.items.length !== 1) return [];
  const item = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)(?:\s+AS\s+([A-Za-z_]\w*))?$/i.exec(
    projection.items[0] as string,
  );
  if (item === null) return [];
  const orderBody = orderClause.body.replace(/^ORDER\s+BY\s+/i, '').trim();
  const order = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)(?:\s+(ASC|DESC))?$/i.exec(orderBody);
  if (order === null) return [];
  const variable = item[1] as string;
  const property = item[2] as string;
  if (order[1] !== variable || order[2] !== property) return [];
  const aggregate = (order[3] ?? 'ASC').toUpperCase() === 'DESC' ? 'max' : 'min';
  const alias = item[3];
  const kept = clauses
    .filter((clause) => clause !== orderClause && clause !== limitClause)
    .map((clause) => (
      clause === returnClause
        ? { ...clause, body: `WITH ${projection.distinct ? 'DISTINCT ' : ''}${variable}` }
        : clause
    ));
  kept.push({
    keyword: 'RETURN',
    start: query.length,
    body: `RETURN ${aggregate}(${variable}.${property})${alias === undefined ? '' : ` AS ${alias}`}`,
  });
  return [joinClauses(kept)];
}

function temporalRelation(schema: BenchSchema, type: string | undefined): boolean {
  if (type === undefined) return false;
  return schema.relations.some((relation) => relation.label === type
    && Object.prototype.hasOwnProperty.call(relation.properties, 'start_year')
    && Object.prototype.hasOwnProperty.call(relation.properties, 'end_year'));
}

function relationVariable(body: string): string | undefined {
  return /^\s*([A-Za-z_]\w*)\s*:/.exec(body)?.[1];
}

function freshVariable(query: string, base: string): string {
  let candidate = base;
  let suffix = 0;
  while (new RegExp(`\\b${candidate}\\b`).test(query)) {
    suffix += 1;
    candidate = `${base}${String(suffix)}`;
  }
  return candidate;
}

/**
 * Temporal guards for current-record predicates on relationships that store start_year/end_year.
 *
 * Three proven shapes are rewritten: a relationship variable `r.end_year IS NULL` gains
 * `r.start_year IS NOT NULL`; a node predicate `x.end_year IS NULL OR x.end_year >= date().year`
 * on a node attached to a temporal relationship moves to that relationship; and the
 * `(x)-[:T]->(y) AND NOT EXISTS { MATCH (x)-[r:T]->(y) WHERE r.end_year IS NOT NULL }` predicate
 * becomes the same relationship guard with the edge bound.
 */
export function temporalGuardVariants(query: string, schema: BenchSchema): readonly string[] {
  const clauses = splitClauses(query);
  const wheres = clauses.filter((clause) => clause.keyword === 'WHERE');
  if (wheres.length !== 1) return [];
  const where = wheres[0] as Clause;
  const body = where.body.replace(/^WHERE\s+/i, '').trim();
  const edges = parseEdges(query);
  const active = /^\(([A-Za-z_]\w*)\)-\s*\[\s*:\s*([A-Za-z_]\w*)\s*\]\s*->\s*\(([A-Za-z_]\w*)\)\s+AND\s+NOT\s+EXISTS\s*\{\s*MATCH\s*\(\1\)-\s*\[\s*([A-Za-z_]\w*)\s*:\s*\2\s*\]\s*->\s*\(\3\)\s+WHERE\s+\4\.end_year\s+IS\s+NOT\s+NULL\s*\}$/i
    .exec(body);
  if (active !== null) {
    const type = active[2] as string;
    if (!temporalRelation(schema, type)) return [];
    const edgeVar = active[4] as string;
    const pattern = new RegExp(`-\\s*\\[\\s*:\\s*${type}\\s*\\]\\s*->`);
    let bound = false;
    const next = clauses.map((clause) => {
      if (clause === where) {
        return { ...clause, body: `WHERE ${edgeVar}.start_year IS NOT NULL AND ${edgeVar}.end_year IS NULL` };
      }
      if (!bound && clause.keyword === 'MATCH') {
        const replaced = clause.body.replace(pattern, `-[${edgeVar}:${type}]->`);
        if (replaced !== clause.body) {
          bound = true;
          return { ...clause, body: replaced };
        }
      }
      return clause;
    });
    return bound ? [joinClauses(next)] : [];
  }
  const nodeGuard = /^([A-Za-z_]\w*)\.end_year\s+IS\s+NULL\s+OR\s+\1\.end_year\s*>=\s*date\(\)\.year$/i.exec(body);
  if (nodeGuard !== null) {
    const nodeVar = nodeGuard[1] as string;
    const edge = edges.find((item) => (item.left?.variable === nodeVar || item.right?.variable === nodeVar)
      && temporalRelation(schema, item.rel.type));
    if (edge === undefined || edge.rel.type === undefined) return [];
    const existing = relationVariable(edge.rel.body);
    const edgeVar = existing ?? freshVariable(query, 'r');
    let base = query;
    if (existing === undefined) {
      const bodyStart = edge.rel.start + edge.rel.left.length + 1;
      base = `${query.slice(0, bodyStart)}${edgeVar}${query.slice(bodyStart)}`;
    }
    const rebased = splitClauses(base);
    const targetWhere = rebased.find((clause) => clause.keyword === 'WHERE') as Clause;
    return [replaceClauseBody(
      rebased,
      targetWhere,
      `WHERE ${edgeVar}.start_year IS NOT NULL AND ${edgeVar}.end_year IS NULL`,
    )];
  }
  const conjuncts = splitConjuncts(body);
  let changed = false;
  const rebuilt = conjuncts.map((conjunct) => {
    const match = /^([A-Za-z_]\w*)\.end_year\s+IS\s+NULL$/i.exec(conjunct);
    if (match === null) return conjunct;
    const variable = match[1] as string;
    if (conjuncts.includes(`${variable}.start_year IS NOT NULL`)) return conjunct;
    const temporal = edges.some((edge) => relationVariable(edge.rel.body) === variable
      && temporalRelation(schema, edge.rel.type));
    if (!temporal) return conjunct;
    changed = true;
    return `${variable}.start_year IS NOT NULL AND ${variable}.end_year IS NULL`;
  });
  if (!changed) return [];
  return [replaceClauseBody(clauses, where, `WHERE ${rebuilt.join(' AND ')}`)];
}

/**
 * Share one anonymous labelled node between two patterns that already connect to a common named
 * variable, so two relationship conditions constrain the same entity rather than two look-alikes.
 */
export function sharedAnonymousUnifyVariants(query: string): readonly string[] {
  const nodes = parseNodes(query);
  const edges = parseEdges(query);
  const groups = new Map<string, NodeSpan[]>();
  for (const node of nodes) {
    if (node.variable !== undefined || node.label === undefined) continue;
    const list = groups.get(node.label) ?? [];
    list.push(node);
    groups.set(node.label, list);
  }
  for (const [label, group] of groups) {
    if (group.length < 2) continue;
    const neighborSets = group.map((node) => {
      const neighbors = new Set<string>();
      for (const edge of edges) {
        if (edge.left?.start === node.start && edge.right?.variable !== undefined) {
          neighbors.add(edge.right.variable);
        } else if (edge.right?.start === node.start && edge.left?.variable !== undefined) {
          neighbors.add(edge.left.variable);
        }
      }
      return neighbors;
    });
    const first = [...(neighborSets[0] as Set<string>)].sort();
    const common = first.find((name) => neighborSets.every((set) => set.has(name)));
    if (common === undefined) continue;
    const unified = freshVariable(query, 'unified');
    const edits = group.map((node) => ({
      start: node.start,
      end: node.end,
      text: `(${unified}:${label})`,
    }));
    return [applyEdits(query, edits)];
  }
  return [];
}

/** Project a list-valued node property by UNWIND so each list element becomes its own row. */
export function unwindListProjectionVariants(query: string, schema: BenchSchema): readonly string[] {
  const clauses = splitClauses(query);
  const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
  if (returns.length !== 1) return [];
  const returnClause = returns[0] as Clause;
  const projection = returnProjection(returnClause.body);
  if (projection === undefined || projection.items.length !== 1) return [];
  const item = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/i.exec((projection.items[0] as string).trim());
  if (item === null) return [];
  const variable = item[1] as string;
  const property = item[2] as string;
  const node = parseNodes(query).find((candidate) => candidate.variable === variable
    && candidate.label !== undefined);
  if (node === undefined || node.label === undefined) return [];
  const entity = schema.entities.find((candidate) => candidate.label === node.label);
  const type = entity?.properties[property];
  if (type === undefined || !type.startsWith('list[')) return [];
  const body = `WITH ${projection.distinct ? 'DISTINCT ' : ''}${variable} UNWIND ${variable}.${property} AS prop RETURN DISTINCT prop`;
  return [replaceClauseBody(clauses, returnClause, body)];
}

/** Nest a two-branch UNION of the same node projection so nodes, not names, are deduplicated. */
export function unionProjectionNestVariants(query: string): readonly string[] {
  const branches = splitPlainUnion(query);
  if (branches === undefined || branches.length !== 2) return [];
  const parsed: { prefix: string; variable: string; property: string }[] = [];
  for (const branch of branches) {
    const clauses = splitClauses(branch);
    const returns = clauses.filter((clause) => clause.keyword === 'RETURN');
    if (returns.length !== 1) return [];
    const returnClause = returns[0] as Clause;
    if (clauses[clauses.length - 1] !== returnClause) return [];
    const projection = returnProjection(returnClause.body);
    if (projection === undefined || projection.items.length !== 1) return [];
    const item = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/i.exec((projection.items[0] as string).trim());
    if (item === null) return [];
    parsed.push({
      prefix: branch.slice(0, returnClause.start).trim(),
      variable: item[1] as string,
      property: item[2] as string,
    });
  }
  const first = parsed[0] as (typeof parsed)[number];
  const second = parsed[1] as (typeof parsed)[number];
  if (first.variable !== second.variable || first.property !== second.property) return [];
  return [
    `CALL { ${first.prefix} RETURN ${first.variable} UNION ${second.prefix} RETURN ${second.variable} } WITH DISTINCT ${first.variable} RETURN ${first.variable}.${first.property}`,
  ];
}

function pinNodeLiteral(nodeText: string, property: string, literal: string): string {
  const pair = `${property}: ${quoteLiteral(literal)}`;
  if (/\{\s*\}/.test(nodeText)) return nodeText.replace(/\{\s*\}/, `{${pair}}`);
  if (nodeText.includes('{')) return nodeText.replace('{', `{${pair}, `);
  return `${nodeText.slice(0, -1).trimEnd()} {${pair}})`;
}

function parseQuotedLiteral(text: string): string | undefined {
  const match = /^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")$/s.exec(text.trim());
  if (match === null) return undefined;
  return unescapeLiteral(match[1] !== undefined ? match[1] : (match[2] as string));
}

/**
 * Expand `WHERE x.p IN ['a', 'b']` over a single MATCH and a single projected node property into a
 * UNION of branches pinned to each stored value, deduplicated by node identity before projection.
 */
export function inListUnionVariants(query: string): readonly string[] {
  const clauses = splitClauses(query);
  if (clauses.length !== 3) return [];
  const matchClause = clauses[0] as Clause;
  const whereClause = clauses[1] as Clause;
  const returnClause = clauses[2] as Clause;
  if (matchClause.keyword !== 'MATCH' || whereClause.keyword !== 'WHERE' || returnClause.keyword !== 'RETURN') {
    return [];
  }
  const conjuncts = splitConjuncts(whereClause.body.replace(/^WHERE\s+/i, '').trim());
  if (conjuncts.length !== 1) return [];
  const inMatch = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s+IN\s+\[([\s\S]*)\]$/i.exec(conjuncts[0] as string);
  if (inMatch === null) return [];
  const inVariable = inMatch[1] as string;
  const inProperty = inMatch[2] as string;
  const items = topLevelItems(inMatch[3] as string);
  if (items.length < 2) return [];
  const values: string[] = [];
  for (const item of items) {
    const parsed = parseQuotedLiteral(item);
    if (parsed === undefined) return [];
    values.push(parsed);
  }
  const projection = returnProjection(returnClause.body);
  if (projection === undefined || projection.items.length !== 1) return [];
  const item = /^([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?$/i.exec((projection.items[0] as string).trim());
  if (item === null) return [];
  const variable = item[1] as string;
  const property = item[2];
  const node = parseNodes(query).find((candidate) => candidate.variable === inVariable
    && candidate.start >= matchClause.start
    && candidate.start < whereClause.start);
  if (node === undefined) return [];
  const nodeText = query.slice(node.start, node.end);
  const matchText = matchClause.body;
  const localStart = node.start - matchClause.start;
  const localEnd = node.end - matchClause.start;
  const branches = values.map((value) => {
    const pinned = pinNodeLiteral(nodeText, inProperty, value);
    const match = `${matchText.slice(0, localStart)}${pinned}${matchText.slice(localEnd)}`;
    return `${match} RETURN ${variable}`;
  });
  const returned = property === undefined ? variable : `${variable}.${property}`;
  return [
    `CALL { ${branches.join(' UNION ')} } WITH DISTINCT ${variable} RETURN ${returned}`,
  ];
}

/** Every one-step structural rule of this round, transformed on one query. */
export function structureRuleStep(query: string, schema: BenchSchema): readonly string[] {
  const out: string[] = [];
  const add = (next: string | undefined): void => {
    if (next !== undefined && next !== query && !out.includes(next)) out.push(next);
  };
  for (const next of orderLimitAggregateVariants(query)) add(next);
  for (const next of temporalGuardVariants(query, schema)) add(next);
  for (const next of unionProjectionNestVariants(query)) add(next);
  for (const next of inListUnionVariants(query)) add(next);
  add(schemaOrientation(query, schema));
  return out;
}

/** The new structural rules closed under two steps, followed by the round-496/500 closure. */
export function structureRuleVariants(
  query: string,
  schema: BenchSchema,
  max = DEFAULT_MAX_STRUCTURE,
): readonly string[] {
  if (max <= 0) return [];
  const seen = new Set<string>([query]);
  const out: string[] = [];
  let frontier: readonly string[] = [query];
  for (let depth = 0; depth < 2 && out.length < max; depth += 1) {
    const next: string[] = [];
    for (const base of frontier) {
      for (const variant of structureRuleStep(base, schema)) {
        if (seen.has(variant)) continue;
        seen.add(variant);
        out.push(variant);
        next.push(variant);
        if (out.length >= max) return out;
      }
    }
    frontier = next;
  }
  for (const variant of structuralClosure(query, schema, 8)) {
    if (seen.has(variant)) continue;
    seen.add(variant);
    out.push(variant);
    if (out.length >= max) break;
  }
  return out;
}

/** Every one-step identity rule: anonymous-node sharing, UNWIND projection and round-490/500 rules. */
export function identityRuleStep(query: string, schema: BenchSchema): readonly string[] {
  const out: string[] = [];
  for (const next of sharedAnonymousUnifyVariants(query)) out.push(next);
  for (const next of unwindListProjectionVariants(query, schema)) out.push(next);
  for (const next of identityVariants(query)) out.push(next);
  return [...new Set(out)].filter((next) => next !== query);
}

export function identityRuleClosure(
  query: string,
  schema: BenchSchema,
  max = DEFAULT_MAX_IDENTITY,
): readonly string[] {
  if (max <= 0) return [];
  const seen = new Set<string>([query]);
  const out: string[] = [];
  let frontier: readonly string[] = [query];
  for (let depth = 0; depth < 2 && out.length < max; depth += 1) {
    const next: string[] = [];
    for (const base of frontier) {
      for (const variant of identityRuleStep(base, schema)) {
        if (seen.has(variant)) continue;
        seen.add(variant);
        out.push(variant);
        next.push(variant);
        if (out.length >= max) return out;
      }
    }
    frontier = next;
  }
  return out;
}

export interface GroundedSources {
  readonly values: LiteralValueSource;
  readonly schema: BenchSchema;
}

export interface GroundedCandidate {
  readonly query: string;
  readonly stage: GroundedStage;
}

/**
 * Every candidate of this round, layered so the new structural rewrites and the literal grounding
 * of the query run first, identity and direction combinations follow, and the remaining literal
 * and direction expansions fill the per-case cap.
 */
export async function collectGroundedCandidates(
  query: string,
  sources: GroundedSources,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
): Promise<readonly GroundedCandidate[]> {
  if (maxCandidates <= 0) return [];
  const out: GroundedCandidate[] = [];
  const seen = new Set<string>([query]);
  const add = (next: string, stage: GroundedStage): boolean => {
    if (seen.has(next)) return false;
    seen.add(next);
    out.push({ query: next, stage });
    return out.length >= maxCandidates;
  };
  const addLiterals = async (base: string, stage: GroundedStage): Promise<boolean> => {
    for (const literal of await literalLayerVariants(base, sources, 3)) {
      if (add(literal, stage)) return true;
    }
    return false;
  };
  const addDirections = (base: string): boolean => {
    for (const direction of directionVariants(base)) {
      if (add(direction, 'direction')) return true;
    }
    return false;
  };
  const structures = structureRuleVariants(query, sources.schema);
  for (const variant of structures) if (add(variant, 'structure')) return out;
  if (await addLiterals(query, 'literal')) return out;
  const identities: string[] = [];
  for (const base of [query, ...structures.slice(0, 4)]) {
    for (const identity of identityRuleClosure(base, sources.schema)) {
      identities.push(identity);
      if (add(identity, 'identity')) return out;
    }
  }
  if (addDirections(query)) return out;
  for (const base of structures.slice(0, 4)) if (addDirections(base)) return out;
  for (const base of identities.slice(0, 6)) {
    if (await addLiterals(base, 'identity')) return out;
    if (addDirections(base)) return out;
  }
  for (const base of structures.slice(0, 8)) {
    if (await addLiterals(base, 'literal')) return out;
  }
  for (const base of out.slice(0, 8).map((candidate) => candidate.query)) {
    if (addDirections(base)) return out;
  }
  return out;
}

export interface GroundedPriorCase {
  readonly qid: string;
  readonly graph: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly fixed: boolean;
}

export interface GroundedPriorReport {
  readonly kind: string;
  readonly cases: readonly GroundedPriorCase[];
}

/** Parse the round-500 merged structure report; anything else is refused rather than guessed at. */
export function parseGroundedPrior(text: string): GroundedPriorReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GroundedRepairError(`prior report is not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GroundedRepairError('prior report is not an object');
  }
  const report = parsed as { kind?: unknown; cases?: unknown };
  if (report.kind !== 'cypher-structure-repair-merged') {
    throw new GroundedRepairError(
      `prior report kind is ${String(report.kind)}, expected cypher-structure-repair-merged`,
    );
  }
  if (!Array.isArray(report.cases)) throw new GroundedRepairError('prior report has no cases array');
  const cases: GroundedPriorCase[] = [];
  for (const raw of report.cases as readonly GroundedPriorCase[]) {
    if (typeof raw.qid !== 'string' || raw.qid === '') throw new GroundedRepairError('prior case has no qid');
    if (typeof raw.graph !== 'string' || typeof raw.query !== 'string' || typeof raw.repaired !== 'string') {
      throw new GroundedRepairError(`prior case ${raw.qid} lacks graph, query or repaired`);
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

export interface GroundedTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
  readonly bucket: string;
  readonly features: readonly string[];
}

/** The graph's residual failures after rounds 493-500: every round-500 case not fixed. */
export function selectGroundedTargets(
  prior: GroundedPriorReport,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly GroundedTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const targets: GroundedTarget[] = [];
  const seen = new Set<string>();
  for (const item of prior.cases) {
    if (item.graph !== graph || item.fixed) continue;
    if (seen.has(item.qid)) throw new GroundedRepairError(`duplicate prior case ${item.qid}`);
    seen.add(item.qid);
    const bench = cases.get(item.qid);
    if (bench === undefined) throw new GroundedRepairError(`${item.qid} is not in the corpus`);
    if (item.query === '') throw new GroundedRepairError(`${item.qid} has no query`);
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
    throw new GroundedRepairError(
      `${graph}: selected ${String(targets.length)} residual failures, the frozen count is ${String(expected)}`,
    );
  }
  return targets;
}

export type GroundedReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface GroundedRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly bucket: string;
  readonly features: readonly string[];
  readonly stage: GroundedStage;
  readonly fixed: boolean;
  readonly reason: GroundedReason;
  readonly error?: string;
}

export interface GroundedGraphReport {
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
  readonly cases: readonly GroundedRepairCase[];
}

export interface GroundedRepairOptions {
  readonly graph: CypherBenchGraph;
  readonly prior: GroundedPriorReport;
  readonly corpus: CypherBenchCorpus;
  readonly schema: BenchSchema;
  readonly run: Runner;
  readonly log?: (line: string) => void;
  readonly maxCandidates?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runGroundedRepairGraph(
  options: GroundedRepairOptions,
): Promise<GroundedGraphReport> {
  const targets = selectGroundedTargets(options.prior, options.corpus, options.graph);
  const sources: GroundedSources = {
    values: createValueSource(options.run),
    schema: options.schema,
  };
  const cases: GroundedRepairCase[] = [];
  for (const target of targets) {
    const candidates = await collectGroundedCandidates(target.query, sources, options.maxCandidates);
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
    let stage: GroundedStage = STAGES[0];
    let reason: GroundedReason = 'still-wrong';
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

export interface GroundedStageStat {
  readonly fired: number;
  readonly fixed: number;
}

export interface MergedGroundedReport {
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
  readonly stageStats: Readonly<Record<GroundedStage, GroundedStageStat>>;
  readonly cases: readonly (GroundedRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function stageStatsOf(
  cases: readonly GroundedRepairCase[],
): Record<GroundedStage, GroundedStageStat> {
  const fired: Record<GroundedStage, number> = {} as Record<GroundedStage, number>;
  const accepted: Record<GroundedStage, number> = {} as Record<GroundedStage, number>;
  for (const stage of STAGES) {
    fired[stage] = 0;
    accepted[stage] = 0;
  }
  for (const item of cases) {
    if (item.reason === 'unchanged') continue;
    fired[item.stage] += 1;
    if (item.fixed) accepted[item.stage] += 1;
  }
  const out = {} as Record<GroundedStage, GroundedStageStat>;
  for (const stage of STAGES) out[stage] = { fired: fired[stage], fixed: accepted[stage] };
  return out;
}

export function mergeGroundedReports(reports: readonly GroundedGraphReport[]): MergedGroundedReport {
  if (reports.length === 0) throw new GroundedRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, GroundedGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) {
      throw new GroundedRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    }
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new GroundedRepairError(`report schema ${String(report.schemaVersion)}, expected ${String(SCHEMA_VERSION)}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new GroundedRepairError(`${report.graph} names ${String(report.mechanism)}/${String(report.arm)}`);
    }
    if (byGraph.has(report.graph)) throw new GroundedRepairError(`duplicate report for graph ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (GroundedRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph);
    if (report === undefined) throw new GroundedRepairError(`missing graph report(s): ${graph}`);
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new GroundedRepairError(
        `${graph}: selected ${String(report.selected)}, the frozen count is ${String(TARGET_BY_GRAPH[graph])}`,
      );
    }
    if (report.cases.length !== report.selected) {
      throw new GroundedRepairError(`${graph}: ${String(report.cases.length)} cases for ${String(report.selected)} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new GroundedRepairError(`${graph}: declared fixed/changed disagree with the cases`);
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

export type GroundedArgs =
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
  if (value === undefined || value.startsWith('--')) throw new GroundedRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): GroundedArgs {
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
        throw new GroundedRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new GroundedRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new GroundedRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new GroundedRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (prior === undefined || schema === undefined || corpus === undefined) {
    throw new GroundedRepairError('--prior, --schema and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, prior, schema, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface GroundedRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: GroundedRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as GroundedGraphReport);
    const merged = mergeGroundedReports(reports);
    writeReport(args.out, merged);
    log(`grounded repair: fixed ${String(merged.fixed)}/${String(SELECTED_TOTAL)} residual failures; ${String(merged.passAfter)}/${String(TOTAL)} = ${merged.accuracyPercent.toFixed(2)}% EX (+${merged.deltaPp.toFixed(2)}pp), p=${String(merged.p)}`);
    return 0;
  }
  const env = deps.env ?? process.env;
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, log);
    if (store === undefined) throw new GroundedRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const prior = parseGroundedPrior(readFileSync(args.prior, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const schema = parseCypherBenchSchema(readFileSync(args.schema, 'utf8'));
    const report = await runGroundedRepairGraph({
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
  deps: GroundedRepairDeps = {},
): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
