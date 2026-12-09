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
import { items, listEnd, masked, topLevelReturn } from './cypher-scan.js';

/** An identifier, backticked or bare. */
const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/** A projection item that names exactly one column: `var.prop`, with an optional alias. */
const COLUMN = new RegExp(`^(${IDENT})\\s*\\.\\s*(${IDENT})(?:\\s+[Aa][Ss]\\s+${IDENT})?$`);

/** A question that asks for an identifier, in the words a question uses for one. */
const ASKS_FOR_IDENTIFIER = /\bids?\b|\bidentifiers?\b/i;

/** An identifier as written, without backticks. */
function bare(text: string): string {
  return text.trim().replace(/^`|`$/g, '');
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
