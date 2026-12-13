/**
 * The repair that turns a name the graph does not hold into the spelling the schema declared.
 *
 * ## The failure this answers
 *
 * A model asked for a class in these graphs writes `<http://valuenet/ontop/concert#concert>`: it
 * declares `PREFIX c: <http://valuenet/ontop/concert#>` and then `c:concert`, because the published
 * Spider4SPARQL ontology spells a class that way. The materialised triples this repository answers
 * over spell it `<http://valuenet/ontop/concert>` — no fragment — and every property of that class
 * as `<http://valuenet/ontop/concert#ref-stadium_id>`. The statement is grammatical, runs, and
 * matches nothing: a class IRI no subject carries is a pattern that cannot hold, not an error the
 * store reports.
 *
 * Measured on the shipped arm, by `eval/text2sparql/normalise.ts`: 32 statements write a name the
 * graph does not hold, 15 of them stop being empty when only the name is changed, and 11 of those
 * return the gold's rows. One goes the other way — question 1,033 answers a question whose gold is
 * blank, so an answer that was right by returning nothing now returns five rows and is wrong — and
 * the net is ten questions, 0.97 points on 1,034, with no tokens spent (exact McNemar p = 0.0063 on
 * the twelve that moved). The loss is not a defect of the rule: it is the board paying a point for
 * an empty answer on a blank gold, which is the same convention round 346 counted 89 times in the
 * other direction.
 *
 * ## Why this is a rewrite and not a turn
 *
 * There is nothing to decide: the schema the prompt was built from already lists the real spelling,
 * and the repair is a lookup in that list. A model asked to fix its own name would be asked to
 * re-read the schema it was given, at the price of a prompt, and would sometimes change something
 * else — the second turn this replaces is exactly the thing it must beat.
 *
 * ## The three rules, and the input each one refuses
 *
 * The written name and every name in the vocabulary are compared as whole IRIs, never as fragments,
 * and each rule states what it needs to be *certain* rather than plausible:
 *
 * 1. **A class with a fragment it must not have.** `<…/concert#concert>` becomes `<…/concert>` only
 *    when the fragment is exactly the local name of the head (`concert`) *and* the head is a name
 *    the vocabulary holds. Anything else — `<…/concert#ref-stadium_id>` = a real property — is not
 *    this rule's business, and the fragment check is what keeps a property from losing its `#`.
 * 2. **A property with the wrong owner.** `<…/semester#ref-semester_id>` becomes the vocabulary's
 *    entry with that fragment when — and only when — exactly one entry has it. Two candidates is
 *    ambiguity, and a rule that picked one would be inventing the join.
 * 3. **A table-level IRI where a column belongs.** `<…/course_name>` becomes `<…/courses#course_name>`
 *    under the same uniqueness condition. It fires only when the written IRI is not itself a name
 *    the vocabulary holds, which is what makes "you named a table that is not a table" a fact rather
 *    than a guess.
 *
 * ## Where it may act, and why the scope is the host
 *
 * A repair is only considered for an IRI under the same scheme and authority as the vocabulary
 * (`http://valuenet`). Without that bound, `xsd:integer` in a datatype is one vocabulary entry named
 * `…/dog_kennels#integer` away from being rewritten into a column — a change to a statement that was
 * never about this graph. The bound costs nothing: a repaired name is a vocabulary entry by
 * construction, so it is always on the same host as the entry it was found by.
 *
 * ## The zero-regression argument, stated as a property
 *
 * A name the vocabulary holds is returned unchanged, and the only edits are of names it does not
 * hold. So a statement whose every name is held is returned unchanged — the repair cannot move an
 * answer that was right *by its names*. The product calls it only after an answer came back empty,
 * which is the second, independent reason the blast radius on correct answers is empty: a statement
 * that answered was never rewritten. What the rule can still do is turn an answer that was right by
 * returning nothing into one that returns rows, which is the single loss above — a convention of the
 * board rather than a statement about the names, and the reason the reading counts both directions.
 *
 * Both halves are tested where they can be: the rules on synthetic statements in
 * `packages/ai/test/sparql-vocabulary.test.ts`, and the effect on the board as an arithmetic block in
 * `test/sparql-baseline.test.ts`. The 1,034 answers themselves are not in the repository — they are
 * a dispatch's output — so no test here can replay them, and a claim that one does would be the kind
 * of assertion that passes because it never runs.
 */

import type { OntologySchema } from '@agentix-e/nl2charts-spec';
import { prefixesOf, prologueEnd, termsOf } from './sparql-terms.js';

export interface VocabularyRenaming {
  /** The IRI the statement resolved to, as a full IRI. */
  readonly from: string;
  /** The IRI the vocabulary holds, which replaces it. */
  readonly to: string;
}

export interface VocabularyRepair {
  /** The statement with the off-vocabulary names rewritten. */
  readonly query: string;
  /** What was rewritten, deduplicated, in the order the statement first used each name. */
  readonly renamed: readonly VocabularyRenaming[];
}

/** The scheme and authority of an IRI: `http://valuenet` for `http://valuenet/ontop/concert#x`. */
function hostOf(iri: string): string {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*)/u.exec(iri);
  return match === null ? '' : match[1]!;
}

/** The last segment of an IRI: after the last `#` when there is one, otherwise after the last `/`. */
function lastNameOf(iri: string): string {
  const hash = iri.lastIndexOf('#');
  if (hash >= 0) return iri.slice(hash + 1);
  return iri.slice(iri.lastIndexOf('/') + 1);
}

/** A prefixed name's local part with its escapes resolved: `singer\#age` → `singer#age`. */
function unescaped(local: string): string {
  return local.replace(/\\(.)/gu, '$1');
}

/**
 * The IRI that replaces `iri`, or `iri` itself when no rule is certain.
 *
 * `known` is the vocabulary as a set and `entries` the same names in a stable order; both are built
 * once per call so that a statement with thirty names does not rebuild an index per name.
 */
function repaired(iri: string, known: ReadonlySet<string>, entries: readonly string[], host: string): string {
  if (known.has(iri)) return iri;
  if (host === '' || hostOf(iri) !== host) return iri;
  const hash = iri.lastIndexOf('#');
  if (hash >= 0) {
    const head = iri.slice(0, hash);
    const fragment = iri.slice(hash + 1);
    // Rule 1: the fragment repeats the head's own name, so the head is the class meant.
    if (known.has(head) && fragment === lastNameOf(head)) return head;
  }
  // Rules 2 and 3 share one question: which vocabulary entry ends with this name? Zero and two are
  // both refusals — the first because the name is simply not in this graph, the second because
  // picking one of two would be a guess the caller never made.
  const name = lastNameOf(iri);
  if (name === '') return iri;
  let found: string | undefined;
  for (const entry of entries) {
    if (entry === iri || lastNameOf(entry) !== name) continue;
    if (found !== undefined) return iri;
    found = entry;
  }
  return found ?? iri;
}

/**
 * The statement with every name the vocabulary does not hold replaced by the one it does.
 *
 * `undefined` when nothing was rewritten, for the reason every rewrite in this package returns it:
 * a repair that reported an edit on every statement could not measure its own effect, because the
 * readings could not tell "it ran and moved nothing" from "it did not run".
 */
export function repairVocabulary(query: string, vocabulary: readonly string[]): VocabularyRepair | undefined {
  const entries = [...new Set(vocabulary)].filter((iri) => iri !== '');
  if (entries.length === 0) return undefined;
  const known = new Set(entries);
  // The scope is the host every entry is on. A vocabulary that spans two hosts (a schema that mixes
  // its own namespace with `rdf:`/`xsd:`) is scoped to the one the majority of its entries share, so
  // a datatype is never a candidate for repair.
  const hosts = new Map<string, number>();
  for (const entry of entries) {
    const host = hostOf(entry);
    if (host !== '') hosts.set(host, (hosts.get(host) ?? 0) + 1);
  }
  const host = [...hosts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0]?.[0];
  const prefixes = prefixesOf(query);
  const prologue = prologueEnd(query);
  const renames: { from: string; to: string }[] = [];
  const spans: { start: number; end: number; to: string }[] = [];
  for (const term of termsOf(query)) {
    // A `PREFIX` declaration's namespace is spelled like a term and is not one: rewriting it would
    // rename the namespace rather than a name, which changes every name the statement declares.
    if (term.start < prologue) continue;
    let absolute: string;
    if (term.kind === 'iri') {
      if (!/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(term.text)) continue;
      absolute = term.text;
    } else if (term.kind === 'prefixed') {
      const colon = term.text.indexOf(':');
      const namespace = prefixes.get(term.text.slice(0, colon).toLowerCase());
      // An undeclared prefix is not a name this file can resolve; guessing a namespace would be
      // inventing the fact the repair exists to look up.
      if (namespace === undefined) continue;
      absolute = `${namespace}${unescaped(term.text.slice(colon + 1))}`;
    } else {
      continue;
    }
    const replacement = host === undefined ? absolute : repaired(absolute, known, entries, host);
    if (replacement === absolute) continue;
    spans.push({ start: term.start, end: term.end, to: replacement });
    if (!renames.some((one) => one.from === absolute && one.to === replacement)) {
      renames.push({ from: absolute, to: replacement });
    }
  }
  if (spans.length === 0) return undefined;
  // Applied from the last span backwards so that an earlier span's offsets stay valid: a full IRI is
  // rarely the same length as the name it replaces, and every splice after the first would move.
  let query_ = query;
  for (const span of [...spans].reverse()) {
    query_ = `${query_.slice(0, span.start)}<${span.to}>${query_.slice(span.end)}`;
  }
  return { query: query_, renamed: renames };
}

/**
 * The vocabulary an ontology schema declares: its classes and its predicates, as whole IRIs.
 *
 * Read from the schema rather than from the store, on purpose. A repair that queried the graph for
 * every name it could use would be able to rename a term toward something the prompt never said,
 * and the prompt is the only record of what the caller promised the model. Taking the schema also
 * costs nothing: it is the object the answer was already generated from.
 */
export function vocabularyOfSchema(schema: OntologySchema): readonly string[] {
  return [...schema.classes, ...schema.predicates.map((one) => one.name)];
}
