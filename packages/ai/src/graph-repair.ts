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
  `(\\(\\s*${IDENT}(?:\\s*:\\s*${IDENT})?\\s*\\))\\s*(<-|-)\\s*\\[\\s*((?:${IDENT}\\s*)?):\\s*(${IDENT})\\s*\\]\\s*(->|-)\\s*(\\(\\s*${IDENT}(?:\\s*:\\s*${IDENT})?\\s*\\))`,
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
 * The label a variable carries at one offset in the statement.
 *
 * A variable is one variable for the whole of *its scope*, so a label stated in one pattern is a
 * fact about every other pattern that uses the same name — inside the same scope. The scopes are
 * real and they point one way: a label declared outside a `{ … }` subquery is visible inside it
 * (a subquery imports the variables around it), a label declared inside is not visible outside
 * (that scope has ended), and the two branches of a `UNION` are two queries, so neither answers for
 * the other.
 *
 * The first version of this read the whole statement and refused every statement that opened a
 * subquery. Round 315's census showed what that cost: of the nine questions whose only defect was a
 * constant spelled the way the question spells it and not the way the store does, eight write the
 * constant inside `EXISTS { … }`. The recasing repair asked for the label of a variable inside that
 * block, was told the statement had a subquery, and declined — a repair measured at ten questions
 * was silently switched off on the questions it fit best. An over-broad refusal is still a refusal:
 * it answers "I cannot tell" about a fact the statement states plainly.
 *
 * Two different labels for one variable in one scope are contradictory — the statement already
 * matches nothing — so the variable is answered as unknown rather than resolved in whichever order
 * the text happened to be read.
 */
export function labelLookup(statement: string): (variable: string, offset: number) => string | undefined {
  // Masked first, so a pattern written inside a string literal is data. Both callers already hold
  // the mask, and masking twice is the same text.
  const masked = maskLiterals(statement);
  const scopes = scopesOf(masked);
  const declared: { variable: string; label: string; path: readonly number[] }[] = [];
  for (const match of masked.matchAll(LABELLED_NODE)) {
    declared.push({
      variable: bare(match[1] as string),
      label: bare(match[2] as string),
      path: scopePath(scopes, match.index as number),
    });
  }
  return (variable, offset) => {
    const here = scopePath(scopes, offset);
    let label: string | undefined;
    let contradictory = false;
    for (const entry of declared) {
      if (entry.variable !== variable) continue;
      // A declaration is visible only if the use sits inside it: the declaration's path is a prefix
      // of the use's. Same scope, same branch of every enclosing `UNION`.
      if (!encloses(entry.path, here)) continue;
      if (label !== undefined && label !== entry.label) contradictory = true;
      else label = entry.label;
    }
    return contradictory ? undefined : label;
  };
}

/** A `{ … }` body a subquery opens, with the offsets of the `UNION`s that split it into branches. */
interface Scope {
  readonly start: number;
  readonly end: number;
  readonly unions: readonly number[];
}

/** The keywords whose `{` opens a subquery rather than a map. */
const SUBQUERY_OPEN = /\b(?:CALL|EXISTS|COUNT)\s*\{/gi;

/** The whole statement, then every subquery body inside it, outermost first. */
function scopesOf(masked: string): readonly Scope[] {
  const scopes: Scope[] = [{ start: -1, end: masked.length + 1, unions: unionsIn(masked, -1, masked.length + 1) }];
  for (const match of masked.matchAll(SUBQUERY_OPEN)) {
    const open = (match.index as number) + match[0].length - 1;
    const close = matchingBrace(masked, open);
    // An unclosed block is not a statement the binder would accept, and treating its end as the end
    // of the text would make every later declaration look nested. The open is skipped instead, and
    // the statement is then read as though the block were flat — the same answer as before this
    // table existed for that statement, which errs towards declining.
    if (close === -1) continue;
    scopes.push({ start: open, end: close, unions: unionsIn(masked, open, close) });
  }
  // Outermost first: a scope's `start` is larger the deeper it sits, so the sort is the nesting.
  return scopes.sort((left, right) => left.start - right.start);
}

/** The offset of the `}` that closes the `{` at `open`, or `-1` when the block never closes. */
function matchingBrace(masked: string, open: number): number {
  let depth = 0;
  for (let index = open; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * The `UNION` offsets at the top level of one span.
 *
 * `depth` starts at zero *inside* the span, so the span's own braces are not counted and a nested
 * block's are; a `UNION` inside a nested block belongs to that block, not to this one.
 */
function unionsIn(masked: string, start: number, end: number): readonly number[] {
  const found: number[] = [];
  let depth = 0;
  for (let index = start + 1; index < end; index += 1) {
    const char = masked[index];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 0 && (char === 'U' || char === 'u') && /^union\b/i.test(masked.slice(index, index + 6))) {
      found.push(index);
      index += 4;
    }
  }
  return found;
}

/** Which branch of which scope an offset sits in, from the outermost scope inwards. */
function scopePath(scopes: readonly Scope[], offset: number): readonly number[] {
  const path: number[] = [];
  for (const scope of scopes) {
    if (offset <= scope.start || offset >= scope.end) continue;
    path.push(scope.unions.filter((union) => union < offset).length);
  }
  return path;
}

/** Whether a declaration at `outer` is visible at `inner`: same scope, same branch, all the way in. */
function encloses(outer: readonly number[], inner: readonly number[]): boolean {
  if (outer.length > inner.length) return false;
  return outer.every((branch, index) => branch === inner[index]);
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
  let index = 0;
  while (index < statement.length) {
    const char = statement[index] as string;
    if (char !== "'" && char !== '"') {
      out += char;
      index += 1;
      continue;
    }
    const end = literalEnd(statement, index + 1, char);
    // An unterminated literal is a statement the store will reject on its own; blanking the rest is
    // still the honest reading of it, because everything after the quote was meant as content.
    const stop = end === -1 ? statement.length : end + 1;
    out += ' '.repeat(stop - index);
    index = stop;
  }
  return out;
}

/**
 * Where the literal that starts before `from` ends, or `-1` when it never does.
 *
 * Two escapes, because two dialects are in the model's hands: a backslash (what Cypher defines) and
 * a doubled quote (what SQL defines, and what a model that has seen more SQL than Cypher writes).
 * The second is not optional politeness — `'King''s Landing'` was one of the five statements the
 * released board counted as "the store rejected this", and reading it as `'King'` followed by
 * `s Landing` is a reading under which no repair downstream can even see the value.
 *
 * The doubled form counts only inside a literal that already has content, which is what keeps
 * `['', '']` — two empty strings — from being read as one literal spanning a comma.
 */
export function literalEnd(statement: string, from: number, quote: string): number {
  for (let index = from; index < statement.length; index += 1) {
    const char = statement[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char !== quote) continue;
    if (index > from && statement[index + 1] === quote) {
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

/**
 * A literal's text, with both escapes the dialect and its neighbours define decoded.
 *
 * A value is text rather than source: `King\'s Landing` in a statement and `King's Landing` in the
 * store are one value, and so are the SQL spelling and either of those. This is the function that
 * makes the value index able to see a value that carries its own quote at all.
 */
export function literalValue(raw: string, quote: string): string {
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] as string;
    if (char === '\\' && index + 1 < raw.length) {
      const next = raw[index + 1] as string;
      // Only the three escapes the dialect defines are decoded; `\d` is a backslash and a `d`, and
      // decoding it would change a regular expression into something the store never saw.
      if (next === quote || next === "'" || next === '"' || next === '\\') {
        out += next;
        index += 1;
        continue;
      }
      out += char;
      continue;
    }
    if (char === quote && raw[index + 1] === quote) {
      out += quote;
      index += 1;
      continue;
    }
    out += char;
  }
  return out;
}

/** The inverse of `literalValue`: text written back into a literal that uses `quote`. */
export function escapeLiteral(text: string, quote: string): string {
  return text.replace(/\\/g, '\\\\').split(quote).join(`\\${quote}`);
}

/**
 * The statement with every literal respelled in the dialect's own escape, or `undefined`.
 *
 * Cypher escapes a quote with a backslash. A model that writes `'King''s Landing'` has written SQL,
 * and the store answers `Invalid input ''s Landing''` — a statement the pipeline then counts as an
 * answer it could not give. There is no arm under which that text is a statement, so this is not a
 * switch: leaving it alone is not a control, it is a guaranteed engine error. It runs before every
 * other rewrite, so the ones that read literals read a canonical statement.
 *
 * `undefined` rather than the unchanged string, on the same rule as every other rewrite here: a
 * transform that reported itself on every statement would make its own effect unmeasurable.
 */
export function repairCypherQuoting(statement: string): { query: string; requoted: readonly string[] } | undefined {
  const requoted: string[] = [];
  let out = '';
  let index = 0;
  while (index < statement.length) {
    const char = statement[index] as string;
    if (char !== "'" && char !== '"') {
      out += char;
      index += 1;
      continue;
    }
    const end = literalEnd(statement, index + 1, char);
    if (end === -1) {
      out += statement.slice(index);
      break;
    }
    const raw = statement.slice(index + 1, end);
    const canonical = escapeLiteral(literalValue(raw, char), char);
    out += `${char}${canonical}${char}`;
    if (canonical !== raw) requoted.push(`${char}${raw}${char} to ${char}${canonical}${char}`);
    index = end + 1;
  }
  return requoted.length === 0 ? undefined : { query: out, requoted };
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
  const labelOf = labelLookup(masked);
  const edits: { start: number; end: number; text: string }[] = [];
  const flipped: string[] = [];
  for (const match of masked.matchAll(SEGMENT)) {
    // Defaults rather than a five-way `=== undefined` guard: the five groups all participate in
    // every match this pattern can produce, so a guard would be five branches no test could ever
    // take. An empty node text names no variable, matches no label in the schema, and is refused by
    // the label comparison below, which is a branch that does run.
    const [whole = '', leftNode = '', leftConnector = '', variableText = '', typeText = '', rightConnector = '', rightNode = ''] = match;
    const pointsRight = rightConnector === '->';
    const pointsLeft = leftConnector === '<-';
    // Undirected already matches either side; both arrows at once is not a Cypher pattern.
    if (pointsRight === pointsLeft) continue;
    const type = typeOf(typeText);
    const left = nodeOf(leftNode);
    const right = nodeOf(rightNode);
    // A label the pattern does not state may still have been stated for that variable elsewhere in
    // the same scope; the pattern's own offset is what decides which scope that is.
    const leftLabel = left.label ?? labelOf(left.variable, match.index as number);
    const rightLabel = right.label ?? labelOf(right.variable, match.index as number);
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
    const variable = variableText.trim();
    const slot = variable === '' ? `:${typeText}` : `${variable}:${typeText}`;
    edits.push({
      start,
      end: start + whole.length,
      text: `${rightNode}-[${slot}]->${leftNode}`,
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

/** The relationship-pattern shape the empty-answer arrow probe reads, directed or undirected. */
const PROBE_SEGMENT = /\(([^()]*)\)\s*(<--|<-|-)\s*\[([^\]]*)\]\s*(-->|->|-)\s*\(([^()]*)\)/g;

/**
 * Every directed relationship pattern reversed, or `undefined` when the statement has none.
 *
 * This is the empty-answer probe, distinct from `repairCypherArrows` above: that one flips only a
 * pattern whose direction the schema proves impossible, while this one reverses every directed
 * pattern of a statement that already ran and returned no rows, and its caller adopts the result
 * only if the reversed statement answers. Nothing here consults a schema, because the empty result
 * is the evidence, not the declared ends.
 *
 * Only the connectors are edited, so a chain `(a)-[:R]->(b)-[:S]->(c)` gets both arrows flipped and
 * the shared node `(b)` is matched again on the next scan. A pattern inside a string literal is
 * masked before the scan and applied to the original text, so a literal stays data. Undirected
 * patterns already match either side and are left alone; a pattern with both arrows is not Cypher
 * and is skipped.
 */
export function reverseDirectedArrows(statement: string): string | undefined {
  const masked = maskLiterals(statement);
  const regex = new RegExp(PROBE_SEGMENT.source, 'g');
  const edits: { start: number; end: number; text: string }[] = [];
  let position = 0;
  while (position < masked.length) {
    regex.lastIndex = position;
    const match = regex.exec(masked);
    if (match === null) break;
    const whole = match[0];
    const node1 = match[1] as string;
    const leftConn = match[2] as string;
    const rightConn = match[4] as string;
    // The next scan starts at the end of node1 so a shared node in a chain can open the next match.
    position = match.index + node1.length;
    const leftArrow = leftConn.includes('<');
    const rightArrow = rightConn.includes('>');
    if (leftArrow === rightArrow) continue;
    const leftStart = whole.indexOf(leftConn, node1.length);
    const bracketStart = whole.indexOf('[', leftStart + leftConn.length);
    const bracketEnd = whole.indexOf(']', bracketStart);
    const afterBracket = whole.slice(bracketEnd + 1);
    const lead = afterBracket.length - afterBracket.replace(/^\s+/, '').length;
    const rightStart = bracketEnd + 1 + lead;
    const base = match.index;
    edits.push({
      start: base + leftStart,
      end: base + leftStart + leftConn.length,
      text: rightArrow ? '<-' : '-',
    });
    edits.push({
      start: base + rightStart,
      end: base + rightStart + rightConn.length,
      text: rightArrow ? '-' : '->',
    });
  }
  if (edits.length === 0) return undefined;
  let reversed = statement;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    reversed = `${reversed.slice(0, edit.start)}${edit.text}${reversed.slice(edit.end)}`;
  }
  return reversed;
}
