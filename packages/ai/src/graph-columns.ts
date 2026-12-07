/**
 * Column trimming: an identifier is an address, not an answer.
 *
 * `hop-johansson-knows-tallinn-graduate` was the one Cypher question no arm could pass, in nine
 * samples out of nine across six arms. The queries were not wrong about the graph:
 *
 *     MATCH (p1:Person)-[:knows]->(p2:Person)-[:studyAt]->(o:Organisation)
 *           -[:organisationIsLocatedIn]->(pl:Place)
 *     WHERE p1.lastName = 'Johansson' AND o.type = 'university' AND pl.name = 'Tallinn'
 *     RETURN DISTINCT p1.pid, p1.firstName, p1.lastName
 *
 * Four hops, the same four as the gold query, and one row — the same row. The difference is the
 * `pid`: the question asks *which persons*, and the answer it wants is the two name columns.
 *
 * The prompt was tried first and failed, in a way that is worth recording: a sentence saying "a
 * column the question did not name is an extra column" made the model answer yes/no questions with
 * `RETURN p.pid LIMIT 1` instead of `COUNT(*) > 0`, which turns a false into an empty result and an
 * empty result into a refusal. A sentence cannot separate "an extra column on a row-shaped answer"
 * from "the row itself is the answer"; a rewrite of the projection can, because it can see the
 * columns.
 *
 * So the rule is structural, and narrow on purpose:
 *
 * - only a bare `var.property` projection is judged — an expression, an aggregate, or `*` is left
 *   alone, because there is no column to name;
 * - only a property the schema declares as an identifier is dropped, because that is the column the
 *   store uses to address a row rather than to describe it;
 * - only when the question does not ask for it: `Show me the IDs of all posts` names the
 *   identifier, and then the identifier *is* the answer. Four corpus questions are of that shape;
 * - never when it would leave the projection empty, because a query has to return something.
 *
 * What this does not claim: that returning a `pid` alongside two names is a bug in the abstract. It
 * is a bug against an answer shape — the same distinction round 293 drew when it refused to call a
 * correct entity "wrong" for being spelled as an IRI. Here the shape is wrong in a way the query
 * itself can fix without asking the model again, and the fix costs nothing.
 */
import type { GraphSchema } from '@agentix-e/nl2charts-spec';

/** An identifier, backticked or bare. */
const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/** A projection item that names exactly one column: `var.prop`, with an optional alias. */
const COLUMN = new RegExp(`^(${IDENT})\\s*\\.\\s*(${IDENT})(?:\\s+[Aa][Ss]\\s+${IDENT})?$`);

/** The keywords that end a projection list. `UNION` ends the whole statement's block. */
const TERMINATORS = /^(?:ORDER|SKIP|LIMIT|UNION)\b/i;

/** A question that asks for an identifier, in the words a question uses for one. */
const ASKS_FOR_IDENTIFIER = /\bids?\b|\bidentifiers?\b/i;

/** An identifier as written, without backticks. */
function bare(text: string): string {
  return text.trim().replace(/^`|`$/g, '');
}

/**
 * The characters inside string literals, blanked to spaces.
 *
 * Same length and the same positions as the input, so a `RETURN` found in this copy is a `RETURN`
 * at the same offset in the query. A literal that spells the word is data, and a projection list
 * that started at it would be a list read out of a value.
 */
function masked(statement: string): string {
  let out = '';
  let quote: string | undefined;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index] as string;
    if (quote !== undefined) {
      if (char === '\\') {
        out += '  ';
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      out += ' ';
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += ' ';
      continue;
    }
    out += char;
  }
  return out;
}

/** The offset of the last `RETURN` at bracket depth zero, or -1. */
function topLevelReturn(text: string): number {
  let depth = 0;
  let found = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (
      depth === 0 &&
      (char === 'R' || char === 'r') &&
      /^return\b/i.test(text.slice(index, index + 7)) &&
      !/[A-Za-z0-9_`]/.test(text[index - 1] ?? ' ')
    ) {
      found = index;
    }
  }
  return found;
}

/**
 * Where the projection list ends: the start of the first top-level `ORDER`/`SKIP`/`LIMIT`/`UNION`,
 * walked back over the whitespace that belongs to the list.
 */
function listEnd(text: string, from: number): number {
  let depth = 0;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (depth === 0 && TERMINATORS.test(text.slice(index, index + 6)) && !/[A-Za-z0-9_`]/.test(text[index - 1] as string)) {
      let end = index;
      while (end > from && /\s/.test(text[end - 1] as string)) end -= 1;
      return end;
    }
  }
  return text.length;
}

/** The projection items as `[start, end)` offsets, split on top-level commas only. */
function items(text: string, from: number, to: number): [number, number][] {
  const parts: [number, number][] = [];
  let depth = 0;
  let start = from;
  for (let index = from; index < to; index += 1) {
    const char = text[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push([start, index]);
      start = index + 1;
    }
  }
  parts.push([start, to]);
  return parts;
}

/**
 * The query with identifier columns the question did not ask for removed, or `undefined` when there
 * was nothing to remove.
 *
 * `undefined` rather than the unchanged string, for the same reason `repairCypherArrows` returns it:
 * an arm that reported a rewrite on every query could not measure its own effect.
 */
export function trimUnaskedColumns(
  query: string,
  question: string,
  schema: GraphSchema,
): { query: string; dropped: readonly string[] } | undefined {
  const identifiers = schema.identifierProperties;
  if (identifiers === undefined || identifiers.length === 0) return undefined;
  if (ASKS_FOR_IDENTIFIER.test(question)) return undefined;
  const text = masked(query);
  const ret = topLevelReturn(text);
  if (ret === -1) return undefined;
  let cursor = ret + 6;
  while (/\s/.test(text[cursor] ?? '')) cursor += 1;
  // `DISTINCT` and `ALL` modify the projection rather than being one of its columns.
  const modifier = /^(?:distinct|all)\b/i.exec(text.slice(cursor, cursor + 9));
  if (modifier !== null) {
    cursor += modifier[0].length;
    while (/\s/.test(text[cursor] ?? '')) cursor += 1;
  }
  const end = listEnd(text, cursor);
  const parts = items(text, cursor, end);
  const keep: string[] = [];
  const dropped: string[] = [];
  for (const [start, stop] of parts) {
    const column = query.slice(start, stop).trim();
    if (column === '') return undefined;
    const parsed = COLUMN.exec(column);
    const property = parsed === null ? undefined : bare(parsed[2] as string);
    if (property !== undefined && identifiers.includes(property)) {
      dropped.push(property);
      continue;
    }
    keep.push(column);
  }
  // A projection with no columns is not a query, and the answers that legitimately return one
  // identifier — "does such a person exist" — are exactly the case this must not touch.
  if (dropped.length === 0 || keep.length === 0) return undefined;
  return { query: `${query.slice(0, cursor)}${keep.join(', ')}${query.slice(end)}`, dropped };
}
