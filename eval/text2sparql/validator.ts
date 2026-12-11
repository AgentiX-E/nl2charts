/**
 * The validator: what a query names that the graph does not have.
 *
 * ## The hypothesis this file exists to test
 *
 * SCHEMAFORGE (arXiv:2508.01815) is 64.18 on this board's test split against this arm's 46.23 on dev,
 * and the mechanism it names is a check *before* the answer: a candidate query is validated against a
 * schema, so a query naming a predicate the graph does not hold is caught rather than shipped. This
 * repository's archive makes that concrete — a query whose predicate is absent cannot match, so the
 * statement returns nothing, and a blank answer is what an execution comparison calls equal to another
 * blank answer. The failure mode is not a crash; it is a confident empty.
 *
 * ## What is checked, and against what
 *
 * The query's own text, against the ontology that was read out of the graph. Not against the benchmark's
 * ontology file: the archive is the authority on the archive, and an arm validated against a document
 * the engine disagrees with would be repaired toward a spelling that cannot run either. Both spellings
 * the corpus uses are read — `:singer\#name` and the full IRI — and a term under a prefix this module
 * cannot resolve is left alone rather than flagged, because "I do not know this prefix" is not evidence
 * about the graph.
 *
 * ## Why a finding is not automatically a complaint
 *
 * `readOntology` counts the lines it could not parse. On a graph where that count is positive, a
 * predicate missing from the ontology may be a gap in the reader rather than an error in the query, and
 * a repair built on that would rewrite a correct answer. So findings are always reported — a diagnosis
 * can be wrong without costing anything — and the sentence is withheld unless the ontology is whole.
 */

import type { Ontology } from './ontology.js';

/** One term a query writes that the ontology does not hold. */
export interface Finding {
  readonly kind: 'predicate' | 'class';
  /** As the query spells it: `singer#name`, `singer`. */
  readonly written: string;
  /** The nearest term the graph does hold, when one is close enough to be worth naming. */
  readonly suggestion?: string;
}

/** A prefixed name whose prefix is `:`, so `x:foo#bar` under a declared prefix is not read as ours. */
const PREFIXED_PROPERTY = /(?<![\w:.-]):([A-Za-z_]\w*)\\?#([A-Za-z_][\w-]*)/g;

/** The same predicate as a full IRI. */
const IRIS = /<http:\/\/valuenet\/ontop\/([A-Za-z_]\w*)#([A-Za-z_][\w-]*)>/g;

/** `a :singer`, `rdf:type :singer`, and the IRI form. `\ba\b` so a word ending in "a" is not a type. */
const PREFIXED_CLASS = /(?:\ba\b|rdf:type)\s+(?<![\w:.-]):([A-Za-z_]\w*)/g;

const IRI_CLASS = /(?:\ba\b|rdf:type)\s+<http:\/\/valuenet\/ontop\/([A-Za-z_]\w*)>/g;

function collect(text: string, pattern: RegExp): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(pattern)) found.add(`${match[1]!}#${match[2]!}`);
  return found;
}

function collectClasses(text: string, pattern: RegExp): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(pattern)) found.add(match[1]!);
  return found;
}

/**
 * Levenshtein distance, bounded.
 *
 * Bounded because the only use is "is there a term close enough to be worth naming", and the answer is
 * no for every pair whose distance exceeds `limit` — computing the full table to find that out is work
 * with no reader. The band keeps the cost linear in the limit rather than quadratic in the lengths.
 */
export function distance(left: string, right: string, limit: number): number {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    let least = row;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      const value = Math.min(
        (previous[column] as number) + 1,
        (current[column - 1] as number) + 1,
        (previous[column - 1] as number) + cost,
      );
      current.push(value);
      if (value < least) least = value;
    }
    previous = current;
    if (least > limit) return limit + 1;
  }
  return previous[right.length] as number;
}

/** The nearest held term, or `undefined` when nothing is close enough to be a spelling of it. */
export function nearest(written: string, held: readonly string[]): string | undefined {
  // A suggestion is a hypothesis about a typo, so it has to be short: three edits, and no more than a
  // third of the term, which keeps `players#first_name` from suggesting `players#first_names`' cousin
  // three tables away. Ties are broken by name so two runs of the same repair send the same request.
  const limit = Math.min(3, Math.max(1, Math.floor(written.length / 3)));
  let best: string | undefined;
  let bestDistance = limit + 1;
  for (const candidate of [...held].sort()) {
    const value = distance(written, candidate, limit);
    if (value < bestDistance) {
      best = candidate;
      bestDistance = value;
    }
  }
  return best;
}

/** The terms a query writes that the ontology does not hold, in a stable order. */
export function checkQuery(query: string, ontology: Ontology): readonly Finding[] {
  // A graph with nothing in it is not a schema a query can be wrong about. `orchestra.ttl` in this
  // archive is zero bytes, so every term is absent and every answer on that graph would be flagged —
  // and repaired toward nothing, on a question whose gold already returns nothing. The guard is about
  // having nothing to compare against, not about being small: one class is enough to say another is
  // missing, and that case is still reported.
  if (ontology.classes.length === 0 && ontology.properties.length === 0) return [];
  const properties = new Set(ontology.properties.map((property) => `${property.owner}#${property.name}`));
  const classes = new Set(ontology.classes.map((entry) => entry.name));
  const findings: Finding[] = [];
  const predicates = new Set([...collect(query, PREFIXED_PROPERTY), ...collect(query, IRIS)]);
  for (const written of [...predicates].sort()) {
    if (properties.has(written)) continue;
    const suggestion = nearest(written, [...properties]);
    findings.push({ kind: 'predicate', written, ...(suggestion === undefined ? {} : { suggestion }) });
  }
  const written = new Set([...collectClasses(query, PREFIXED_CLASS), ...collectClasses(query, IRI_CLASS)]);
  for (const name of [...written].sort()) {
    if (classes.has(name)) continue;
    const suggestion = nearest(name, [...classes]);
    findings.push({ kind: 'class', written: name, ...(suggestion === undefined ? {} : { suggestion }) });
  }
  return findings;
}

/**
 * The sentence a repair turn is given, or `undefined` when there is nothing to say.
 *
 * One sentence, at most three terms, and no gold: the turn is a correction, not an answer. When the
 * ontology has unparsed lines the sentence is withheld — a predicate missing from a half-read graph
 * may be the reader's gap, and repairing a correct query on that basis would make the arm worse while
 * looking like a mechanism that works.
 */
export function complaintOf(findings: readonly Finding[], ontology: Ontology): string | undefined {
  if (findings.length === 0) return undefined;
  if (ontology.unparsed > 0) return undefined;
  const named = findings.slice(0, 3).map((finding) => {
    const noun = finding.kind === 'predicate' ? 'predicate' : 'class';
    return finding.suggestion === undefined
      ? `\`${finding.written}\` is not a ${noun} in this graph`
      : `\`${finding.written}\` is not a ${noun} in this graph — it holds \`${finding.suggestion}\``;
  });
  const rest = findings.length - named.length;
  const tail = rest > 0 ? ` (and ${String(rest)} more)` : '';
  return `${named.join('; ')}${tail}. Write the query again using only the classes and properties named `
    + 'in the description above, and do not use any other name.';
}

/** What a whole board's answers say against the graphs they were written for. */
export interface ValidationReading {
  /** Answers that held a query. A refusal names nothing and is not counted as clean. */
  readonly answers: number;
  /** Answers naming at least one term their graph does not hold. */
  readonly flagged: number;
  /** Findings by kind, so a reader knows whether the model invents properties or classes. */
  readonly predicates: number;
  readonly classes: number;
  /** Graphs where the sentence was withheld because the ontology has lines the reader could not parse. */
  readonly withheld: readonly string[];
  /** Graphs with an empty ontology: nothing to validate against, and nothing flagged either. */
  readonly empty: readonly string[];
  /** The most-invented terms, with counts, for the one line a log has room for. */
  readonly examples: readonly string[];
}

/**
 * Check every answer against its graph's ontology, and separate what can be said from what cannot.
 *
 * This is the reading `arm.ts` prints after a run. It exists because the alternative was a probe: the
 * negative result — a schema check finds nothing on this archive that a repair could use — is worth
 * exactly as much as its reproducibility, and a sentence in a commit message is not reproducible.
 */
export function validateAnswers(
  rows: readonly { readonly db_id: string; readonly predicted_sparql: string }[],
  ontologies: ReadonlyMap<string, Ontology>,
): ValidationReading {
  let answers = 0;
  let flagged = 0;
  let predicates = 0;
  let classes = 0;
  const withheld = new Set<string>();
  const empty = new Set<string>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.predicted_sparql.trim() === '') continue;
    answers += 1;
    const key = row.db_id.toLowerCase();
    const ontology = ontologies.get(key);
    if (ontology === undefined) continue;
    if (ontology.classes.length === 0 && ontology.properties.length === 0) {
      empty.add(key);
      continue;
    }
    const findings = checkQuery(row.predicted_sparql, ontology);
    if (findings.length === 0) continue;
    flagged += 1;
    if (complaintOf(findings, ontology) === undefined) withheld.add(key);
    for (const finding of findings) {
      if (finding.kind === 'predicate') predicates += 1;
      else classes += 1;
      const name = `${finding.kind === 'predicate' ? '' : 'a '}${finding.written}`;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const ranked = [...counts].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  return {
    answers,
    flagged,
    predicates,
    classes,
    withheld: [...withheld].sort(),
    empty: [...empty].sort(),
    examples: ranked.slice(0, 3).map(([name, count]) => `${name} (${String(count)})`),
  };
}

/**
 * The validation as log lines.
 *
 * Two lines, and the second is the one that matters: a count of flagged answers with no statement about
 * where they are would read as "the model invents vocabulary", when every one of them is on a graph
 * whose schema could not be read. The sentence says which, because that is the difference between a
 * defect and an unreadable file.
 */
export function describeValidation(reading: ValidationReading): readonly string[] {
  const lines = [
    `validate: ${String(reading.flagged)} of ${String(reading.answers)} answers name a term their graph `
      + `does not hold (${String(reading.predicates)} predicates, ${String(reading.classes)} classes)`
      + `${reading.examples.length === 0 ? '' : ` — ${reading.examples.join(', ')}`}`,
  ];
  const notes: string[] = [];
  if (reading.withheld.length > 0) {
    notes.push(`withheld on ${reading.withheld.join(', ')}: the ontology is a fragment`);
  }
  if (reading.empty.length > 0) {
    notes.push(`${reading.empty.join(', ')} holds no triples, so there is nothing to validate against`);
  }
  if (notes.length > 0) lines.push(`validate: ${notes.join('; ')}`);
  return lines;
}
