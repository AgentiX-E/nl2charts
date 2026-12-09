/**
 * Regrouping: the grouping key is the thing the question counts.
 *
 * Cypher has no `GROUP BY`. A projection groups by whatever it computes outside its aggregates, so
 * these two answers to the same question disagree about identity:
 *
 *     RETURN p.name, COUNT(DISTINCT t)                      -- one row per name
 *     WITH n, count(DISTINCT m0) AS num RETURN n.name, num   -- one row per player
 *
 * Same traversal, same two columns, same values for every player whose name is unique. They differ
 * only where two nodes share the property value: four players in 1,524 in `5d04cdc7`, four of them
 * being Roger Brown, Mike Brown, Charles Jones and Eddie Johnson — two of each.
 *
 * The release's human queries group by the node: `WITH n, count(...) AS num RETURN n.name, num` is
 * the shape of the ones that count anything. That is the whole argument for this rewrite, and the
 * argument is why it is an arm (`llm-node`) rather than a default: the shape is a fact about the
 * corpus's answers, not a theorem about questions.
 *
 * What it would reach, read off the round-316 artifact without buying anything: of the 69 `nba`
 * questions that did not pass, 22 have a projection this rule rewrites — 13 of the 35 filed under
 * `structure` and 9 of the 29 under `distinct`. Eight of those thirteen are the questions that walk
 * the human query's edges and return its number of columns, which is the subset the census called
 * "right traversal, wrong answer shape". On the two twenty-question boards the same count is 3 and
 * 0, which is why this arm is measured on the released corpus.
 *
 * The rule is structural and narrow:
 *
 * - the statement's own `RETURN` — the last one at bracket depth zero — not a subquery's;
 * - which has at least one aggregate and at least one non-aggregate item;
 * - where every non-aggregate item is a bare variable or a bare `var.prop` on a node variable the
 *   statement binds in a node pattern, so that carrying the variable into a `WITH` carries
 *   everything the item reads;
 * - and where the projection is not `DISTINCT`, is not a `UNION` branch, and is not `*`.
 *
 * The projection is then split into `WITH <keys>, <aggregates with names> RETURN <items>`: the keys
 * group by node, the items read their properties back, and the column order is the order the
 * statement wrote. `ORDER BY`, `SKIP` and `LIMIT` stay with the `RETURN`, because they order and
 * bound rows rather than decide which rows are distinct.
 */

import { items, listEnd, masked, topLevelReturn } from './cypher-scan.js';

/** An identifier, backticked or bare. */
const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/** A projected item that names one column: `var`, `var.prop`, either one with an alias. */
const PLAIN = new RegExp(`^(${IDENT})(?:\\s*\\.\\s*(${IDENT}))?(?:\\s+[Aa][Ss]\\s+${IDENT})?$`);

/** An item that computes an aggregate. Anywhere in the item, since `count(*) + 1` aggregates too. */
const AGGREGATE = /\b(?:count|sum|avg|min|max|collect|percentile\w*|stDev|stDevP|stDevS|collect_list)\s*\(/i;

/** The name the statement gave an item, if it gave one. */
const ALIAS = new RegExp(`\\s+[Aa][Ss]\\s+(${IDENT})\\s*$`);

/** A variable bound by a node pattern: `(x)`, `(x:Label)`, `(x:Label {…})`, backticked or bare. */
const NODE_BINDING = new RegExp(`(?<![A-Za-z0-9_\`])\\(\\s*(${IDENT})`, 'g');

/** Every `_aN` in the statement, so a generated name never shadows one that is in scope. */
const BOOKKEEPING = /_a(\d+)\b/g;

export interface Regrouped {
  /** The statement with its projection split into a grouping `WITH` and a returning `RETURN`. */
  readonly query: string;
  /** The node variables the projection now groups by, as spelled in the statement. */
  readonly keys: readonly string[];
  /** The aggregate items as they appear in the new `WITH`, in column order. */
  readonly renamed: readonly string[];
}

/** The variables the statement binds in a node pattern, backticks stripped, so `p` and `` `p` `` agree. */
function nodeVariablesOf(text: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(NODE_BINDING)) found.add(bare(match[1] as string));
  return found;
}

function bare(text: string): string {
  return text.trim().replace(/^`|`$/g, '');
}

/** The name generated for the n-th aggregate, avoiding any `_aN` the statement already spells. */
function freshName(taken: Set<string>, index: number): string {
  let n = index;
  while (taken.has(`_a${n}`)) n += 1;
  taken.add(`_a${n}`);
  return `_a${n}`;
}

/**
 * The statement with its projection regrouped by node, or `undefined` when the projection does not
 * group by a property in a way this rule can see.
 *
 * `undefined` rather than the unchanged string, for the same reason `trimUnaskedColumns` returns it:
 * an arm that reported a rewrite on every query could not measure its own effect.
 */
export function regroupByNode(query: string): Regrouped | undefined {
  const text = masked(query);
  const ret = topLevelReturn(text);
  if (ret === -1) return undefined;
  // A `UNION` answers one question with two blocks; each block has its own `RETURN`, and a rewrite
  // that regrouped only the last would change one half of a pair the comparison reads together.
  if (/\bunion\b/i.test(text)) return undefined;
  let cursor = ret + 6;
  while (/\s/.test(text[cursor] ?? '')) cursor += 1;
  if (/^(?:distinct|all)\b/i.test(text.slice(cursor, cursor + 9))) return undefined;
  const end = listEnd(text, cursor);
  const parts = items(text, cursor, end);
  const itemsText = parts.map(([start, stop]) => query.slice(start, stop).trim());
  if (itemsText.some((item) => item === '')) return undefined;
  const aggregated = itemsText.map((item) => AGGREGATE.test(item));
  if (!aggregated.includes(true)) return undefined;
  const plain = itemsText.map((item, index) => (aggregated[index] ? undefined : PLAIN.exec(item)));
  // One item this rule cannot carry is one statement it does not touch: half a projection regrouped
  // is a query that returns rows the original never returned.
  if (plain.some((matched, index) => !aggregated[index] && matched === null)) return undefined;
  const bound = nodeVariablesOf(text);
  const keys: string[] = [];
  for (const matched of plain) {
    if (matched === null || matched === undefined) continue;
    const variable = matched[1] as string;
    const property = matched[2];
    if (property === undefined) {
      // `RETURN p, count(*)` already groups by the node — there is nothing to regroup, and a
      // property that is not projected cannot be what breaks identity.
      if (!bound.has(bare(variable))) return undefined;
      if (!keys.includes(variable)) keys.push(variable);
      continue;
    }
    // A property read on a relationship, on a value the statement computed earlier, or on a name it
    // never bound is a grouping key this rule has not checked. Decline rather than guess.
    if (!bound.has(bare(variable))) return undefined;
    if (!keys.includes(variable)) keys.push(variable);
  }
  // `RETURN p, count(*)` needs no rewrite: the keys already are the projection. An aggregate with no
  // property in the projection is the same statement in a different order.
  const hasProperty = plain.some((matched) => matched !== null && matched !== undefined && matched[2] !== undefined);
  if (keys.length === 0 || !hasProperty) return undefined;
  const taken = new Set<string>();
  for (const match of text.matchAll(BOOKKEEPING)) taken.add(`_a${match[1]}`);
  const renamed: string[] = [];
  const projected: string[] = [];
  const withs: string[] = [];
  let generated = 0;
  for (const [index, item] of itemsText.entries()) {
    if (aggregated[index] === true) {
      const alias = ALIAS.exec(item);
      const name = alias === null ? freshName(taken, generated++) : (alias[1] as string);
      withs.push(alias === null ? `${item} AS ${name}` : item);
      renamed.push(`${item.replace(ALIAS, '')} AS ${name}`);
      projected.push(name);
      continue;
    }
    projected.push(item);
  }
  // The keys come first so the `WITH` reads as a grouping clause, and a key that is also projected
  // appears twice by design: once to group, once to read its property back.
  const head = `${query.slice(0, ret)}WITH ${[...keys, ...withs].join(', ')} RETURN ${projected.join(', ')}`;
  return { query: `${head}${query.slice(end)}`, keys, renamed };
}
