/**
 * The deterministic clause normaliser: closed-form rewrites over a generated Cypher statement.
 *
 * Round 389 priced nine clause-level rewrites on the 250 `structure` failures of the shipped
 * CypherBench reading and pre-registered the combined pipeline (`cypher-clause-normaliser`) at a
 * zero-call ceiling of 29 against the 24-net-win bar. Round 390 replayed it twice over the frozen
 * 2,348-question reading: 44 questions won, 5 lost, net +39 (exact McNemar p = 7.60e-9), identical
 * on both replays. This module is that pipeline as a pure function from text to text: every
 * trigger reads only the predicted statement, the question and the schema — never the human query
 * — and no model call is made.
 *
 * ## The rules, and what each trigger can see
 *
 * - `schema-direction-flip` — an edge whose arrow contradicts the direction the schema declares is
 *   flipped. A pattern with a relationship variable (`-[r0:type]->`) is read the same way as the
 *   unbound spelling; the repair in `graph-repair.ts` reads both after round 390's fix.
 * - `date-year-extract` — the question asks for a year and an aggregate or projection reads a
 *   schema `date` column; the column is addressed at `.year`.
 * - `list-membership-in` — a schema `list[...]` column compared with `=`, `<>` or `CONTAINS` is
 *   spelled as membership (`IN`), the operator the language gives a list.
 * - `list-projection-unwind` — `RETURN DISTINCT x.p` where `p` is a schema list is flattened into
 *   one row per element, through the same rule the `llm-list` arm prices.
 * - `distinct-grain-lift` — `RETURN DISTINCT x.p` on a scalar column becomes
 *   `WITH DISTINCT x RETURN x.p`: the release's grouping convention is one row per node.
 * - `top-k-case-compare` — a two-literal `IN [...]` ordered by a property with `LIMIT 1` is
 *   rewritten to the ordered pair `CASE WHEN`, the shape the release uses for "which is larger".
 * - `optional-match-guard` — a `MATCH` that follows a `WITH` and feeds a `count` in a question
 *   that asks "how many" becomes `OPTIONAL MATCH`, so a node with no match counts zero instead of
 *   disappearing.
 *
 * The two count rewrites (`count-star-var` and `count-distinct-flag`) had a ceiling of zero in
 * round 389 and no direction derivable from the predicted statement alone (`count(*)` and
 * `count(x)` are both plausible intents); they are not implemented, which is why the registered
 * mechanism names the seven rewrites above.
 */
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { listEnd, masked, topLevelReturn } from './cypher-scan.js';
import { unwrapListProjection } from './graph-list.js';
import { repairCypherArrows } from './graph-repair.js';

/** The schema facts a rewrite trigger may consult. */
export interface ClauseVocabulary {
  readonly listProps: ReadonlySet<string>;
  readonly dateProps: ReadonlySet<string>;
  readonly relationEnds: ReadonlyMap<string, { readonly from: string; readonly to: string }>;
}

/** The rewrite a statement came out as, and the rules that fired in order. */
export interface ClauseRewrite {
  readonly query: string;
  readonly rules: readonly string[];
}

const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

function bare(text: string): string {
  return text.trim().replace(/^`|`$/g, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The node variables a statement binds in a node pattern. */
function nodeVariablesOf(text: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(new RegExp(`\\(\\s*(${IDENT})`, 'g'))) found.add(bare(match[1] as string));
  return found;
}

/** The end of a string literal that opens at `start`, exclusive, or `undefined` when none does. */
function literalEndAt(text: string, start: number): number | undefined {
  const quote = text[start];
  if (quote !== "'" && quote !== '"') return undefined;
  let index = start + 1;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) return index + 1;
    index += 1;
  }
  return undefined;
}

/**
 * The schema facts a product caller already holds.
 *
 * The vocabulary is the same three facts the ceiling priced: which columns are lists, which are
 * dates, and where each relationship type runs. A schema that says nothing about a fact leaves the
 * rule that reads it silent rather than guessing.
 */
export function clauseVocabularyOf(schema: GraphSchema): ClauseVocabulary {
  const listProps = new Set<string>();
  const dateProps = new Set<string>();
  for (const property of schema.properties) {
    if (property.list !== undefined) listProps.add(property.name);
    if (property.date === true) dateProps.add(property.name);
  }
  const relationEnds = new Map<string, { readonly from: string; readonly to: string }>();
  for (const end of schema.relationshipEnds ?? []) {
    relationEnds.set(end.type, { from: end.from, to: end.to });
  }
  return { listProps, dateProps, relationEnds };
}

/**
 * A graph schema carrying only what the rewrites read, built from the vocabulary.
 *
 * The arrow repair reads `relationshipEnds`; the list rewrites read the property names. A caller
 * that has a full `GraphSchema` uses `clauseVocabularyOf` instead and never builds this.
 */
function graphSchemaOfVocabulary(vocabulary: ClauseVocabulary): GraphSchema {
  return {
    name: 'clause-normaliser',
    labels: [...new Set([...vocabulary.relationEnds.values()].flatMap((end) => [end.from, end.to]))],
    relationshipTypes: [...vocabulary.relationEnds.keys()],
    properties: [...vocabulary.listProps].map((name) => ({ name, numeric: false, list: 'string' })),
    relationshipEnds: [...vocabulary.relationEnds.entries()].map(([type, end]) => ({
      type,
      from: end.from,
      to: end.to,
    })),
  } as GraphSchema;
}

/** Flip edges whose arrow contradicts the direction the schema declares. */
export function flipSchemaArrows(statement: string, vocabulary: ClauseVocabulary): string | undefined {
  if (vocabulary.relationEnds.size === 0) return undefined;
  return repairCypherArrows(statement, graphSchemaOfVocabulary(vocabulary))?.query;
}

/** Append `.year` to schema date columns when the question asks for a year. */
export function extractDateYear(
  statement: string,
  question: string,
  vocabulary: ClauseVocabulary,
): string | undefined {
  if (vocabulary.dateProps.size === 0 || !/\byear\b/i.test(question)) return undefined;
  const view = masked(statement);
  const ret = topLevelReturn(view);
  if (ret === -1) return undefined;
  const edits: { from: number; to: number; text: string }[] = [];
  // The clause is the projection: a date column compared with a literal in `WHERE` is a question
  // about a date boundary, not a request for the year of the column.
  const projection = view.slice(ret);
  for (const prop of vocabulary.dateProps) {
    const pattern = new RegExp(`\\.\\s*\`?(${escapeRegExp(prop)})\`?(?!\\.\\s*\`?year\\b)`, 'gi');
    for (const match of projection.matchAll(pattern)) {
      const at = ret + (match.index as number) + match[0].length;
      edits.push({ from: at, to: at, text: '.year' });
    }
  }
  if (edits.length === 0) return undefined;
  let out = statement;
  for (const edit of [...edits].sort((left, right) => right.from - left.from)) {
    out = `${out.slice(0, edit.from)}${edit.text}${out.slice(edit.to)}`;
  }
  return out;
}

/** Spell list-column comparisons as membership (`IN`), the operator the language gives a list. */
export function rewriteListComparisons(
  statement: string,
  vocabulary: ClauseVocabulary,
): string | undefined {
  if (vocabulary.listProps.size === 0) return undefined;
  const view = masked(statement);
  const bound = nodeVariablesOf(view);
  const edits: { from: number; to: number; text: string }[] = [];
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_.])(${IDENT})\\s*\\.\\s*(${IDENT})\\s*(=|<>|CONTAINS)`,
    'gi',
  );
  for (const match of view.matchAll(pattern)) {
    const variable = match[1] as string;
    const property = match[2] as string;
    const operator = (match[3] as string).toUpperCase();
    if (!vocabulary.listProps.has(bare(property))) continue;
    if (!bound.has(bare(variable))) continue;
    let literalStart = (match.index as number) + match[0].length;
    while (/\s/.test(statement[literalStart] ?? '')) literalStart += 1;
    const end = literalEndAt(statement, literalStart);
    if (end === undefined) continue;
    const literal = statement.slice(literalStart, end);
    const operand = `${variable}.${property}`;
    const replacement = operator === '<>' ? `NOT ${literal} IN ${operand}` : `${literal} IN ${operand}`;
    edits.push({ from: match.index as number, to: end, text: replacement });
  }
  if (edits.length === 0) return undefined;
  let out = statement;
  for (const edit of [...edits].sort((left, right) => right.from - left.from)) {
    out = `${out.slice(0, edit.from)}${edit.text}${out.slice(edit.to)}`;
  }
  return out;
}

/** Flatten a single `RETURN DISTINCT x.listProperty` into one row per element. */
export function unwindListProjection(
  statement: string,
  vocabulary: ClauseVocabulary,
): string | undefined {
  if (vocabulary.listProps.size === 0) return undefined;
  return unwrapListProjection(statement, vocabulary.listProps)?.query;
}

/** `RETURN DISTINCT x.p` (scalar `p`) to `WITH DISTINCT x RETURN x.p`: one row per node. */
export function liftDistinctGrain(
  statement: string,
  question: string,
  vocabulary: ClauseVocabulary,
): string | undefined {
  if (/\b(?:unique|distinct|different)\b/i.test(question)) return undefined;
  const view = masked(statement);
  if (/\bunion\b/i.test(view)) return undefined;
  const ret = topLevelReturn(view);
  if (ret === -1) return undefined;
  const head = /^RETURN\s+DISTINCT\b/i.exec(view.slice(ret));
  if (head === null) return undefined;
  const start = ret + head[0].length;
  const end = listEnd(view, start);
  const item = view.slice(start, end).trim();
  const matched = new RegExp(`^(${IDENT})\\s*\\.\\s*(${IDENT})(?:\\s+[Aa][Ss]\\s+${IDENT})?$`).exec(item);
  if (matched === null) return undefined;
  const variable = matched[1] as string;
  const property = matched[2] as string;
  if (vocabulary.listProps.has(bare(property))) return undefined;
  if (!nodeVariablesOf(view).has(bare(variable))) return undefined;
  return `${statement.slice(0, ret)}WITH DISTINCT ${variable} RETURN${statement.slice(start)}`;
}

/** Rewrite a two-literal `IN` list ordered `LIMIT 1` into the ordered pair `CASE WHEN`. */
export function rewriteTopKCompare(statement: string): string | undefined {
  const shape = new RegExp(
    `^\\s*MATCH\\s*\\(\\s*(${IDENT})\\s*:\\s*(${IDENT})\\s*\\)\\s*` +
      `WHERE\\s+\\1\\s*\\.\\s*(${IDENT})\\s+IN\\s*\\[([^\\]]*)\\]\\s+` +
      `RETURN\\s+([\\s\\S]*?)\\s+ORDER\\s+BY\\s+([\\s\\S]*?)\\s+(ASC|DESC)\\s+LIMIT\\s+1\\s*;?\\s*$`,
    'i',
  ).exec(statement);
  if (shape === null) return undefined;
  const [variable = '', label = '', whereProp = '', literals = '', projection = '', orderBy = '', direction = ''] = shape.slice(1);
  const pair = /^\s*('(?:[^'\\]|\\.)*')\s*,\s*('(?:[^'\\]|\\.)*')\s*$/.exec(literals);
  if (pair === null) return undefined;
  const side = `(${IDENT})\\s*\\.\\s*(${IDENT})(?:\\s+[Aa][Ss]\\s+${IDENT})?`;
  const projected = new RegExp(`^\\s*${side}\\s*,\\s*${side}\\s*$`).exec(projection);
  if (projected === null) return undefined;
  const [, firstVar = '', firstProp = '', secondVar = '', secondProp = ''] = projected;
  const ordered = new RegExp(`^\\s*(${IDENT})\\s*\\.\\s*(${IDENT})\\s*$`).exec(orderBy);
  if (ordered === null) return undefined;
  if (bare(firstVar) !== bare(variable) || bare(secondVar) !== bare(variable)) return undefined;
  if (bare(firstProp) !== bare(whereProp) || bare(secondProp) !== bare(ordered[2] as string)) return undefined;
  if (bare(ordered[1] as string) !== bare(variable)) return undefined;
  const operator = direction.toUpperCase() === 'DESC' ? '>' : '<';
  const first = pair[1] as string;
  const second = pair[2] as string;
  return (
    `MATCH (_k1:${label} {${whereProp}: ${first}}), (_k2:${label} {${whereProp}: ${second}}) ` +
    `RETURN CASE WHEN _k1.${secondProp} ${operator} _k2.${secondProp} THEN _k1.${firstProp} ELSE _k2.${firstProp} END AS answer`
  );
}

/** Turn a second `MATCH` after a `WITH` into `OPTIONAL MATCH` when it feeds a `count` question. */
export function guardOptionalMatch(statement: string, question: string): string | undefined {
  if (!/\b(?:how many|number of|count)\b/i.test(question)) return undefined;
  const view = masked(statement);
  const ret = topLevelReturn(view);
  if (ret === -1) return undefined;
  if (!/\bcount\s*\(/i.test(view.slice(ret))) return undefined;
  const match = new RegExp(`\\bWITH\\s+(?:DISTINCT\\s+)?(${IDENT})\\s+(MATCH)\\b`, 'i').exec(view);
  if (match === null) return undefined;
  const at = (match.index as number) + match[0].length - (match[2] as string).length;
  return `${statement.slice(0, at)}OPTIONAL MATCH${statement.slice(at + 'MATCH'.length)}`;
}

/** Apply every deterministic clause rewrite in the registered order. */
export function applyClauseRewrites(
  statement: string,
  question: string,
  vocabulary: ClauseVocabulary,
): ClauseRewrite {
  let current = statement;
  const rules: string[] = [];
  const step = (id: string, next: string | undefined): void => {
    if (next === undefined) return;
    current = next;
    rules.push(id);
  };
  step('schema-direction-flip', flipSchemaArrows(current, vocabulary));
  step('date-year-extract', extractDateYear(current, question, vocabulary));
  step('list-membership-in', rewriteListComparisons(current, vocabulary));
  step('list-projection-unwind', unwindListProjection(current, vocabulary));
  step('distinct-grain-lift', liftDistinctGrain(current, question, vocabulary));
  step('top-k-case-compare', rewriteTopKCompare(current));
  step('optional-match-guard', guardOptionalMatch(current, question));
  return { query: current, rules };
}
