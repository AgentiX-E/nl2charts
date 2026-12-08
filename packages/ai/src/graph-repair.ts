/**
 * Arrow repair: a pattern whose direction the store cannot have is a typo, not a question.
 *
 * Round 294 measured the shape of this. Two of the three Cypher questions the model still misses
 * are written against a schema that says `FROM Comment TO Person`:
 *
 *     MATCH (p:Person)-[:commentHasCreator]->(c:Comment)
 *
 * and no dataset this store can hold has a row matching it — the relationship table only exists for
 * `Comment → Person`. Repeating the DDL, spelling the relationship as a pattern, and adding a
 * sentence saying the `FROM` row holds the link all failed to change the answer (`llm-stated`:
 * 15.67 against 16.67, with the same three questions still wrong). The prompt is not the lever;
 * the plan is.
 *
 * So the repair is made where the fact lives. `relationshipEnds` states, per type, which pairs the
 * store holds. When a pattern's arrow contradicts that — left label `Person`, right label `Comment`,
 * type declared only `Comment → Person` — the arrow is flipped. This is not a guess about what the
 * user meant: the pattern as written matches nothing, and its reverse is the only pattern of that
 * type between those two labels that does. When the evidence is missing the query is returned
 * untouched, which is the same answer as "I cannot tell" and the only safe one.
 *
 * What is deliberately *not* repaired:
 *
 * - an undirected pattern (`-[:T]-`), which already matches either side;
 * - a type declared in both directions, where the arrow is a real choice;
 * - a variable whose label is neither stated in the pattern nor stated anywhere else in the
 *   statement, where there is no pair to compare — a label the statement gives the same variable in
 *   another pattern is not a guess, it is the same fact written once;
 * - a type the schema does not declare, because the binder is the authority on names.
 *
 * The query is edited at the positions the pattern was found, so a string literal that happens to
 * look like a pattern is data and stays data.
 */
import type { GraphSchema, RelationshipEnd } from '@agentix-e/nl2charts-spec';

/**
 * An identifier, backticked the way a generator writes one or bare the way a person does.
 *
 * Both a variable and a label may be quoted, and round 294's first dispatch showed a model quoting
 * the variable as often as the label: `(`p`:`Person`)`. A pattern language that reads one and not
 * the other would skip exactly the queries the repair was written for, and skip them silently.
 */
export const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/**
 * One `(node)-[rel]->(node)` segment, in either direction.
 *
 * Groups 1 and 5 are the node parentheticals verbatim, because a repair moves text rather than
 * re-printing it. Groups 2 and 4 are the two connectors: `<-` `-` is how a left arrow is written and
 * `-` `->` a right one, so neither being an arrow means undirected and both means the pattern is
 * not Cypher.
 *
 * The label inside a node is optional here, and read afterwards, because a statement is allowed to
 * say what a variable is once and then use it bare: ``MATCH (`p`:`Person`), (`p`)-[:knows]->(`q`)``
 * is the same pattern as the one that repeats the label. Refusing to read the bare half would skip
 * exactly the statements a real generator writes — round 294's `hop-toronto-churchill-comment`.
 */
export const SEGMENT = new RegExp(
  `(\\(\\s*${IDENT}(?:\\s*:\\s*${IDENT})?\\s*\\))\\s*(<-|-)\\s*\\[\\s*:\\s*(${IDENT})\\s*\\]\\s*(->|-)\\s*(\\(\\s*${IDENT}(?:\\s*:\\s*${IDENT})?\\s*\\))`,
  'g',
);

/** A node pattern that names both a variable and a label, which is where a variable's label is told. */
const LABELLED_NODE = new RegExp(`\\(\\s*(${IDENT})\\s*:\\s*(${IDENT})\\s*\\)`, 'g');

/** An identifier as written, without the backticks a Cypher identifier may carry. */
export function bare(text: string): string {
  return text.trim().replace(/^`|`$/g, '');
}

/**
 * The variable and label a node pattern names, with the label absent when the pattern omits it.
 *
 * `(`p`)` names a variable and no label; ``(`p`:`Person`)`` names both. Whitespace is allowed
 * around either, because a model writes `(c : `Comment` )` as readily as `(c:Comment)`.
 */
export function nodeOf(text: string): { variable: string; label?: string } {
  const inner = text.slice(1, text.lastIndexOf(')')).trim();
  const colon = inner.indexOf(':');
  if (colon === -1) return { variable: bare(inner) };
  return { variable: bare(inner.slice(0, colon)), label: bare(inner.slice(colon + 1)) };
}

/** A type as written, without backticks. */
export function typeOf(text: string): string {
  return text.replace(/^`|`$/g, '');
}

/**
 * The label each variable was given somewhere in the statement.
 *
 * A variable is one variable for the whole statement, so a label stated in one pattern is a fact
 * about every other pattern that uses the same name. Two different labels for one variable are
 * contradictory — the statement already matches nothing — and the variable is dropped from the
 * table rather than resolved in whichever order the text happened to be read.
 *
 * A statement that opens a subquery is refused wholesale: `CALL { MATCH (q:Person) ... }` gives the
 * outer query a `q` whose label came from a scope that has ended, and a repair that carried it out
 * would be reading a fact that is no longer in force. Labels written explicitly inside a segment
 * still work, because those need no table.
 */
export function labelTable(statement: string): ReadonlyMap<string, string> {
  const table = new Map<string, string>();
  if (/\b(?:CALL|EXISTS)\b\s*\{/i.test(statement)) return table;
  const contradictory = new Set<string>();
  for (const match of statement.matchAll(LABELLED_NODE)) {
    const variable = bare(match[1] as string);
    const label = bare(match[2] as string);
    const seen = table.get(variable);
    if (seen !== undefined && seen !== label) contradictory.add(variable);
    else table.set(variable, label);
  }
  for (const variable of contradictory) table.delete(variable);
  return table;
}


/**
 * The statement with the characters inside string literals blanked to spaces.
 *
 * Same length as the input and the same positions, which is what lets a match on this copy be
 * applied to the original. `withoutLiterals` removes the characters instead, so it is the right
 * tool for counting statements and the wrong one for editing.
 */
export function maskLiterals(statement: string): string {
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

/** The ends a type declares. The caller has already established that the list exists. */
export function endsOf(declared: readonly RelationshipEnd[], type: string): readonly RelationshipEnd[] {
  return declared.filter((end) => end.type === type);
}

/**
 * The query with its contradictory arrows flipped, or `undefined` when there was nothing to flip.
 *
 * `undefined` rather than the unchanged string so a caller can tell "this plan was rewritten from
 * "this plan was already right" — a repair that reported itself on every query would make its own
 * effect unmeasurable.
 */
export function repairCypherArrows(
  query: string,
  schema: GraphSchema,
): { query: string; flipped: readonly string[] } | undefined {
  // Read once, and from here on it is a list: the loop below asks it a question per segment, and a
  // second `?? []` would be a branch that can never run.
  const declared = schema.relationshipEnds;
  if (declared === undefined || declared.length === 0) return undefined;
  const masked = maskLiterals(query);
  const labels = labelTable(masked);
  const edits: { start: number; end: number; text: string }[] = [];
  const flipped: string[] = [];
  for (const match of masked.matchAll(SEGMENT)) {
    // Defaults rather than a five-way `=== undefined` guard: the five groups all participate in
    // every match this pattern can produce, so a guard would be five branches no test could ever
    // take. An empty node text names no variable, matches no label in the schema, and is refused by
    // the label comparison below, which is a branch that does run.
    const [whole = '', leftNode = '', leftConnector = '', typeText = '', rightConnector = '', rightNode = ''] = match;
    const pointsRight = rightConnector === '->';
    const pointsLeft = leftConnector === '<-';
    // Undirected already matches either side; both arrows at once is not a Cypher pattern.
    if (pointsRight === pointsLeft) continue;
    const type = typeOf(typeText);
    const left = nodeOf(leftNode);
    const right = nodeOf(rightNode);
    // A label the pattern does not state may still have been stated for that variable elsewhere.
    const leftLabel = left.label ?? labels.get(left.variable);
    const rightLabel = right.label ?? labels.get(right.variable);
    if (leftLabel === undefined || rightLabel === undefined) continue;
    const ends = endsOf(declared, type);
    if (ends.length === 0) continue;
    // Which way the arrow points, as a (from, to) pair of labels.
    const from = pointsRight ? leftLabel : rightLabel;
    const to = pointsRight ? rightLabel : leftLabel;
    if (ends.some((end) => end.from === from && end.to === to)) continue;
    // The forward direction is already known not to be declared — the line above returned when it
    // was, which is also what makes a type declared in both directions untouchable. So only the
    // reverse is left to check, and a second `forwardDeclared` flag here would be a branch that can
    // never be true.
    if (!ends.some((end) => end.from === to && end.to === from)) continue;
    const start = match.index;
    edits.push({
      start,
      end: start + whole.length,
      text: `${rightNode}-[:${typeText}]->${leftNode}`,
    });
    flipped.push(`${type} ${from}→${to} to ${to}→${from}`);
  }
  if (edits.length === 0) return undefined;
  // Applied backwards so an earlier edit cannot move a later one's offsets.
  let repaired = query;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    repaired = `${repaired.slice(0, edit.start)}${edit.text}${repaired.slice(edit.end)}`;
  }
  return { query: repaired, flipped };
}
