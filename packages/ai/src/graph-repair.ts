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
 * - a node without a label, where there is no pair to compare;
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
const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/**
 * One `(node)-[rel]->(node)` segment, in either direction.
 *
 * Groups 1 and 5 are the node parentheticals verbatim, because a repair moves text rather than
 * re-printing it. Groups 2 and 4 are the two connectors: `<-` `-` is how a left arrow is written and
 * `-` `->` a right one, so neither being an arrow means undirected and both means the pattern is
 * not Cypher.
 */
const SEGMENT = new RegExp(
  `(\\(\\s*${IDENT}\\s*:\\s*${IDENT}\\s*\\))\\s*(<-|-)\\s*\\[\\s*:\\s*(${IDENT})\\s*\\]\\s*(->|-)\\s*(\\(\\s*${IDENT}\\s*:\\s*${IDENT}\\s*\\))`,
  'g',
);

/** A label as written, without the backticks a Cypher identifier may carry. */
function labelOf(nodeText: string): string {
  const colon = nodeText.indexOf(':');
  return nodeText
    .slice(colon + 1, nodeText.lastIndexOf(')'))
    .trim()
    .replace(/^`|`$/g, '');
}

/** A type as written, without backticks. */
function typeOf(text: string): string {
  return text.replace(/^`|`$/g, '');
}

/**
 * The statement with the characters inside string literals blanked to spaces.
 *
 * Same length as the input and the same positions, which is what lets a match on this copy be
 * applied to the original. `withoutLiterals` removes the characters instead, so it is the right
 * tool for counting statements and the wrong one for editing.
 */
function maskLiterals(statement: string): string {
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

/** The ends a type declares, or every end when the type is unknown. */
function endsOf(schema: GraphSchema, type: string): readonly RelationshipEnd[] {
  return (schema.relationshipEnds ?? []).filter((end) => end.type === type);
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
  if (schema.relationshipEnds === undefined || schema.relationshipEnds.length === 0) return undefined;
  const masked = maskLiterals(query);
  const edits: { start: number; end: number; text: string }[] = [];
  const flipped: string[] = [];
  for (const match of masked.matchAll(SEGMENT)) {
    const [whole, leftNode, leftConnector, typeText, rightConnector, rightNode] = match;
    if (
      whole === undefined ||
      leftNode === undefined ||
      leftConnector === undefined ||
      typeText === undefined ||
      rightConnector === undefined ||
      rightNode === undefined
    ) {
      continue;
    }
    const pointsRight = rightConnector === '->';
    const pointsLeft = leftConnector === '<-';
    // Undirected already matches either side; both arrows at once is not a Cypher pattern.
    if (pointsRight === pointsLeft) continue;
    const type = typeOf(typeText);
    const left = labelOf(leftNode);
    const right = labelOf(rightNode);
    const ends = endsOf(schema, type);
    if (ends.length === 0) continue;
    // Which way the arrow points, as a (from, to) pair of labels.
    const from = pointsRight ? left : right;
    const to = pointsRight ? right : left;
    if (ends.some((end) => end.from === from && end.to === to)) continue;
    // The reverse has to be declared, and only the reverse: when both are, the arrow was a choice.
    const reverseDeclared = ends.some((end) => end.from === to && end.to === from);
    const forwardDeclared = ends.some((end) => end.from === from && end.to === to);
    if (!reverseDeclared || forwardDeclared) continue;
    const start = match.index ?? 0;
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
