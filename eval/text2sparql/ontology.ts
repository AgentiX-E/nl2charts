/**
 * The graph, described in the words a query has to use.
 *
 * ## Why a description is the whole prompt
 *
 * Spider4SPARQL's published answers were written by a system whose prompt carried a Python dict of
 * three lists — `classes`, `object_properties`, `data_properties` — and nothing else. That is the
 * entire schema knowledge the reference row had, and it is enough to write `SELECT ?x WHERE { ?x a
 * :singer }` but not enough to write a join: a list of property names says that
 * `singer_in_concert#ref-concert_id` exists, not that its object is a `:concert`, so the system has
 * to guess the direction of every foreign key and the class at its far end.
 *
 * This module produces the description this repository's arm is given. It is read from the
 * materialised triples themselves, so nothing in it can be a claim about the ontology that the data
 * does not support, and it is produced without a model, so a change to the prompt costs nothing to
 * measure.
 *
 * ## The three facts a list of names does not carry
 *
 * 1. **The query spelling.** Every property IRI is `…#<name>`, and a `#` inside a prefixed name
 *    starts a comment, so the corpus writes `:singer\#age`. A description that prints
 *    `singer#age` teaches a spelling that cannot parse: 992 of the 1,034 gold queries carry the
 *    backslash, and `corpus.ts` already documents why removing it is not a repair. The description
 *    therefore prints the property exactly as a query has to spell it.
 * 2. **The direction of a join.** `#ref-<column>` is one side of a foreign key and its object is an
 *    entity of another class; stating the target turns a guess into a lookup.
 * 3. **What a value looks like.** `country_code` holds `"SUI"`, not `"Switzerland"`; `year` holds
 *    `"2013"`, not `2013.0`. Three values per property cost a handful of tokens and remove a class of
 *    filter that can never match.
 *
 * ## What it deliberately leaves out
 *
 * It does not list entities. A graph with 38,000 triples has thousands of them, and a prompt that
 * names them answers the question it was supposed to ask. Entities are stated as a *pattern*
 * (`:class/key=value`) instead, which is what a query needs to know and is one line.
 *
 * ## Two shapes of subject, and why both are read
 *
 * Most archives write entities as `<…/class/key=value>` and state their class with `a`. `wta_1` —
 * the 2.2 MB file that is truncated mid-line — writes **no** `rdf:type` triple at all and uses blank
 * nodes (`_:hash`) for the rows of its join tables. A reader that took classes from `a` alone
 * described that graph as having no classes, and one that required an IRI subject dropped 1,006 of
 * its lines. Both facts are in the file, not in the ontology, so both shapes are read: a class is
 * whatever the subjects and the property owners say, and a blank node contributes its properties to
 * the class that owns them.
 *
 * ## Budget
 *
 * `dog_kennels` and `student_transcripts_tracking` describe more than any prompt should have to read,
 * and `wta_1` has fifty-five properties over three classes. The limits below cap values per property
 * and the block as a whole, and the block says when it dropped something — a reader of a low score
 * needs to know whether the model saw the graph or a summary of it. The trim is deterministic
 * (widest value list first, ties by name, then property order), because two runs of the same arm on
 * the same graph must send the same request or the cache key and the reading are both meaningless.
 */

import type { OntologyPredicate, OntologySchema } from '@agentix-e/nl2charts-spec';

/** The namespace every subject, class and property IRI in these graphs is written under. */
export const ONTOLOGY_BASE = 'http://valuenet/ontop/';

export interface OntologyLimits {
  /** Distinct values shown per property. */
  readonly valuesPerProperty: number;
  /** Characters of one value before it is cut, so a paragraph of prose cannot fill the prompt. */
  readonly valueChars: number;
  /** The whole description, in characters. Roughly a token per four characters. */
  readonly maxChars: number;
}

export const DEFAULT_LIMITS: OntologyLimits = { valuesPerProperty: 3, valueChars: 24, maxChars: 6_000 };

/** One property of one class, as the graph uses it. */
export interface OntologyProperty {
  /** The class whose instances carry it: `singer`. */
  readonly owner: string;
  /** The local name after `#`: `age`, `ref-concert_id`. */
  readonly name: string;
  /** Whether the object is a literal or an entity of another class. */
  readonly kind: 'data' | 'object';
  /** For an object property, the class its objects belong to. */
  readonly target?: string;
  /** Distinct lexical values in file order, capped by the limits. */
  readonly values: readonly string[];
  /** How many distinct values the graph holds, so a capped list can say what it left out. */
  readonly distinct: number;
}

export interface OntologyClass {
  readonly name: string;
  readonly instances: number;
}

export interface Ontology {
  readonly classes: readonly OntologyClass[];
  readonly properties: readonly OntologyProperty[];
  /** Whether the character budget forced values out of the description. */
  readonly truncated: boolean;
  /** Lines the reader could not parse, so a description of a damaged file says how damaged it is. */
  readonly unparsed: number;
}

/** A subject's local part: `singer/singer_id=1` under {@link ONTOLOGY_BASE}. */
function localOf(iri: string): string | undefined {
  return iri.startsWith(ONTOLOGY_BASE) ? iri.slice(ONTOLOGY_BASE.length) : undefined;
}

/** The class a subject belongs to, from the shape of its IRI: `singer/singer_id=1` → `singer`. */
function classOfSubject(iri: string): string | undefined {
  const local = localOf(iri);
  if (local === undefined) return undefined;
  const slash = local.indexOf('/');
  return slash === -1 ? undefined : local.slice(0, slash);
}

/** A property IRI split into its owner class and local name: `singer#age` → `singer` + `age`. */
function splitProperty(iri: string): { owner: string; name: string } | undefined {
  const local = localOf(iri);
  if (local === undefined) return undefined;
  const hash = local.indexOf('#');
  if (hash <= 0 || hash === local.length - 1) return undefined;
  return { owner: local.slice(0, hash), name: local.slice(hash + 1) };
}

/**
 * Three forms of Turtle the materialiser emits that a line regex cannot read.
 *
 * A line-based reader is right for 99% of these archives and wrong in three ways that matter, and
 * each was found by reading the files rather than by reasoning about them:
 *
 * | form | where | what a line reader loses |
 * | --- | --- | --- |
 * | `"""a paragraph\nacross lines"""` | `real_estate_properties` | the whole `property_address` column |
 * | `pred obj; pred obj .` | `voter_1` | `votes#state`, `votes#ref-area_code` |
 * | `_:blank` subject with `;` | `wta_1` | 1,006 rows of its join tables |
 *
 * So the text is scanned once for statements, a statement is split on top-level `;`, and each
 * fragment is a predicate and an object. The scanner tracks the three places a `.` or a `;` is not
 * punctuation: inside an IRI, inside a quoted literal, and inside a triple-quoted one.
 */
type Term =
  | { readonly kind: 'iri'; readonly value: string }
  | { readonly kind: 'bnode'; readonly value: string }
  | { readonly kind: 'literal'; readonly value: string };

interface Triple {
  /** The subject's IRI, or `undefined` for a blank node. */
  readonly subject?: string;
  /** The predicate's IRI, or `a` for `rdf:type`. */
  readonly predicate?: string;
  readonly isType: boolean;
  readonly object: Term;
}

/**
 * The character that ends a quoted literal, honouring backslash escapes.
 *
 * Exported because it has two answers and only one of them is reachable through a well-formed file:
 * `-1` is what a literal that is never closed produces, and a reader whose scanner guarantees balance
 * would never call it. A test that hands it the unbalanced text is the only evidence the branch is
 * right rather than a line nobody has read.
 */
export function closingQuote(text: string, from: number, quote: string): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2;
      continue;
    }
    if (text.startsWith(quote, index)) return index;
    index += 1;
  }
  return -1;
}

/**
 * One term: an IRI, a blank node, a quoted literal, or a bare literal such as a number.
 *
 * Exported because its contract is what happens to text the scanner would not normally hand it: a
 * term that is never closed, an IRI with no `>`, a bare number. Those are the shapes a truncated or
 * hand-edited archive produces, and the only way to show that a reader refuses them instead of
 * inventing a value is to call it with them.
 */
export function parseTerm(text: string): Term | undefined {
  const value = text.trim();
  if (value.length === 0) return undefined;
  if (value.startsWith('<')) {
    const end = value.indexOf('>');
    return end < 0 ? undefined : { kind: 'iri', value: value.slice(1, end) };
  }
  if (value.startsWith('_:')) return { kind: 'bnode', value: value.slice(2).split(/\s/)[0] as string };
  if (value.startsWith('"""') || value.startsWith("'''")) {
    const quote = value.slice(0, 3);
    const end = value.indexOf(quote, 3);
    return end < 0 ? undefined : { kind: 'literal', value: value.slice(3, end) };
  }
  if (value.startsWith('"') || value.startsWith("'")) {
    const quote = value.slice(0, 1);
    const end = closingQuote(value, 1, quote);
    return end < 0 ? undefined : { kind: 'literal', value: value.slice(1, end) };
  }
  // A bare literal: `42`, `1.5`, `true`. Read as its own token so a stray separator cannot join two.
  const token = value.split(/[\s;]/)[0];
  return token === undefined || token.length === 0 ? undefined : { kind: 'literal', value: token };
}

/** Statements in the text, with `.` and `#` only counted where they are punctuation. */
function statementsOf(text: string): { statements: string[]; unterminated: boolean } {
  const statements: string[] = [];
  let buffer = '';
  let index = 0;
  let quote: string | undefined;
  while (index < text.length) {
    const char = text[index] as string;
    if (quote !== undefined) {
      if (char === '\\') {
        buffer += text.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (text.startsWith(quote, index)) {
        buffer += quote;
        index += quote.length;
        quote = undefined;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }
    if (char === '<') {
      const end = text.indexOf('>', index);
      const stop = end < 0 ? text.length : end + 1;
      buffer += text.slice(index, stop);
      index = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = text.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      buffer += quote;
      index += quote.length;
      continue;
    }
    if (char === '#') {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
      continue;
    }
    if (char === '.') {
      const next = text[index + 1];
      // A `.` inside a number has a digit after it; a `.` that ends a statement has whitespace.
      if (next === undefined || /\s/.test(next)) {
        const statement = buffer.trim();
        if (statement.length > 0) statements.push(statement);
        buffer = '';
        index += 1;
        continue;
      }
    }
    buffer += char;
    index += 1;
  }
  return { statements, unterminated: buffer.trim().length > 0 };
}

/** A statement's fragments, split on `;` outside any term. */
function fragmentsOf(statement: string): string[] {
  const parts: string[] = [];
  let buffer = '';
  let index = 0;
  let quote: string | undefined;
  while (index < statement.length) {
    const char = statement[index] as string;
    if (quote !== undefined) {
      if (char === '\\') {
        buffer += statement.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (statement.startsWith(quote, index)) {
        buffer += quote;
        index += quote.length;
        quote = undefined;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }
    if (char === '<') {
      const end = statement.indexOf('>', index);
      const stop = end < 0 ? statement.length : end + 1;
      buffer += statement.slice(index, stop);
      index = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = statement.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      buffer += quote;
      index += quote.length;
      continue;
    }
    if (char === ';') {
      parts.push(buffer.trim());
      buffer = '';
      index += 1;
      continue;
    }
    buffer += char;
    index += 1;
  }
  parts.push(buffer.trim());
  return parts.filter((part) => part.length > 0);
}

const SUBJECT = /^(<[^>]*>|_:[^\s]+)\s+([\s\S]+)$/;
const PREDICATE = /^(a|<[^>]*>)\s+([\s\S]+)$/;

/** The triples in the text, and how many statements would not parse. */
function readTriples(text: string): { triples: Triple[]; unparsed: number } {
  const { statements, unterminated } = statementsOf(text);
  const triples: Triple[] = [];
  let unparsed = unterminated ? 1 : 0;
  for (const statement of statements) {
    const head = SUBJECT.exec(statement);
    if (head === null) {
      unparsed += 1;
      continue;
    }
    const rawSubject = head[1] as string;
    const subject = rawSubject.startsWith('<') ? rawSubject.slice(1, -1) : undefined;
    let failed = false;
    for (const fragment of fragmentsOf(head[2] as string)) {
      const predicate = PREDICATE.exec(fragment);
      if (predicate === null) {
        failed = true;
        continue;
      }
      const raw = predicate[1] as string;
      // A term the scanner produced is balanced by construction: it ends a statement only outside an
      // IRI and outside a quoted literal, so `parseTerm` cannot refuse what it is handed here. The
      // unreadable shapes are the statement's, and the two guards above are where they are counted.
      const object = parseTerm(predicate[2] as string) as Term;
      triples.push({
        ...(subject === undefined ? {} : { subject }),
        ...(raw === 'a' ? {} : { predicate: raw.slice(1, -1) }),
        isType: raw === 'a',
        object,
      });
    }
    if (failed) unparsed += 1;
  }
  return { triples, unparsed };
}

/** A literal's characters, with the escapes these files use undone. */
function lexicalOf(value: string): string {
  return value.replace(/\\(.)/g, (_all, character: string) =>
    character === 'n' ? '\n' : character === 't' ? '\t' : character === 'r' ? '' : character);
}

interface PropertyDraft {
  owner: string;
  name: string;
  kind: 'data' | 'object';
  target?: string;
  values: string[];
  distinct: Set<string>;
}

/**
 * Read a graph's own description of itself.
 *
 * A line that does not parse is skipped rather than refused: these files are downloaded archives,
 * one of them is truncated mid-line, and a description that threw on the last line of `wta_1` would
 * deny the arm every table in it. What was skipped is not silently forgotten — `unparsed` counts it,
 * and the arm prints that count beside the description it built.
 */
export function readOntology(graphText: string, limits: OntologyLimits = DEFAULT_LIMITS): Ontology {
  const subjects = new Map<string, Set<string>>();
  const classOrder: string[] = [];
  const properties = new Map<string, PropertyDraft>();

  const seeClass = (name: string): void => {
    if (subjects.has(name)) return;
    subjects.set(name, new Set());
    classOrder.push(name);
  };

  const { triples, unparsed } = readTriples(graphText);
  for (const triple of triples) {
    if (triple.isType) {
      if (triple.object.kind !== 'iri') continue;
      const name = localOf(triple.object.value);
      if (name === undefined || name.includes('/') || name.includes('#')) continue;
      seeClass(name);
      if (triple.subject !== undefined) subjects.get(name)!.add(triple.subject);
      continue;
    }
    // The subject says which class this row belongs to; the property says which class owns the
    // column. They agree in a well-formed archive, and the union is what a reader of a damaged one
    // needs: a blank-node row still tells us `matches` has a `ref-loser_id`, and a row whose column
    // name is unreadable still tells us its class exists.
    if (triple.subject !== undefined) {
      const owner = classOfSubject(triple.subject);
      if (owner !== undefined) {
        seeClass(owner);
        subjects.get(owner)!.add(triple.subject);
      }
    }
    // `a` was handled above, so every triple that reaches here has a predicate IRI.
    const property = splitProperty(triple.predicate as string);
    if (property === undefined) continue;
    seeClass(property.owner);
    const key = `${property.owner}#${property.name}`;
    let entry = properties.get(key);
    const objectIri = triple.object.kind === 'iri' ? triple.object.value : undefined;
    // An entity that appears only as the object of a join is still an entity of its class: a graph
    // whose rows are all edges would otherwise describe its target classes as empty, and the model
    // would be told that `:players` exists with nothing in it while `→ :players` says otherwise.
    if (objectIri !== undefined) {
      const target = classOfSubject(objectIri);
      if (target !== undefined) {
        seeClass(target);
        subjects.get(target)!.add(objectIri);
      }
    }
    if (entry === undefined) {
      entry = {
        owner: property.owner,
        name: property.name,
        kind: objectIri === undefined ? 'data' : 'object',
        ...(objectIri === undefined ? {} : { target: classOfSubject(objectIri) }),
        values: [],
        distinct: new Set<string>(),
      };
      properties.set(key, entry);
    }
    // A property seen with both shapes of object is a fact about the graph, not a case to repair: the
    // first shape decides what the description says and what its value list can show, because a line
    // that calls itself a literal and then prints an IRI teaches both spellings at once.
    if (entry.kind === 'object') {
      if (objectIri === undefined) continue;
      const target = classOfSubject(objectIri);
      if (target === undefined) continue;
      entry.distinct.add(target);
      if (entry.values.length < limits.valuesPerProperty && !entry.values.includes(target)) entry.values.push(target);
      continue;
    }
    if (triple.object.kind === 'iri') continue;
    const lexical = lexicalOf(triple.object.value);
    entry.distinct.add(lexical);
    if (entry.values.length >= limits.valuesPerProperty) continue;
    const shown = lexical.length > limits.valueChars ? `${lexical.slice(0, limits.valueChars)}…` : lexical;
    if (!entry.values.includes(shown)) entry.values.push(shown);
  }

  // Grouped by owner in class order rather than in file order: a description that prints `:singer`
  // three times because the dump interleaved its columns is longer and harder to read than one that
  // prints it once, and the model pays for both.
  const rank = new Map(classOrder.map((name, position) => [name, position]));
  const list = [...properties.values()]
    .map((entry, position) => ({ entry, position }))
    .sort((left, right) =>
      rank.get(left.entry.owner)! - rank.get(right.entry.owner)!
      || left.position - right.position)
    .map(({ entry }) => ({
      owner: entry.owner,
      name: entry.name,
      kind: entry.kind,
      ...(entry.target === undefined ? {} : { target: entry.target }),
      values: entry.values,
      distinct: entry.distinct.size,
    }));
  const classes = classOrder.map((name) => ({ name, instances: subjects.get(name)!.size }));
  const trimmed = trimToBudget({ classes, properties: list }, limits.maxChars);
  return { classes: trimmed.classes, properties: trimmed.properties, truncated: trimmed.truncated, unparsed };
}

/**
 * Drop values until the description fits, widest list first.
 *
 * Values are what make a description long and they are also the cheapest thing to lose: a model that
 * knows `:singer\#country` takes a string will write a filter on it, while a model with no property
 * list cannot write the query at all. Properties are never dropped — a class shown with three of its
 * six columns is a description that silently invites a wrong column name.
 */
function trimToBudget(
  ontology: { classes: readonly OntologyClass[]; properties: readonly OntologyProperty[] },
  maxChars: number,
): { classes: readonly OntologyClass[]; properties: readonly OntologyProperty[]; truncated: boolean } {
  let properties: OntologyProperty[] = ontology.properties.map((property) => ({ ...property, values: [...property.values] }));
  const size = (list: readonly OntologyProperty[]): number =>
    // Measured with the truncation note in place, so the block that is finally printed is never the
    // one that is a little over the budget it was trimmed to.
    describeOntology({ classes: ontology.classes, properties: list, truncated: true }).length;
  let truncated = false;
  while (size(properties) > maxChars) {
    let widest = -1;
    let widestChars = 0;
    for (const [index, property] of properties.entries()) {
      const chars = property.values.join(', ').length;
      if (chars > widestChars) {
        widest = index;
        widestChars = chars;
      }
    }
    if (widest < 0) break;
    // One value at a time, so a description that is over budget by a little loses a little.
    properties = properties.map((property, index) =>
      index === widest ? { ...property, values: property.values.slice(0, -1) } : property,
    );
    truncated = true;
  }
  return { classes: ontology.classes, properties, truncated };
}

/**
 * A property as a query has to spell it.
 *
 * The backslash is not decoration: `:singer#age` ends the prefixed name at `singer` and starts a
 * comment, so everything after it is not read — not by the parser, and not by the engine. `PN_LOCAL_ESC`
 * is exactly the grammar production for "this character belongs to the name", which is why the corpus
 * writes what it writes.
 */
export function queryName(property: { readonly owner: string; readonly name: string }): string {
  return `:${property.owner}\\#${property.name}`;
}

/** The description the arm's prompt carries. One string, so the cache key hashes what was sent. */
export function describeOntology(ontology: {
  readonly classes: readonly OntologyClass[];
  readonly properties: readonly OntologyProperty[];
  readonly truncated?: boolean;
}): string {
  const lines: string[] = [];
  const classes = ontology.classes.map((entry) => `:${entry.name} (${String(entry.instances)})`).join(', ');
  lines.push(`Classes, with the number of entities in each: ${classes === '' ? '(none stated)' : classes}`);
  lines.push('');
  lines.push('Every entity is an IRI of the form :class/key=value, so a class is matched with `?x a :class`.');
  lines.push('Properties, written exactly as a query has to spell them:');
  let owner: string | undefined;
  for (const property of ontology.properties) {
    if (property.owner !== owner) {
      owner = property.owner;
      lines.push(`  :${owner}`);
    }
    const name = queryName(property);
    if (property.kind === 'object') {
      lines.push(`    ${name} → ${property.target === undefined ? 'an entity of another class' : `:${property.target}`}`);
      continue;
    }
    const more = property.distinct > property.values.length ? ` … ${String(property.distinct - property.values.length)} more distinct` : '';
    const values = property.values.length === 0 ? '' : ` — values such as ${property.values.map((value) => `"${value}"`).join(', ')}${more}`;
    lines.push(`    ${name} (literal)${values}`);
  }
  if (ontology.truncated === true) {
    lines.push('');
    lines.push('Some example values were left out to keep this description short; every property above is complete.');
  }
  return lines.join('\n');
}

/** Whether every sampled lexical value parses as a number, which is what a sum or a mean needs. */
function numericValues(values: readonly string[]): boolean {
  return values.length > 0 && values.every((value) => /^-?\d+(?:\.\d+)?$/.test(value));
}

/**
 * The same archive, as the schema type the product's SPARQL generator accepts.
 *
 * This is the bridge round 337 built, and it is deliberately a translation and not a second
 * description: every fact here is a fact `describeOntology` already prints, moved into the fields the
 * product reads. `values` is the one that matters — 46 of the questions this board gained over a
 * description without them were filters, and a filter's literal is a spelling rather than a word.
 *
 * Three translations are worth stating:
 *
 * - **A prefixed name becomes a full IRI.** The corpus writes `:singer\#age`, which the engine reads as
 *   `<…/singer#age>`; the product asks for predicates in angle brackets, so the `#` never sits in a
 *   name where it would begin a comment. The escape rule the old description had to teach is not
 *   needed by a prompt that never writes a prefixed name, which is why it is gone rather than lost.
 * - **`from` is the owning class and `to` is the target class.** A join's direction is a fact about
 *   the foreign key, and the description printed it as an arrow; the schema states it as two lists.
 * - **Only literal properties carry values.** An object property's values are IRIs of other entities,
 *   and offering `concert_id=1` as something to filter a literal on would teach a comparison the
 *   graph would answer with nothing.
 */
export function schemaOf(
  ontology: { readonly classes: readonly OntologyClass[]; readonly properties: readonly OntologyProperty[] },
  name: string,
): OntologySchema {
  const predicates: OntologyPredicate[] = ontology.properties.map((property) => ({
    name: `${ONTOLOGY_BASE}${property.owner}#${property.name}`,
    numeric: property.kind === 'data' && numericValues(property.values),
    from: [`${ONTOLOGY_BASE}${property.owner}`],
    ...(property.kind === 'object' && property.target !== undefined
      ? { to: [`${ONTOLOGY_BASE}${property.target}`] }
      : {}),
    ...(property.kind === 'data' && property.values.length > 0 ? { values: property.values } : {}),
  }));
  // Sorted, because a prompt is hashed: two reads of the same file must produce the same request, and
  // a map built from a directory walk is ordered by the file system rather than by the data.
  predicates.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return {
    name,
    classes: ontology.classes.map((entry) => `${ONTOLOGY_BASE}${entry.name}`).sort(),
    predicates,
  };
}
