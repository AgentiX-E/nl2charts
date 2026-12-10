/**
 * A list column is a list, and neither the prompt nor the model knew it.
 *
 * `nba`'s `owners`, `nicknames`, `schools_attended` and `country_of_citizenship` hold lists. The
 * release's own human queries read them as lists — `UNWIND n.owners AS prop`, `'Joe Lacob' IN
 * n.owners` — and the store's table has them as `STRING[]`. Two things in this pipeline said
 * otherwise, and both are wrong about the data rather than about the question:
 *
 * - the prompt's DDL wrote `owners STRING`, because `schemaDdl` knew two types and a list is
 *   neither (see `listTypes` in `graph-llm.ts`; the fix is an arm, not a silent edit, because a
 *   prompt that changes is a measurement that has to be re-taken);
 * - a model reading `STRING` then writes string operators: `t.owners CONTAINS 'Joe Lacob'` for a
 *   membership test and `RETURN DISTINCT t.owners` for a projection. `CONTAINS` on a list is not a
 *   syntax error in Kuzu — it is false — so the statement runs and returns nothing, which is the
 *   quietest possible wrong answer.
 *
 * This module is the second half: two rewrites, each stated as a fact about the rows.
 *
 * ## Membership
 *
 * `x.p CONTAINS 'k'` becomes `'k' IN x.p`. It is the same predicate with the roles the language
 * gives them: `CONTAINS` asks whether a *string* holds a substring, `IN` asks whether a *list*
 * holds an element. The rewrite fires only when the schema declares `p` a list, so a `name CONTAINS
 * 'Heat'` — which is correct and common — is left exactly as written.
 *
 * ## Projection
 *
 * `RETURN DISTINCT x.p` becomes `WITH DISTINCT x UNWIND x.p AS _u RETURN DISTINCT _u`. The rows are
 * the same set with the list-ness removed: one row per element instead of one row per node holding a
 * list.
 *
 * **`DISTINCT` is required, and that was measured rather than reasoned.** The first version mirrored
 * it — flattened with or without — and the `llm-list` dispatch found the counter-example on its first
 * run, `35d4cf0b`:
 *
 *     question  What is Scott Padgett's country of citizenship?
 *     gold      MATCH (n:Player {name: 'Scott Padgett'}) WITH DISTINCT n RETURN n.country_of_citizenship
 *     answer    [[['United States of America']]]        -- one row, one cell, the list itself
 *     model     MATCH (p:Player) WHERE p.name = 'Scott Padgett' RETURN p.country_of_citizenship
 *     rewritten ... WITH p UNWIND p.country_of_citizenship AS _u RETURN _u   -- two rows, and wrong
 *
 * The release writes both conventions and they are not interchangeable: a *set* question
 * (`54f574bd`, "which owners do these teams have") is the human query's `UNWIND … RETURN DISTINCT
 * prop`, and a *value* question (`35d4cf0b`, "what is his country") is `RETURN n.country_of_citizenship`
 * with the list intact. The `DISTINCT` in the projection is the marker that separates them, and it is
 * the only one the statement carries: the six questions this rule earns all write it, and the one it
 * lost did not. Requiring it costs nothing on the six and removes the loss.
 *
 * The rule declines everything else, and each refusal is a different reason:
 *
 * - a projection that is not `DISTINCT`, since the answer key may want the list as one cell;
 * - a projection of more than one item, because `UNWIND` multiplies the *other* columns by the
 *   list's length and a pairing is a different table;
 * - an item that is not a bare `var.prop` (an aggregate, a function call, a literal, `*`);
 * - a statement that orders, skips or limits its rows, because `ORDER BY owners` ordered lists and
 *   there is no such value after flattening;
 * - a `UNION`, whose other branch this rule cannot see;
 * - a variable the statement never binds in a node pattern, since the property is a fact about a
 *   node and nothing else has been checked.
 *
 * Both rewrites are text edits, so they cost no tokens and add no turn. They are the reason the
 * `llm-list` arm is cheap to price: the prompt and the call are byte-identical to `llm-node`.
 */
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { items, listEnd, masked, topLevelReturn } from './cypher-scan.js';

/** An identifier, backticked or bare. */
const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/** A projected item that names one column, with an optional alias. */
const ITEM = new RegExp(`^(${IDENT})\\s*\\.\\s*(${IDENT})(?:\\s+[Aa][Ss]\\s+(${IDENT}))?$`);

/** A variable bound by a node pattern: `(x)`, `(x:Label)`, `(x:Label {…})`, backticked or bare. */
const NODE_BINDING = new RegExp(`(?<![A-Za-z0-9_\`])\\(\\s*(${IDENT})`, 'g');

/** `var.prop CONTAINS`, with the whitespace before the keyword kept so the literal's offset is exact. */
const MEMBERSHIP = new RegExp(
  `(?<![A-Za-z0-9_\`])(${IDENT})\\s*\\.\\s*(${IDENT})(\\s+)[Cc][Oo][Nn][Tt][Aa][Ii][Nn][Ss]`,
  'g',
);

/** Every bookkeeping name the statement already spells, so a generated one never shadows it. */
const BOOKKEEPING = /\b_u\d*\b/g;

export interface ListMembership {
  /** The statement with every list test on a declared list column spelled `IN`. */
  readonly query: string;
  /** The `var.prop` operands that were rewritten, as the statement spelled them. */
  readonly members: readonly string[];
}

export interface ListProjection {
  /** The statement with its single list projection flattened through `UNWIND`. */
  readonly query: string;
  /** The `var.prop` that was flattened, as the statement spelled it. */
  readonly column: string;
}

/** The property names the schema declares as lists. A hand-written schema declares none. */
export function listColumnsOf(schema: GraphSchema): ReadonlySet<string> {
  return new Set(schema.properties.filter((property) => property.list !== undefined).map((property) => property.name));
}

function bare(text: string): string {
  return text.trim().replace(/^`|`$/g, '');
}

/** The variables the statement binds in a node pattern, backticks stripped. */
function nodeVariablesOf(text: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(NODE_BINDING)) found.add(bare(match[1] as string));
  return found;
}

/** The end of the string literal that starts at `start`, exclusive, or `undefined` if none does. */
function literalEnd(text: string, start: number): number | undefined {
  const quote = text[start];
  if (quote !== "'" && quote !== '"') return undefined;
  let index = start + 1;
  while (index < text.length) {
    const char = text[index] as string;
    // A backslash escapes exactly one character in a Cypher literal — including the quote, which is
    // why the scan cannot stop at the first quote it sees.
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
 * `x.p CONTAINS 'k'` → `'k' IN x.p` for every `p` the schema declares a list.
 *
 * `undefined` rather than the unchanged string when nothing fired: an arm that reported a rewrite
 * on every query could not measure its own effect.
 */
export function rewriteListMembership(query: string, columns: ReadonlySet<string>): ListMembership | undefined {
  if (columns.size === 0) return undefined;
  const text = masked(query);
  const bound = nodeVariablesOf(text);
  const members: string[] = [];
  const edits: { from: number; to: number; text: string }[] = [];
  for (const match of text.matchAll(MEMBERSHIP)) {
    const variable = match[1] as string;
    const property = match[2] as string;
    if (!columns.has(bare(property))) continue;
    // A property read on something the statement never bound in a node pattern is a column of some
    // other kind; the schema says the *name* is a list, not that this occurrence is one.
    if (!bound.has(bare(variable))) continue;
    const from = match.index;
    // The literal is blanked in the masked copy, so its start is found in the original by walking
    // off the keyword — a `\\s+` in the pattern would have run through the blanked literal too and
    // landed on whatever the next clause spelled.
    let literalStart = from + match[0].length;
    while (/\s/.test(query[literalStart] ?? '')) literalStart += 1;
    const to = literalEnd(query, literalStart);
    // `x.p CONTAINS y.q` has no list spelling this rule knows: `y.q IN x.p` asks whether an object
    // is an element of a list, which is a different question from the one the model asked.
    if (to === undefined) continue;
    const operand = `${variable}.${property}`;
    edits.push({ from, to, text: `${query.slice(literalStart, to)} IN ${operand}` });
    members.push(operand);
  }
  if (edits.length === 0) return undefined;
  let out = query;
  // Applied back to front so each edit's offsets are still the ones the scan computed.
  for (const edit of [...edits].reverse()) out = `${out.slice(0, edit.from)}${edit.text}${out.slice(edit.to)}`;
  return { query: out, members };
}

/**
 * `RETURN DISTINCT x.p [AS a]` → `WITH DISTINCT x UNWIND x.p AS _u RETURN DISTINCT _u [AS a]`
 * when `p` is a list column and the projection is exactly that one item.
 */
export function unwrapListProjection(query: string, columns: ReadonlySet<string>): ListProjection | undefined {
  if (columns.size === 0) return undefined;
  const text = masked(query);
  const ret = topLevelReturn(text);
  if (ret === -1) return undefined;
  // Two `RETURN`s are two answers, and this rule rewrites one of them.
  if (/\bunion\b/i.test(text)) return undefined;
  let cursor = ret + 6;
  while (/\s/.test(text[cursor] ?? '')) cursor += 1;
  // `DISTINCT` is the marker between the release's two conventions, and its absence is the whole
  // reason this rule refuses: without it the answer may be the list itself, in one cell.
  if (!/^distinct\b/i.test(text.slice(cursor, cursor + 9))) return undefined;
  cursor += 8;
  while (/\s/.test(text[cursor] ?? '')) cursor += 1;
  const end = listEnd(text, cursor);
  // One item only: `UNWIND` multiplies the other columns by the list's length, so a projection of
  // two columns would return a table the original never returned.
  if (items(text, cursor, end).length !== 1) return undefined;
  const matched = ITEM.exec(query.slice(cursor, end).trim());
  if (matched === null) return undefined;
  const variable = matched[1] as string;
  const property = matched[2] as string;
  const alias = matched[3];
  if (!columns.has(bare(property))) return undefined;
  if (!nodeVariablesOf(text).has(bare(variable))) return undefined;
  // The rows were the author's: ordering a list is not ordering its elements, and this rule does
  // not claim to know which the answer key wanted.
  const tail = query.slice(end);
  if (!/^\s*;?\s*$/.test(tail)) return undefined;
  const taken = new Set<string>();
  for (const match of text.matchAll(BOOKKEEPING)) taken.add(match[0]);
  let name = '_u';
  let n = 1;
  while (taken.has(name)) {
    name = `_u${n}`;
    n += 1;
  }
  const projected = alias === undefined ? name : `${name} AS ${alias}`;
  return {
    query:
      `${query.slice(0, ret)}WITH DISTINCT ${variable} UNWIND ${variable}.${property} AS ${name} ` +
      `RETURN DISTINCT ${projected}${tail}`,
    column: `${variable}.${property}`,
  };
}
