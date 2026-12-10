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
 *   in none of them is a value that may simply not have been read. The *scope* of that doubt is the
 *   scope of the claim (round 326): a location is a claim about every column, a spelling is a claim
 *   about the one the statement compared against.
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
 * Options for the third kind of edit, the one that fits a literal to the column's own convention.
 *
 * Off by default, and off rather than always-on for a reason the ledger can check: an arm's reading
 * is a reading of one pipeline, and a repair that switched itself on would change every arm's
 * meaning at once — including the readings already taken under the old one.
 */
export interface ValueLinkOptions {
  /**
   * Fit a literal the store holds nowhere to the one value in the same column it is a word away
   * from.
   *
   * The claim this makes is narrower than it sounds, and every part of it is checkable: the value
   * is in the column the statement compared against, it is the *only* value in that column one
   * content word away from the literal, and the word that differs is either a word of the label
   * (`FictionalUniverse` → `universe`) or a word most of the column's values carry (`Genre` →
   * `film`). Nothing is invented: the replacement is a value the store holds.
   */
  readonly resolve?: boolean;
}

/** Words that carry no meaning for a name, so a difference in them is a difference in style. */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'in', 'on', 'at', 'and', 'or', 'to', 'de', 'la', 'le', 'les', 'des', 'du', 'di', 'del',
]);

/**
 * The content words of a name.
 *
 * Camel case is split because the labels are written that way and their words are what a missing
 * type word comes from: `FictionalUniverse` has to answer for `universe`. A plural is folded to its
 * singular for the same reason a case is folded by `foldValue`: a question says "action films" and
 * a store says `'action film'`, and which of the two a database compares equal is a fact about the
 * database rather than about the question. Stop words are dropped so that `Award for Documentary`
 * and `Award: Documentary` are the same words — the difference between them is punctuation, and
 * punctuation is what the comparison is supposed to ignore.
 */
function wordsOf(text: string): readonly string[] {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  const words: string[] = [];
  for (const word of spaced.split(/[^a-z0-9]+/)) {
    if (word === '' || STOP_WORDS.has(word)) continue;
    words.push(word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
  }
  return words;
}

/** The words a column's own values carry, counted once per value rather than once per row. */
interface ColumnValues {
  readonly value: string;
  readonly words: ReadonlySet<string>;
}

/**
 * Every column's values, inverted from the index, once per store snapshot.
 *
 * The index is keyed by value because the relink asks "where is this value"; this repair asks the
 * other question — "what does this column hold" — so the same scan is read the other way, which
 * keeps `ValueOwners` one contract rather than two.
 *
 * Once per snapshot rather than once per question: `ValueOwners` is immutable and the node package
 * builds it once per store, so the same object producing the same index a thousand times is pure
 * waste — a released graph holds thirty thousand values and a shard asks the question three hundred
 * and eighty-five times. A `WeakMap` rather than a `Map` because the index must not outlive the
 * snapshot it describes: a caller that rebuilds the owners after a load gets a rebuilt index, and
 * the old one is collected with the old one.
 */
const COLUMN_INDEX = new WeakMap<ValueOwners, ReadonlyMap<string, readonly ColumnValues[]>>();

function columnValues(owners: ValueOwners): ReadonlyMap<string, readonly ColumnValues[]> {
  const cached = COLUMN_INDEX.get(owners);
  if (cached !== undefined) return cached;
  const columns = new Map<string, ColumnValues[]>();
  for (const [value, places] of owners.at) {
    const entry: ColumnValues = { value, words: new Set(wordsOf(value)) };
    for (const place of places) {
      const key = columnKey(place.label, place.property);
      const held = columns.get(key);
      if (held === undefined) columns.set(key, [entry]);
      else if (!held.some((existing) => existing.value === value)) held.push(entry);
    }
  }
  COLUMN_INDEX.set(owners, columns);
  return columns;
}

/**
 * The words a column's convention is made of: carried by at least two of its values and by half of
 * them.
 *
 * Both floors matter. "At least two" stops a column of one value from making its own words into a
 * convention, which would let a unique name absorb any literal that is one word away from it. "Half
 * of them" is what makes the word a property of the column rather than a coincidence: a genre column
 * whose values all end in `film` is saying something about how this store spells genres.
 */
function conventionWords(values: readonly ColumnValues[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const entry of values) for (const word of entry.words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const words = new Set<string>();
  for (const [word, count] of counts) {
    if (count >= 2 && count * 2 >= values.length) words.add(word);
  }
  return words;
}

/**
 * Whether the constraint sits under a `NOT`, where an unmet constraint returns every row instead of
 * none.
 *
 * The fit's whole premise is that a literal the store does not hold can only make a query return
 * nothing. Negation is the one place that stops being true, and the released corpus writes it
 * (`NOT` appears in 41 of its 2,348 gold queries), so this is a branch the data exercises rather
 * than a defence against a hypothetical. Scanned backwards over blanks and brackets because both
 * spellings occur: `NOT x.p = 'v'` and `NOT (x.p = 'v')`.
 */
function negatedAt(masked: string, start: number): boolean {
  let index = start - 1;
  while (index >= 0 && /[\s(]/.test(masked[index] as string)) index -= 1;
  return /\bNOT$/.test(masked.slice(Math.max(0, index - 3), index + 1));
}

/**
 * The value a literal is one word away from, or `undefined` when the column has no single answer.
 *
 * Symmetric difference, so the rule reads the same in both directions: the two released corpora
 * contain both `'Journey to the West'` for a stored `'Journey to the West universe'` and
 * `'Natara River'` for a stored `'Natara'`, and neither direction is more a mistake than the other.
 * An empty difference counts too — the same words in another punctuation are the same name — but
 * only when the fold did not already match, since a respelling is the cheaper claim and it is what
 * the caller would otherwise be told happened.
 */
function fitInColumn(
  values: readonly ColumnValues[] | undefined,
  literal: string,
  label: string,
): string | undefined {
  if (values === undefined) return undefined;
  const wanted = new Set(wordsOf(literal));
  if (wanted.size === 0) return undefined;
  const labelWords = new Set(wordsOf(label));
  const convention = conventionWords(values);
  const candidates = new Set<string>();
  for (const entry of values) {
    const difference = [...wanted].filter((word) => !entry.words.has(word));
    const added = [...entry.words].filter((word) => !wanted.has(word));
    if (difference.length + added.length > 1) continue;
    const word = difference[0] ?? added[0];
    if (word !== undefined && !labelWords.has(word) && !convention.has(word)) continue;
    candidates.add(entry.value);
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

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
  options: ValueLinkOptions = {},
): { query: string; relinked: readonly string[]; recased: readonly string[]; resolved: readonly string[] } | undefined {
  // A capped column means "a value missing from here may simply not have been read", and the first
  // version of this module turned that into a refusal of the whole index. That is the right scope for
  // one of the three claims and the wrong scope for the other two:
  //
  // - the **relink** asks "exactly one other column holds this value", which is a claim about every
  //   column, so a column nobody finished reading can hide the second owner. Whole index or nothing.
  // - the **recase** and the **fit** ask what *this* column holds, so this column's coverage is the
  //   only coverage that matters. Refusing them because an unrelated column was capped was not
  //   conservative, it was silent: `fictional_character`'s `Character.name` holds 23,127 names, so it
  //   is capped, so the index was refused, so no rewrite of any kind ran on that graph — including
  //   the one that graph needed most.
  const wholeIndex = owners.capped.size === 0;
  const masked = maskLiterals(query);
  const labelOf = labelLookup(masked);
  const edits: { start: number; end: number; text: string }[] = [];
  const relinked: string[] = [];
  const recased: string[] = [];
  const resolved: string[] = [];
  // Two shapes make "the constraint matched nothing" a claim about the rows rather than about the
  // answer: a negation, where it means the opposite, and an optional match, where the row survives
  // the miss. Both are skipped whole, and the second is coarse on purpose — which clause a
  // constraint belongs to is a question about scope, and a repair that got scope wrong would edit
  // a constraint it had misread.
  const optional = /\bOPTIONAL\s+MATCH\b/i.test(masked);
  const columns = options.resolve === true && !optional ? columnValues(owners) : undefined;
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
    // Both same-column claims need this column read whole, and nothing more: the spelling and the
    // fit are answered by the values this column holds.
    const columnWhole = !owners.capped.has(current);
    if (found.length === 0 && columnWhole) {
      // The spellings *this column* holds, not the spellings the store holds somewhere. Under a
      // capped index a second spelling could be sitting in the column nobody read, and counting it
      // would refuse a rewrite this column's own evidence supports.
      const spellings = (owners.spelled.get(foldValue(constraint.value)) ?? []).filter(
        (spelling) => (owners.at.get(spelling) ?? []).some((owner) => owner.label === label && owner.property === constraint.property),
      );
      const stored = spellings.length === 1 ? spellings[0] : undefined;
      if (stored !== undefined && stored !== constraint.value) {
        edits.push({ start: constraint.literalStart + 1, end: constraint.literalEnd, text: requote(stored, constraint.quote) });
        recased.push(`${quoteOf(constraint.value)} to ${quoteOf(stored)} in ${current}`);
        continue;
      }
      // The fitting half, checked only where the fold could not answer: the store holds no value
      // with this spelling, so the question is which of *this column's* values the literal is one
      // word away from. It is deliberately never a cross-column question — that is the relink's
      // claim, made with the relink's evidence, and a fit with a weaker standard would be that
      // repair done twice under two names.
      // An exact value in this column cannot reach here — `found` would have held it — so the fit
      // never runs against a value the store already has: the branch above answers that case first.
      const fitted = negatedAt(masked, constraint.start)
        ? undefined
        : fitInColumn(columns?.get(current), constraint.value, label);
      if (fitted !== undefined) {
        edits.push({ start: constraint.literalStart + 1, end: constraint.literalEnd, text: requote(fitted, constraint.quote) });
        resolved.push(`${quoteOf(constraint.value)} to ${quoteOf(fitted)} in ${current}`);
        continue;
      }
    }
    // The label half rewrites `variable.column =` into `other.column =`, and a map has no such text
    // to rewrite: the edit would produce `{p.name = 'x'}`, which is not Cypher. So the map form
    // carries only the respelling, and says so here rather than by leaving an unreachable branch in
    // the rewrite below.
    if (constraint.form === 'map') continue;
    // The relink is the one claim about every column, so it is the one that needs the whole index.
    if (!wholeIndex) continue;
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
  return { query: rewritten, relinked, recased, resolved };
}
