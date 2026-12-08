/**
 * Value linking: a constant the store does not hold under the label the statement gave it.
 *
 * The arrow repair (`graph-repair.ts`) reads one kind of schema fact — where a relationship type
 * runs. This reads the other kind a store has and a prompt can only describe: **which label and
 * which column a value actually lives in.**
 *
 * The second graph found the shape. Asked "which films were filmed in the country where Mira
 * Kestrel was born", the model wrote
 *
 *     MATCH (a:Actor)-[:bornIn]->(c:Country) ... WHERE a.stageName = 'Mira Kestrel'
 *
 * and it returned nothing: Mira Kestrel is a `Director`, and `Director` has no `stageName` column.
 * Both halves of that constraint are wrong, and both are wrong in the same direction — the model
 * mapped a name onto the role a person has in a film rather than reading the store. That is a fact
 * about the data, not about the question, so it is repaired where the fact lives.
 *
 * What makes this a repair rather than a guess is the standard it holds itself to. A constant is
 * relinked only when **the store says the current column cannot hold it, exactly one other column
 * can, and the statement's remaining use of that variable stays legal under the new label**. Any
 * one of those missing and the query is returned untouched, which is the same answer as "I cannot
 * tell" and the only safe one:
 *
 * - **A capped scan is not evidence.** "Not in `Actor.stageName`" is only true of a column that was
 *   read whole. `ValueOwners.capped` names the columns whose scan hit its limit, and a value found
 *   in none of them is a value that may simply not have been read.
 * - **Two owners is a question, not an answer.** A surname that appears on both `Person.lastName`
 *   and `Person.firstName` names no entity; rewriting it would be picking one at random.
 * - **The rest of the statement must still bind.** A label swap that leaves the variable in a
 *   relationship the new label is not declared in, or reading a column the new label does not
 *   have, trades an empty answer for an error — worse for the reader, and not what the question
 *   asked. Both are checked before any edit is made.
 *
 * What is deliberately *not* relinked:
 *
 * - a comparison that is not an equality (`<>`, `CONTAINS`, `IN`): those do not name an entity;
 * - a variable whose label the statement never states, where there is no label to be wrong;
 * - a value the store holds nowhere, which is a question about a thing this store does not have;
 * - a numeric literal, because "which column holds this number" is true of almost every column.
 */
import { columnKey, foldValue } from '@agentix-e/nl2charts-spec';
import type { GraphSchema, ValueOwner, ValueOwners } from '@agentix-e/nl2charts-spec';
import { bare, endsOf, IDENT, labelLookup, maskLiterals, nodeOf, SEGMENT, typeOf } from './graph-repair.js';

// The contract lives in `spec` because both halves of the pipeline need it: `ai` reads it, and
// `node` is what builds it from a store. Two copies of one shape is two shapes that drift, and the
// drift would be silent — a repair that read a `capped` set nothing wrote would relink on a
// truncated scan and report nothing wrong.
export type { ValueOwner, ValueOwners } from '@agentix-e/nl2charts-spec';
export { columnKey } from '@agentix-e/nl2charts-spec';

/**
 * A constraint the statement writes as `variable.column = 'value'` or as `{column: 'value'}`,
 * with where its text sits.
 *
 * `form` is not decoration: the map form has no `variable.column =` text to rewrite, so the label
 * half of the repair — which moves a value to another column — has nothing to edit there. The
 * spelling half does, because it only touches the literal.
 */
interface Constraint {
  readonly form: 'where' | 'map';
  /** The label written on the same node pattern, when the form states one inline. */
  readonly label?: string;
  readonly variable: string;
  readonly property: string;
  readonly value: string;
  /** The variable as written, backticks included, so a rewrite keeps the statement's own style. */
  readonly variableText: string;
  /** The column as written, for the same reason. */
  readonly propertyText: string;
  /** Start of `variable.column =` in the original statement. */
  readonly start: number;
  /** Start of the literal, quotes included. */
  readonly literalStart: number;
  /** End of the literal, at the closing quote. */
  readonly literalEnd: number;
  /** The quote the statement used, so a rewrite keeps the statement's own convention. */
  readonly quote: string;
}

/** `variable.column = <quote>`, which is where an equality constraint begins. */
const EQUALITY_HEAD = new RegExp(`(${IDENT})\\s*\\.\\s*(${IDENT})\\s*=\\s*(['"])`, 'g');

/**
 * Where a literal ends, skipping escaped quotes.
 *
 * `query.indexOf(quote, ...)` finds the backslash of `\'` and ends the literal one character in, so
 * every statement that bound a value containing its own quote was parsed as a different statement.
 * The scan is the smallest correct answer: a backslash escapes the next character, and the first
 * unescaped quote closes the literal.
 */
function literalEndOf(query: string, from: number, quote: string): number {
  for (let index = from; index < query.length; index += 1) {
    const char = query[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === quote) return index;
  }
  return -1;
}

/**
 * A node pattern that carries a map, with its variable and label when it states them.
 *
 * `(:Position {name: 'x'})` is how a generator writes an equality constraint on a node it does not
 * need to name, and `(p:Position {name: 'x'})` how it writes one it does. The label is on the same
 * node as the value, so unlike the `variable.column =` form this one needs no scope table to know
 * what it is talking about.
 */
const NODE_MAP = new RegExp(`\\(\\s*(?:(${IDENT})\\s*)?(?::\\s*(${IDENT}))?\\s*\\{([^{}]*)\\}`, 'g');

/** One `column: 'value'` entry inside a map body. */
const MAP_ENTRY = new RegExp(`(${IDENT})\\s*:\\s*(['"])`, 'g');

/** A literal's text, with the escapes the dialect defines decoded. */
function unquote(raw: string): string {
  return raw.replace(/\\(['"\\])/g, '$1');
}

/** The inverse: text written back into a literal that uses `quote`. */
function requote(text: string, quote: string): string {
  return text.replace(/\\/g, '\\\\').split(quote).join(`\\${quote}`);
}

/**
 * Every equality constraint in the statement, quoted from the original and located through the mask.
 *
 * Both halves are needed, and the first attempt used only the mask. Matching on the masked copy put
 * the literal's start at the end of the match — but `\\s*` is greedy over the blank the literal
 * became, so the "literal" began at whatever followed it, and every constraint read as a mismatch.
 * Matching on the original and asking the mask one question — is the first character blank, i.e. is
 * this inside a literal — keeps the offsets exact and still refuses a constraint written as data.
 */
function constraintsOf(query: string, masked: string): readonly Constraint[] {
  const found: Constraint[] = [];
  for (const match of query.matchAll(EQUALITY_HEAD)) {
    const start = match.index as number;
    if (masked[start] === ' ') continue;
    const variable = bare(match[1] as string);
    const property = bare(match[2] as string);
    const quote = match[3] as string;
    const literalStart = start + match[0].length - 1;
    const end = literalEndOf(query, literalStart + 1, quote);
    if (end === -1) continue;
    found.push({
      form: 'where',
      variable,
      property,
      // Decoded, because the index holds text rather than source: `L\'Équipe` in a statement and
      // `L'Équipe` in the store are one award. Comparing the source form made them two, and the
      // lookup then failed on exactly the values that carry a quote — a defect that reads as "the
      // store does not have this award" rather than "the compare was wrong".
      value: unquote(query.slice(literalStart + 1, end)),
      variableText: match[1] as string,
      propertyText: match[2] as string,
      start,
      literalStart,
      literalEnd: end,
      quote,
    });
  }
  // The map form, on the same terms: quoted from the original, checked against the mask so a map
  // written inside a string literal stays data.
  for (const match of query.matchAll(NODE_MAP)) {
    const start = match.index as number;
    if (masked[start] === ' ') continue;
    const body = match[0].indexOf('{');
    const bodyStart = start + body + 1;
    const label = match[2] === undefined ? undefined : bare(match[2]);
    const variable = match[1] === undefined ? '' : bare(match[1]);
    for (const entry of (match[3] as string).matchAll(MAP_ENTRY)) {
      const entryStart = bodyStart + (entry.index as number);
      if (masked[entryStart] === ' ') continue;
      const property = bare(entry[1] as string);
      const quote = entry[2] as string;
      const literalStart = entryStart + (entry[0] as string).length - 1;
      const end = literalEndOf(query, literalStart + 1, quote);
      if (end === -1) continue;
      found.push({
        form: 'map',
        ...(label === undefined ? {} : { label }),
        variable,
        property,
        value: unquote(query.slice(literalStart + 1, end)),
        variableText: match[1] ?? '',
        propertyText: entry[1] as string,
        start: entryStart,
        literalStart,
        literalEnd: end,
        quote,
      });
    }
  }
  return found;
}

/**
 * A replacement name in the style of the text it replaces.
 *
 * A generator quotes identifiers or does not, and it is consistent within a statement. Printing the
 * new name bare into a statement that quotes everything loses the statement's own convention for
 * one identifier; quoting unconditionally does the same in reverse. The original's backticks are
 * the only evidence about which convention this statement uses, so they are what decides.
 */
function asWritten(name: string, like: string): string {
  return like.startsWith('`') ? `\`${name}\`` : name;
}

/** A value as a receipt writes it, so two spellings are visible side by side. */
function quoteOf(value: string): string {
  return `'${value}'`;
}

/** Whether a schema says a label has a column. An absent `labels` means every label has it. */
function holds(schema: GraphSchema, label: string, property: string): boolean {
  const declared = schema.properties.find((entry) => entry.name === property);
  if (declared === undefined) return false;
  return declared.labels === undefined || declared.labels.includes(label);
}

/**
 * Every `variable.column` the statement reads, so a label swap can be checked against all of them.
 *
 * Read with `IDENT` rather than by interpolating the variable into a pattern: a generator quotes
 * variables as readily as labels (`` `a`.`stageName` ``), and a pattern built from the bare name
 * would find neither — which showed up as the repair refusing the very query it was written for,
 * since "no columns used" is a satisfied check.
 */
function columnsOf(statement: string, variable: string): readonly string[] {
  const pattern = new RegExp(`(${IDENT})\\s*\\.\\s*(${IDENT})`, 'g');
  return [...statement.matchAll(pattern)]
    .filter((match) => bare(match[1] as string) === variable)
    .map((match) => bare(match[2] as string));
}

/** Whether every relationship the variable takes part in stays declared once its label is `label`. */
function relationshipsHold(
  masked: string,
  labelOf: (variable: string, offset: number) => string | undefined,
  variable: string,
  label: string,
  schema: GraphSchema,
): boolean {
  const declared = schema.relationshipEnds;
  // A schema that does not say where its types run cannot answer this, and a repair that assumed
  // it could would be inventing the fact it is checking.
  if (declared === undefined) return false;
  for (const match of masked.matchAll(SEGMENT)) {
    const [, leftNode = '', leftConnector = '', typeText = '', rightConnector = '', rightNode = ''] = match;
    const left = nodeOf(leftNode);
    const right = nodeOf(rightNode);
    if (left.variable !== variable && right.variable !== variable) continue;
    const offset = match.index as number;
    const leftLabel = left.variable === variable ? label : (left.label ?? labelOf(left.variable, offset));
    const rightLabel = right.variable === variable ? label : (right.label ?? labelOf(right.variable, offset));
    if (leftLabel === undefined || rightLabel === undefined) continue;
    const pointsRight = rightConnector === '->';
    const pointsLeft = leftConnector === '<-';
    // Undirected matches either side, so it is satisfied by either declaration of the type.
    if (pointsRight === pointsLeft) {
      const ends = endsOf(declared, typeOf(typeText));
      if (ends.length === 0) continue;
      if (!ends.some((end) => (end.from === leftLabel && end.to === rightLabel) || (end.from === rightLabel && end.to === leftLabel))) return false;
      continue;
    }
    const from = pointsRight ? leftLabel : rightLabel;
    const to = pointsRight ? rightLabel : leftLabel;
    if (!endsOf(declared, typeOf(typeText)).some((end) => end.from === from && end.to === to)) return false;
  }
  return true;
}

/**
 * The query with its constants put where the store holds them, or `undefined` when they already are.
 *
 * Two facts come out of the same scan and produce two edits:
 *
 * - **Where.** A constant the store holds under another label (or another column) is moved there, by
 *   the standard in the module header: exactly one other owner, whole scans only, and the rest of the
 *   statement still binds.
 * - **How.** A constant the store holds nowhere *as written* but holds under exactly one other
 *   spelling is rewritten in that spelling. Round 314's reading of `nba` is what this is for: 26 of
 *   the 92 questions that did not pass bound `'Shooting Guard'` where the human query and the store
 *   both say `'shooting guard'`, and a database that compares strings by bytes answered nothing.
 *
 * The two are reported apart (`relinked` and `recased`) because they are different claims about the
 * store, and an arm that moved a value must not read as an arm that respelled one.
 *
 * `undefined` rather than the unchanged string, for the same reason the arrow repair returns it: a
 * rewrite that reported itself on every query would make its own effect unmeasurable.
 */
export function relinkCypherLiterals(
  query: string,
  schema: GraphSchema,
  owners: ValueOwners,
): { query: string; relinked: readonly string[]; recased: readonly string[] } | undefined {
  // An index with a capped column cannot answer the only question this repair asks. "The store
  // holds this value in exactly one place" is a claim about every column, so a column nobody read
  // to the end could hold a second owner and turn a unique candidate into one of two. Checking the
  // capped set only where a constraint happens to point would miss exactly that case: the
  // second owner would be in the column that was not read, which no constraint mentions.
  //
  // Refusing the whole index is the conservative half of a trade that is already conservative. A
  // caller who wants the repair on a large store raises `limit` until nothing is capped; a caller
  // who cannot afford that gets no rewrite, which is what "I cannot tell" has to mean.
  if (owners.capped.size > 0) return undefined;
  const masked = maskLiterals(query);
  const labelOf = labelLookup(masked);
  const edits: { start: number; end: number; text: string }[] = [];
  const relinked: string[] = [];
  const recased: string[] = [];
  for (const constraint of constraintsOf(query, masked)) {
    // A map form states its label on the node that holds the value; the `variable.column =` form
    // states it wherever that variable was last declared, which is a question about scope.
    const label = constraint.label ?? labelOf(constraint.variable, constraint.start);
    // No label stated, so no label can be wrong. A variable given two labels in one scope is
    // already contradictory and `labelLookup` answers unknown for it.
    if (label === undefined) continue;
    const current = columnKey(label, constraint.property);
    const found = owners.at.get(constraint.value) ?? [];
    if (found.some((owner) => owner.label === label && owner.property === constraint.property)) continue;
    // The spelling half. It runs only when the exact text is held *nowhere*: if the store holds the
    // text, its spelling is already the store's, and there is nothing to respell. Exactly one other
    // spelling under the fold, or the store has two values and this one names neither.
    if (found.length === 0) {
      const spellings = owners.spelled.get(foldValue(constraint.value)) ?? [];
      const stored = spellings.length === 1 ? spellings[0] : undefined;
      if (stored !== undefined && stored !== constraint.value) {
        // The column the statement compares has to be one the store holds that value in. Otherwise
        // the empty answer has another cause and a new spelling would not change it: an edit with no
        // effect is indistinguishable from a repair that did not work.
        const holders = owners.at.get(stored) ?? [];
        if (holders.some((owner) => owner.label === label && owner.property === constraint.property)) {
          edits.push({ start: constraint.literalStart + 1, end: constraint.literalEnd, text: requote(stored, constraint.quote) });
          recased.push(`${quoteOf(constraint.value)} to ${quoteOf(stored)} in ${current}`);
        }
      }
    }
    // The label half rewrites `variable.column =` into `other.column =`, and a map has no such text
    // to rewrite: the edit would produce `{p.name = 'x'}`, which is not Cypher. So the map form
    // carries only the respelling, and says so here rather than by leaving an unreachable branch in
    // the rewrite below.
    if (constraint.form === 'map') continue;
    const candidates = found.filter((owner) => owner.label !== label || owner.property !== constraint.property);
    if (candidates.length !== 1) continue;
    const candidate = candidates[0] as ValueOwner;
    if (!schema.labels.includes(candidate.label)) continue;
    // The rest of the statement has to keep binding. A swap that leaves a column the new label does
    // not have, or a relationship it is not declared in, turns an empty answer into an error.
    //
    // The constraint's own column is excluded from that check, and only because it is the one this
    // repair rewrites. If the statement reads the same column anywhere else, only one of the two
    // uses would move, so the swap is refused: half a rename is a binder error on the half that
    // stayed.
    const used = columnsOf(masked, constraint.variable);
    if (used.filter((column) => column === constraint.property).length > 1) continue;
    if (!used.filter((column) => column !== constraint.property).every((column) => holds(schema, candidate.label, column))) continue;
    if (!relationshipsHold(masked, labelOf, constraint.variable, candidate.label, schema)) continue;
    // The constant's column: a whole `variable.column`, because only the column name changes.
    edits.push({
      start: constraint.start,
      end: constraint.literalStart,
      text: `${constraint.variableText}.${asWritten(candidate.property, constraint.propertyText)} = `,
    });
    // Every place the statement states this variable's label. A variable labelled once and used
    // bare elsewhere needs only that one edit; labelled twice, both are the same claim.
    for (const match of masked.matchAll(new RegExp(`\\(\\s*(${IDENT})\\s*:\\s*(${IDENT})\\s*\\)`, 'g'))) {
      const written = match[2] as string;
      if (bare(match[1] as string) !== constraint.variable || bare(written) !== label) continue;
      const labelStart = (match.index as number) + (match[0] as string).indexOf(written);
      edits.push({ start: labelStart, end: labelStart + written.length, text: asWritten(candidate.label, written) });
    }
    relinked.push(`${constraint.value} ${current} to ${columnKey(candidate.label, candidate.property)}`);
  }
  if (edits.length === 0) return undefined;
  // Applied backwards so an earlier edit cannot move a later one's offsets. Two edits may share a
  // start only if a constraint's own column and its label were both rewritten, which cannot
  // happen: a label is not a column.
  let rewritten = query;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    rewritten = `${rewritten.slice(0, edit.start)}${edit.text}${rewritten.slice(edit.end)}`;
  }
  return { query: rewritten, relinked, recased };
}
