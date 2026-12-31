/**
 * Zero-call error buckets for the wrong answers of a reading.
 *
 * The official-protocol reading scored 690 questions wrong under the released zero-shot baseline.
 * Before buying any repair arm, this tool asks what those 690 queries differ from the human query
 * in — with no model call and no database: a deterministic textual diff of the predicted Cypher
 * against the gold Cypher, plus the released question and answer for context.
 *
 * Each wrong case gets one **primary** bucket (the first matching rule in `WRONG_BUCKETS` order)
 * and any number of **features** (multi-label). The primary bucket is a reading convention, not a
 * claim of sole causation: when two rules fire, both are recorded in the per-case feature list so
 * the priority can be re-cut without another model call. `unclassified` must stay at zero on the
 * 2,348-question corpus; the `other` bucket of a previous prototype was ten same-label
 * relationship direction cases, which `relationship-role-same-label` names.
 *
 * What each rule is, in one line:
 *
 * - literal-name-mismatch: the string literals differ (Neo4j property equality is exact, so
 *   `'Sangha River'` for `'Sangha'` or `'Educational Technology'` for `'educational technology'`
 *   misses the node). Subtypes: case/punctuation only, partial/expanded, different entity.
 * - entity-role-mismatch: the same literal sits on a node with a different label than in gold.
 * - union-omitted / union-aggregate-flattened / union-rows-flattened: gold joins branches with
 *   UNION inside `CALL { ... }` and the prediction either drops the union, moves it above an
 *   aggregate (per-branch counts unioned into several rows instead of one count over the union),
 *   or flattens it to a top-level UNION of projected DISTINCT rows.
 * - optional-omitted / case-omitted / unwind-omitted: a clause the gold query relies on is absent.
 * - varlen-diff: one query uses a variable-length path and the other does not.
 * - relationship-type-mismatch: the set of relationship types differs.
 * - relationship-endpoint-mismatch / relationship-undirected / relationship-reversed: after
 *   orienting edges to endpoint labels, a shared relationship is attached to a different label,
 *   loses its direction, or runs the other way.
 * - extra-where-filter / extra-order-limit: the prediction adds a filter or a row selector gold
 *   does not have (often `WHERE a <> anchor`, which removes the anchor row gold keeps).
 * - return-shape-mismatch: the top-level RETURN item count differs.
 * - distinct-omitted: gold has DISTINCT and the prediction has none.
 * - count-distinct-shape: COUNT(DISTINCT ...) presence differs (outside union flattening).
 * - identity-collapse: gold dedups/groups by a whole node variable while the prediction does it
 *   on a projected scalar property, merging homonyms or double-counting multiplicities.
 * - property-mismatch / label-mismatch: the set of `.property` names or node labels differs.
 * - relationship-role-same-label: both endpoints carry the same label, so the direction delta is
 *   only visible through which role (source/target) the projected variable takes.
 *
 * Features add two cross-cutting tallies that are never primary buckets:
 * `preagg-distinct-missing` (gold dedups a node before an aggregate, the prediction aggregates
 * without that step) and `count-distinct-shape`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CYPHERBENCH_GRAPHS, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCorpus } from './cypherbench.js';
import { runIfEntry } from './entry.js';

export const KIND = 'cypher-wrong-buckets';
export const SCHEMA_VERSION = 1;
export const DEFAULT_OUT = 'eval/out/wrong-buckets.json';

export const WRONG_BUCKETS = [
  'literal-name-mismatch',
  'entity-role-mismatch',
  'union-omitted',
  'union-aggregate-flattened',
  'union-rows-flattened',
  'optional-omitted',
  'case-omitted',
  'unwind-omitted',
  'varlen-diff',
  'relationship-type-mismatch',
  'relationship-endpoint-mismatch',
  'relationship-undirected',
  'relationship-reversed',
  'extra-where-filter',
  'extra-order-limit',
  'return-shape-mismatch',
  'distinct-omitted',
  'count-distinct-shape',
  'identity-collapse',
  'property-mismatch',
  'label-mismatch',
  'relationship-role-same-label',
  'unclassified',
] as const;
export type WrongBucket = (typeof WRONG_BUCKETS)[number];

export const WRONG_FEATURES = [
  'literal-name-mismatch',
  'entity-role-mismatch',
  'union-omitted',
  'union-aggregate-flattened',
  'union-rows-flattened',
  'optional-omitted',
  'case-omitted',
  'unwind-omitted',
  'varlen-diff',
  'relationship-type-mismatch',
  'relationship-endpoint-mismatch',
  'relationship-undirected',
  'relationship-reversed',
  'extra-where-filter',
  'extra-order-limit',
  'return-shape-mismatch',
  'distinct-omitted',
  'count-distinct-shape',
  'preagg-distinct-missing',
  'identity-collapse',
  'property-mismatch',
  'label-mismatch',
  'relationship-role-same-label',
] as const;
export type WrongFeature = (typeof WRONG_FEATURES)[number];

export type LiteralSubtype = 'case-or-punctuation-only' | 'partial-or-expanded' | 'different-entity';
export const LITERAL_SUBTYPES = [
  'case-or-punctuation-only',
  'partial-or-expanded',
  'different-entity',
] as const;

const LITERAL_SOURCE = String.raw`'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"`;
const NODE_SOURCE = String.raw`\(\s*(?:([A-Za-z_]\w*)\s*)?(?::\s*([A-Za-z_]\w*(?:\s*\|\s*[A-Za-z_]\w*)*))?\s*(\{[^{}]*\})?\s*\)`;
const REL_SOURCE = String.raw`(<-)?\s*\[([^\]]*)\]\s*(->|-)?`;
const AGGREGATE_SOURCE = String.raw`\b(?:COUNT|SUM|AVG|MIN|MAX|COLLECT)\s*\(`;
const CLAUSE_SOURCE = String.raw`(OPTIONAL\s+MATCH|MATCH|WHERE|WITH|UNWIND|RETURN|ORDER\s+BY|LIMIT|SKIP|UNION\s+ALL|UNION|CALL)\b`;

function newLiteralRegex(): RegExp {
  return new RegExp(LITERAL_SOURCE, 'gu');
}

/** Replace every quoted string literal with an empty pair, keeping clause punctuation. */
export function stripStrings(query: string): string {
  return query.replace(newLiteralRegex(), "''");
}

/** The unescaped-content-as-written of every quoted literal, in order. */
export function literalsOf(query: string): readonly string[] {
  const found: string[] = [];
  for (const match of query.matchAll(newLiteralRegex())) found.push(match[0].slice(1, -1));
  return found;
}

function sameStringSet(left: Iterable<string>, right: Iterable<string>): boolean {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function looseLiteral(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, '');
}

/** Which kind of literal delta a mismatching query has against gold. */
export function literalSubtype(query: string, gold: string): LiteralSubtype {
  const q = new Set(literalsOf(query).map(looseLiteral));
  const g = new Set(literalsOf(gold).map(looseLiteral));
  if (sameStringSet(q, g)) return 'case-or-punctuation-only';
  for (const a of q) {
    for (const b of g) {
      if (a !== '' && b !== '' && (a.includes(b) || b.includes(a))) return 'partial-or-expanded';
    }
  }
  return 'different-entity';
}

interface PatternNode {
  readonly kind: 'node';
  readonly at: number;
  readonly variable?: string;
  readonly labels: readonly string[];
  readonly hasProps: boolean;
}

interface PatternRel {
  readonly kind: 'rel';
  readonly at: number;
  readonly types: readonly string[];
  readonly arrow: 'fwd' | 'bwd' | 'undir' | 'both';
}

type PatternToken = PatternNode | PatternRel;

function splitLabels(group: string | undefined): readonly string[] {
  if (group === undefined) return [];
  return group.split('|').map((item) => item.trim());
}

function relTypesOf(body: string): readonly string[] {
  const match = /:\s*([A-Za-z_]\w*(?:\s*\|\s*[A-Za-z_]\w*)*)/u.exec(body);
  if (match === null) return [];
  return splitLabels(match[1]);
}

function arrowOf(pre: string | undefined, post: string | undefined): PatternRel['arrow'] {
  if (pre !== undefined && post === '->') return 'both';
  if (pre !== undefined) return 'bwd';
  if (post === '->') return 'fwd';
  return 'undir';
}

function patternTokens(query: string): readonly PatternToken[] {
  const s = stripStrings(query);
  const tokens: PatternToken[] = [];
  for (const match of s.matchAll(new RegExp(NODE_SOURCE, 'gu'))) {
    const variable = match[1];
    const labels = splitLabels(match[2]);
    const props = match[3];
    if (variable === undefined && labels.length === 0 && props === undefined) continue;
    tokens.push({
      kind: 'node',
      at: match.index,
      ...(variable === undefined ? {} : { variable }),
      labels,
      hasProps: props !== undefined,
    });
  }
  for (const match of s.matchAll(new RegExp(REL_SOURCE, 'gu'))) {
    const body = match[2] as string;
    tokens.push({
      kind: 'rel',
      at: match.index,
      types: relTypesOf(body),
      arrow: arrowOf(match[1], match[3]),
    });
  }
  return tokens.sort((left, right) => left.at - right.at);
}

interface PatternEdge {
  readonly rels: readonly string[];
  readonly direction: PatternRel['arrow'];
  readonly left: { readonly variable?: string; readonly label: string };
  readonly right: { readonly variable?: string; readonly label: string };
}

function variableLabels(tokens: readonly PatternToken[]): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const token of tokens) {
    if (token.kind !== 'node' || token.variable === undefined) continue;
    const first = token.labels[0];
    if (first !== undefined && !labels.has(token.variable)) labels.set(token.variable, first);
  }
  return labels;
}

function nodeLabel(token: PatternNode, labels: ReadonlyMap<string, string>): string {
  return token.labels[0] ?? (token.variable === undefined ? undefined : labels.get(token.variable)) ?? '?';
}

/** Directed relationship edges of a query, oriented to endpoint labels. */
export function patternEdges(query: string): readonly PatternEdge[] {
  const tokens = patternTokens(query);
  const labels = variableLabels(tokens);
  const edges: PatternEdge[] = [];
  let pending: PatternRel | undefined;
  let last: PatternNode | undefined;
  for (const token of tokens) {
    if (token.kind === 'rel') {
      pending = token;
      continue;
    }
    if (pending !== undefined && last !== undefined) {
      const left: { variable?: string; label: string } = { label: nodeLabel(last, labels) };
      if (last.variable !== undefined) left.variable = last.variable;
      const right: { variable?: string; label: string } = { label: nodeLabel(token, labels) };
      if (token.variable !== undefined) right.variable = token.variable;
      edges.push({ rels: pending.types, direction: pending.arrow, left, right });
    }
    last = token;
    pending = undefined;
  }
  return edges;
}

/** The set of relationship types named by the query. */
export function relationshipTypes(query: string): ReadonlySet<string> {
  const types = new Set<string>();
  for (const edge of patternEdges(query)) for (const rel of edge.rels) types.add(rel);
  return types;
}

/** The set of node labels named by the query, including variable-bound labels resolved later. */
export function nodeLabels(query: string): ReadonlySet<string> {
  const labels = new Set<string>();
  for (const token of patternTokens(query)) {
    if (token.kind === 'node') for (const label of token.labels) labels.add(label);
  }
  return labels;
}

/** The set of `.property` names read by the query. */
export function propertyNames(query: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const match of stripStrings(query).matchAll(/\.([A-Za-z_]\w*)/gu)) names.add(match[1] as string);
  return names;
}

function edgeKey(a: string, b: string): string {
  return `${a}\u0000${b}`;
}

/** Relationship endpoint/direction flags after normalising edges to endpoint labels. */
export function edgeFlags(query: string, gold: string): {
  readonly undirected: boolean;
  readonly reversed: boolean;
  readonly endpoint: boolean;
} {
  const qEdges = patternEdges(query);
  const gEdges = patternEdges(gold);
  const byRel = (edges: readonly PatternEdge[]): Map<string, { dir: Set<string>; undir: Set<string> }> => {
    const map = new Map<string, { dir: Set<string>; undir: Set<string> }>();
    for (const edge of edges) {
      for (const rel of edge.rels) {
        let entry = map.get(rel);
        if (entry === undefined) {
          entry = { dir: new Set<string>(), undir: new Set<string>() };
          map.set(rel, entry);
        }
        if (edge.direction === 'undir') {
          const [a, b] = edge.left.label <= edge.right.label
            ? [edge.left.label, edge.right.label]
            : [edge.right.label, edge.left.label];
          entry.undir.add(edgeKey(a as string, b as string));
          continue;
        }
        if (edge.direction === 'fwd' || edge.direction === 'both') {
          entry.dir.add(edgeKey(edge.left.label, edge.right.label));
        }
        if (edge.direction === 'bwd' || edge.direction === 'both') {
          entry.dir.add(edgeKey(edge.right.label, edge.left.label));
        }
      }
    }
    return map;
  };
  const qMap = byRel(qEdges);
  const gMap = byRel(gEdges);
  let undirected = false;
  let reversed = false;
  let endpoint = false;
  for (const [rel, qEntry] of qMap) {
    const gEntry = gMap.get(rel);
    if (gEntry === undefined) continue;
    if (qEntry.undir.size > 0 && gEntry.undir.size === 0) undirected = true;
    if (qEntry.dir.size === 0 || gEntry.dir.size === 0) continue;
    if (sameStringSet(qEntry.dir, gEntry.dir)) continue;
    const reverseGold = new Set<string>();
    for (const key of gEntry.dir) {
      const [a, b] = key.split('\u0000') as [string, string];
      reverseGold.add(edgeKey(b, a));
    }
    if (sameStringSet(qEntry.dir, reverseGold)) reversed = true;
    else endpoint = true;
  }
  return { undirected, reversed, endpoint };
}

function normalizeRoleLiteral(value: string): string {
  return value.toLowerCase().replace(/[.\s]+/gu, ' ').trim();
}

function sameLabelSet(left: ReadonlySet<string | null>, right: ReadonlySet<string | null>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) if (!right.has(item)) return false;
  return true;
}

/** Same literal, different node label than in gold. */
export function entityRoleMismatch(query: string, gold: string): boolean {
  const rolesOf = (text: string): Map<string, Set<string | null>> => {
    const roles = new Map<string, Set<string | null>>();
    for (const match of text.matchAll(new RegExp(NODE_SOURCE, 'gu'))) {
      const labels = splitLabels(match[2]);
      const role = labels[0] ?? null;
      for (const literal of literalsOf(match[0])) {
        const key = normalizeRoleLiteral(literal);
        if (key === '') continue;
        let entry = roles.get(key);
        if (entry === undefined) {
          entry = new Set<string | null>();
          roles.set(key, entry);
        }
        entry.add(role);
      }
    }
    return roles;
  };
  const qRoles = rolesOf(query);
  const gRoles = rolesOf(gold);
  for (const [key, qSet] of qRoles) {
    const gSet = gRoles.get(key);
    if (gSet !== undefined && !sameLabelSet(qSet, gSet)) return true;
  }
  return false;
}

interface Clause {
  readonly keyword: string;
  readonly body: string;
}

/** Split a query on top-level clause keywords, ignoring keywords inside brackets and strings. */
export function splitClauses(query: string): readonly Clause[] {
  const s = stripStrings(query);
  const hits: { start: number; end: number; keyword: string }[] = [];
  const sticky = new RegExp(CLAUSE_SOURCE, 'iyu');
  let depth = 0;
  for (let index = 0; index < s.length; index += 1) {
    const ch = s[index] as string;
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (index > 0 && /[A-Za-z0-9_.]/u.test(s[index - 1] as string)) continue;
    sticky.lastIndex = index;
    const match = sticky.exec(s);
    if (match === null) continue;
    hits.push({
      start: index,
      end: index + match[0].length,
      keyword: match[0].replace(/\s+/gu, ' ').toUpperCase(),
    });
    index = index + match[0].length - 1;
  }
  return hits.map((hit, index) => ({
    keyword: hit.keyword,
    body: s.slice(hit.end, index + 1 < hits.length ? (hits[index + 1] as { start: number }).start : s.length).trim(),
  }));
}

function topLevelItems(text: string): readonly string[] {
  const items: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  items.push(current.trim());
  return items.filter((item) => item !== '');
}

/** Number of top-level items of the last RETURN, ignoring a leading DISTINCT. */
export function returnItemCount(query: string): number {
  const returns = splitClauses(query).filter((clause) => clause.keyword.startsWith('RETURN'));
  const last = returns[returns.length - 1];
  if (last === undefined) return 0;
  const body = last.body.replace(/^DISTINCT\s+/iu, '');
  return topLevelItems(body).length;
}

/** Grouping/dedup keys of the first WITH, or of the final RETURN when the query has no WITH. */
export function groupKeys(query: string): readonly string[] {
  const clauses = splitClauses(query);
  const withClause = clauses.find((clause) => clause.keyword === 'WITH');
  const returns = clauses.filter((clause) => clause.keyword.startsWith('RETURN'));
  const clause = withClause ?? returns[returns.length - 1];
  if (clause === undefined) return [];
  const body = clause.body.replace(/^DISTINCT\s+/iu, '');
  const keys: string[] = [];
  for (const item of topLevelItems(body)) {
    if (new RegExp(AGGREGATE_SOURCE, 'iu').test(item)) continue;
    keys.push(item.replace(/\s+AS\s+[A-Za-z_]\w*$/iu, '').trim());
  }
  return keys;
}

/** Gold dedups/groups by a whole node while the prediction does it on a projected property. */
export function identityCollapse(query: string, gold: string): boolean {
  const gKeys = groupKeys(gold);
  const qKeys = groupKeys(query);
  const gNode = gKeys.some((key) => /^[A-Za-z_]\w*$/u.test(key));
  const qProp = qKeys.some((key) => /\.[A-Za-z_]\w*/u.test(key));
  return gNode && qProp;
}

/** Variables of same-label edges mapped to the roles they take on those edges. */
export function sameLabelRoles(query: string): ReadonlyMap<string, ReadonlySet<string>> {
  const roles = new Map<string, Set<string>>();
  const add = (variable: string | undefined, rel: string, role: 'src' | 'dst'): void => {
    if (variable === undefined) return;
    let entry = roles.get(variable);
    if (entry === undefined) {
      entry = new Set<string>();
      roles.set(variable, entry);
    }
    entry.add(`${rel}:${role}`);
  };
  for (const edge of patternEdges(query)) {
    if (edge.direction === 'undir') continue;
    if (edge.left.label === '?' || edge.left.label !== edge.right.label) continue;
    for (const rel of edge.rels) {
      if (edge.direction === 'fwd' || edge.direction === 'both') {
        add(edge.left.variable, rel, 'src');
        add(edge.right.variable, rel, 'dst');
      }
      if (edge.direction === 'bwd' || edge.direction === 'both') {
        add(edge.left.variable, rel, 'dst');
        add(edge.right.variable, rel, 'src');
      }
    }
  }
  return roles;
}

function identifiersOf(text: string): readonly string[] {
  return [...text.matchAll(/\b([A-Za-z_]\w*)\b/gu)].map((match) => match[1] as string);
}

function profileOf(roles: ReadonlyMap<string, ReadonlySet<string>>, variables: readonly string[]): readonly string[] {
  const profiles: string[] = [];
  for (const variable of new Set(variables)) {
    const role = roles.get(variable);
    if (role === undefined) continue;
    profiles.push([...role].sort().join(','));
  }
  return profiles.sort();
}

/** Role profiles of the variables that reach the final RETURN, tracing simple `expr AS alias`. */
export function projectedRoleProfiles(query: string, roleVariables: ReadonlySet<string>): readonly string[] {
  const clauses = splitClauses(query);
  const returns = clauses
    .map((clause, index) => ({ clause, index }))
    .filter((entry) => entry.clause.keyword.startsWith('RETURN'));
  const last = returns[returns.length - 1];
  if (last === undefined) return [];
  const names = identifiersOf(last.clause.body);
  const roles = sameLabelRoles(query);
  const direct = names.filter((name) => roleVariables.has(name));
  if (direct.length > 0) return profileOf(roles, direct);
  const traced: string[] = [];
  for (const name of names) {
    const pattern = new RegExp(String.raw`(.+?)\bAS\s+${name}\b`, 'isu');
    for (const clause of clauses.slice(0, last.index)) {
      const match = pattern.exec(clause.body);
      if (match === null) continue;
      for (const id of identifiersOf(match[1] as string)) if (roleVariables.has(id)) traced.push(id);
    }
  }
  return profileOf(roles, traced);
}

/** Both endpoints share a label; the projected variable's role profile differs from gold. */
export function sameLabelRoleMismatch(query: string, gold: string): boolean {
  const qRoles = sameLabelRoles(query);
  const gRoles = sameLabelRoles(gold);
  if (qRoles.size === 0 || gRoles.size === 0) return false;
  const qProfiles = projectedRoleProfiles(query, new Set(qRoles.keys()));
  const gProfiles = projectedRoleProfiles(gold, new Set(gRoles.keys()));
  if (qProfiles.length === 0 || gProfiles.length === 0) return false;
  return qProfiles.join('||') !== gProfiles.join('||');
}

type FeatureFlags = Record<WrongFeature, boolean>;

function has(query: string, pattern: RegExp): boolean {
  return pattern.test(query);
}

function computeFeatures(query: string, gold: string): FeatureFlags {
  const q = stripStrings(query);
  const g = stripStrings(gold);
  const flags = edgeFlags(query, gold);
  const aggregate = new RegExp(AGGREGATE_SOURCE, 'iu');
  const unionFlattened = has(g, /\bCALL\b/iu)
    && has(g, /\bUNION\b/iu)
    && !has(q, /\bCALL\b/iu)
    && has(q, /\bUNION\b/iu);
  const finalReturn = (text: string): string => {
    const returns = splitClauses(text).filter((clause) => clause.keyword.startsWith('RETURN'));
    return returns[returns.length - 1]?.body ?? '';
  };
  const aggregateFinal = aggregate.test(finalReturn(g)) && aggregate.test(finalReturn(query));
  const varlen = (text: string): boolean => /\[\s*\w*\s*:\s*[\w|]*\s*\*/u.test(text);
  const countDistinct = (text: string): boolean => /\bCOUNT\s*\(\s*DISTINCT/iu.test(text);
  return {
    'literal-name-mismatch': !sameStringSet(literalsOf(query), literalsOf(gold)),
    'entity-role-mismatch': entityRoleMismatch(query, gold),
    'union-omitted': has(g, /\bUNION\b/iu) && !has(q, /\bUNION\b/iu),
    'union-aggregate-flattened': unionFlattened && aggregateFinal,
    'union-rows-flattened': unionFlattened && !aggregateFinal,
    'optional-omitted': has(g, /\bOPTIONAL\s+MATCH\b/iu) && !has(q, /\bOPTIONAL\s+MATCH\b/iu),
    'case-omitted': has(g, /\bCASE\b/iu) && !has(q, /\bCASE\b/iu),
    'unwind-omitted': has(g, /\bUNWIND\b/iu) && !has(q, /\bUNWIND\b/iu),
    'varlen-diff': varlen(q) !== varlen(g),
    'relationship-type-mismatch': !sameStringSet(relationshipTypes(query), relationshipTypes(gold)),
    'relationship-endpoint-mismatch': flags.endpoint,
    'relationship-undirected': flags.undirected,
    'relationship-reversed': flags.reversed,
    'extra-where-filter': has(q, /\bWHERE\b/iu) && !has(g, /\bWHERE\b/iu),
    'extra-order-limit': (has(q, /\bORDER\s+BY\b/iu) && !has(g, /\bORDER\s+BY\b/iu))
      || (has(q, /\bLIMIT\b/iu) && !has(g, /\bLIMIT\b/iu)),
    'return-shape-mismatch': returnItemCount(query) !== returnItemCount(gold),
    'distinct-omitted': has(g, /\bDISTINCT\b/iu) && !has(q, /\bDISTINCT\b/iu),
    'count-distinct-shape': countDistinct(q) !== countDistinct(g),
    'preagg-distinct-missing': has(g, /\bWITH\s+DISTINCT\s+\w+\b/iu)
      && aggregate.test(g)
      && !has(q, /\bWITH\s+DISTINCT\b/iu),
    'identity-collapse': identityCollapse(query, gold),
    'property-mismatch': !sameStringSet(propertyNames(query), propertyNames(gold)),
    'label-mismatch': !sameStringSet(nodeLabels(query), nodeLabels(gold)),
    'relationship-role-same-label': sameLabelRoleMismatch(query, gold),
  };
}

function primaryOf(flags: FeatureFlags): WrongBucket {
  for (const bucket of WRONG_BUCKETS) {
    if (bucket === 'unclassified') continue;
    if (flags[bucket]) return bucket;
  }
  return 'unclassified';
}

export interface WrongClassification {
  readonly bucket: WrongBucket;
  readonly features: readonly WrongFeature[];
  readonly literalSubtype?: LiteralSubtype;
}

/** Classify one wrong prediction against the gold query. */
export function classifyWrong(query: string, gold: string): WrongClassification {
  const flags = computeFeatures(query, gold);
  const features = WRONG_FEATURES.filter((name) => flags[name]);
  const bucket = primaryOf(flags);
  if (flags['literal-name-mismatch']) {
    return { bucket, features, literalSubtype: literalSubtype(query, gold) };
  }
  return { bucket, features };
}

export interface WrongFailure {
  readonly qid: string;
  readonly outcome: string;
  readonly query?: string;
}

export interface WrongMerged {
  readonly failures: readonly WrongFailure[];
}

export interface Tally {
  readonly count: number;
  readonly sharePercent: number;
}

export interface WrongBucketExample {
  readonly qid: string;
  readonly graph: string;
  readonly question: string;
  readonly gold: string;
  readonly query: string;
}

export interface WrongBucketCase {
  readonly qid: string;
  readonly graph: string;
  readonly bucket: WrongBucket;
  readonly features: readonly WrongFeature[];
  readonly literalSubtype?: LiteralSubtype;
}

export interface WrongBucketReport {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly wrongTotal: number;
  readonly primary: Readonly<Record<WrongBucket, Tally>>;
  readonly features: Readonly<Record<WrongFeature, number>>;
  readonly literalSubtypes: Readonly<Record<LiteralSubtype, number>>;
  readonly perGraph: Readonly<Record<string, { readonly wrongTotal: number; readonly primary: Readonly<Record<WrongBucket, number>> }>>;
  readonly examples: Readonly<Record<WrongBucket, readonly WrongBucketExample[]>>;
  readonly cases: readonly WrongBucketCase[];
}

function emptyBucketCounts(): Record<WrongBucket, number> {
  const counts = {} as Record<WrongBucket, number>;
  for (const bucket of WRONG_BUCKETS) counts[bucket] = 0;
  return counts;
}

function emptyFeatureCounts(): Record<WrongFeature, number> {
  const counts = {} as Record<WrongFeature, number>;
  for (const feature of WRONG_FEATURES) counts[feature] = 0;
  return counts;
}

/** The zero-model classification report for every `wrong` failure of a merged reading. */
export function buildWrongBucketReport(merged: WrongMerged, corpus: CypherBenchCorpus): WrongBucketReport {
  if (!Array.isArray(merged.failures)) throw new Error('merged report has no failures array');
  const goldByQid = new Map(corpus.cases.map((item) => [item.qid, item]));
  const wrong = merged.failures.filter((failure) => failure.outcome === 'wrong');
  const counts = emptyBucketCounts();
  const featureCounts = emptyFeatureCounts();
  const subtypeCounts: Record<LiteralSubtype, number> = {
    'case-or-punctuation-only': 0,
    'partial-or-expanded': 0,
    'different-entity': 0,
  };
  const graphCounts = new Map<string, Record<WrongBucket, number>>();
  for (const graph of CYPHERBENCH_GRAPHS) graphCounts.set(graph, emptyBucketCounts());
  const examples = {} as Record<WrongBucket, WrongBucketExample[]>;
  for (const bucket of WRONG_BUCKETS) examples[bucket] = [];
  const cases: WrongBucketCase[] = [];
  for (const failure of wrong) {
    const item = goldByQid.get(failure.qid);
    if (item === undefined) throw new Error(`wrong case ${failure.qid} is not in the corpus`);
    if (typeof failure.query !== 'string') throw new Error(`wrong case ${failure.qid} has no query`);
    const verdict = classifyWrong(failure.query, item.gold);
    counts[verdict.bucket] += 1;
    const graphCounter = graphCounts.get(item.graph);
    if (graphCounter === undefined) throw new Error(`wrong case ${failure.qid} has an unknown graph: ${item.graph}`);
    graphCounter[verdict.bucket] += 1;
    for (const feature of verdict.features) featureCounts[feature] += 1;
    if (verdict.literalSubtype !== undefined) subtypeCounts[verdict.literalSubtype] += 1;
    cases.push({
      qid: failure.qid,
      graph: item.graph,
      bucket: verdict.bucket,
      features: verdict.features,
      ...(verdict.literalSubtype === undefined ? {} : { literalSubtype: verdict.literalSubtype }),
    });
    if (examples[verdict.bucket].length < 3) {
      examples[verdict.bucket].push({
        qid: failure.qid,
        graph: item.graph,
        question: item.question,
        gold: item.gold,
        query: failure.query,
      });
    }
  }
  const total = cases.length;
  const primary = {} as Record<WrongBucket, Tally>;
  for (const bucket of WRONG_BUCKETS) {
    const count = counts[bucket];
    primary[bucket] = {
      count,
      sharePercent: total === 0 ? 0 : Math.round((count / total) * 10000) / 100,
    };
  }
  const perGraph: Record<string, { wrongTotal: number; primary: Record<WrongBucket, number> }> = {};
  for (const graph of CYPHERBENCH_GRAPHS) {
    const counter = graphCounts.get(graph) as Record<WrongBucket, number>;
    const graphTotal = Object.values(counter).reduce((sum, value) => sum + value, 0);
    perGraph[graph] = { wrongTotal: graphTotal, primary: { ...counter } };
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    wrongTotal: total,
    primary,
    features: featureCounts,
    literalSubtypes: subtypeCounts,
    perGraph,
    examples,
    cases,
  };
}

export type WrongBucketArgs = {
  readonly merged: string;
  readonly corpus: string;
  readonly out: string;
};

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): WrongBucketArgs {
  let merged: string | undefined;
  let corpus: string | undefined;
  let out = DEFAULT_OUT;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (flag === '--merged') {
      merged = nextValue(argv, index, flag);
      index += 1;
    } else if (flag === '--corpus') {
      corpus = nextValue(argv, index, flag);
      index += 1;
    } else if (flag === '--out') {
      out = nextValue(argv, index, flag);
      index += 1;
    } else {
      throw new Error(`unrecognized argument: ${flag}`);
    }
  }
  if (merged === undefined || corpus === undefined) throw new Error('--merged and --corpus are required');
  return { merged, corpus, out };
}

export function writeReport(path: string, report: WrongBucketReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

export function runCli(argv: readonly string[], log: (line: string) => void = (line) => console.log(line)): number {
  const args = parseArgs(argv);
  const merged = JSON.parse(readFileSync(args.merged, 'utf8')) as WrongMerged;
  const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
  const report = buildWrongBucketReport(merged, corpus);
  writeReport(args.out, report);
  let topBucket: WrongBucket = WRONG_BUCKETS[0];
  for (const bucket of WRONG_BUCKETS) {
    if (report.primary[bucket].count > report.primary[topBucket].count) topBucket = bucket;
  }
  log(`wrong buckets: ${report.wrongTotal} wrong; top ${topBucket} ${report.primary[topBucket].count}; unclassified ${report.primary.unclassified.count}`);
  return 0;
}

export function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return Promise.resolve(runCli(argv));
}

runIfEntry(process.argv[1], import.meta.url, () => main());
