/**
 * Whether the corpus and the archive are about the same vocabulary.
 *
 * ## The number that explains the reference row
 *
 * The published archive and the published corpus do not always name the same predicate. `flight_2`
 * is the clearest case: the graph holds `flights#join-airline` — the inverse direction of the
 * foreign key — while twenty-six of the eighty gold queries write `airlines#ref-uid`. A gold query
 * that asks for a predicate the graph does not have returns nothing, and a blank answer is what an
 * execution comparison calls equal to another blank answer. So the reference row is inflated by
 * questions that were unanswerable before any model was called.
 *
 * Counting that is a static reading: it needs the query text and the graph text, not an engine, so
 * it costs a regex over each graph and cannot be wrong in the way a query can. That is also why it
 * is read before the statement runs — a graph that will not parse, or a gold stopped by the budget,
 * still has a vocabulary, and the pair still belongs in the count.
 *
 * ## What it does not claim
 *
 * A pair that uses no absent predicate can still return nothing — a filter whose literal is written
 * differently, a country code in another case. The count is a floor on the mismatch, not a cause.
 * The other direction is exact: if a predicate is absent, the pattern cannot match.
 *
 * A pair whose graph text is not on disk is neither: there is nothing to compare against, so it is
 * counted as unjudged, and the reading says how many. Folding those into either column would be a
 * claim about a file that was never read.
 */

/** The first 992 queries write `:singer\#name`: a prefix, a table, an escaped `#`, a property. */
const USED = /:([A-Za-z_][\w]*)\\\\?#([A-Za-z_][\w-]*)/g;

/** The archive writes the same thing as a full IRI. */
const HELD = /<http:\/\/valuenet\/ontop\/([A-Za-z_][\w]*)#([A-Za-z_][\w-]*)>/g;

/** `table#property`, the only part of a predicate either side spells the same way. */
function collect(text: string, pattern: RegExp): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(pattern)) found.add(`${match[1]!}#${match[2]!}`);
  return found;
}

/** The predicates a gold query asks for. */
export function predicatesUsed(query: string): Set<string> {
  return collect(query, USED);
}

/** The predicates a graph holds. */
export function predicatesHeld(graphText: string): Set<string> {
  return collect(graphText, HELD);
}

/** The predicates a query asks for that the graph does not hold, sorted so a log line is stable. */
export function absentPredicates(query: string, held: Set<string>): string[] {
  return [...predicatesUsed(query)].filter((predicate) => !held.has(predicate)).sort();
}

/** What the whole board says about the pair of archives. */
export interface Conformance {
  /** Pairs whose gold query names at least one predicate the graph does not hold. */
  readonly pairsUsingAbsent: number;
  /** Of those, the ones whose gold returned nothing: the questions that could not be answered. */
  readonly blankGoldsUsingAbsent: number;
  /** The predicates named most often and missing, for the log line that gives one example. */
  readonly examples: readonly string[];
  /** Pairs whose graph text was not on disk: neither conforming nor absent, and not counted as either. */
  readonly unjudged: number;
}

/** An accumulator, so a graph's text is read for the group that needs it and then dropped. */
export class ConformanceTally {
  #pairs = 0;
  #blanks = 0;
  #unjudged = 0;
  readonly #examples = new Map<string, number>();

  /** One pair: whether its gold names an absent predicate, and whether that gold returned nothing. */
  add(absent: readonly string[], blank: boolean): void {
    if (absent.length === 0) return;
    this.#pairs += 1;
    if (blank) this.#blanks += 1;
    for (const predicate of absent) this.#examples.set(predicate, (this.#examples.get(predicate) ?? 0) + 1);
  }

  /** Pairs that cannot be judged, because the graph they name left no text on disk. */
  skip(count: number): void {
    this.#unjudged += count;
  }

  reading(): Conformance {
    const ranked = [...this.#examples].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
    return {
      pairsUsingAbsent: this.#pairs,
      blankGoldsUsingAbsent: this.#blanks,
      examples: ranked.slice(0, 5).map(([predicate, count]) => `${predicate} (${String(count)})`),
      unjudged: this.#unjudged,
    };
  }
}
