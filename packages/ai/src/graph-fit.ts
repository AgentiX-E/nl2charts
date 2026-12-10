/**
 * What a column holds, arranged so a question can name one value instead of reading the column.
 *
 * The fit asks "which of this column's values is one content word away from this literal". A scan
 * answers it by comparing the literal with every value, which is fine while a column is a few
 * hundred rows and wrong once it is not: `politics` holds 522,054 distinct names in one column, and
 * a 390-question shard asks that column often enough that the arm spent forty minutes and then had
 * to be stopped. The set of answers does not depend on how the question is asked; only the number
 * of comparisons does.
 *
 * So each column is written down once, keyed by its values' word sets with one word removed. A
 * literal then names at most |words|+1 buckets, and both directions of the symmetric difference
 * fall out of the same table: a value that *adds* a word sits under the key its own subtraction
 * produces, and a literal that adds a word is looked up under the key its own subtraction produces.
 * Nothing can differ by one word without one of those two keys matching, which is why this is an
 * index rather than a filter that might miss.
 *
 * The buckets are candidates, not answers: every hit is put back through the predicate, so a value
 * that lands in a bucket for a reason other than the one being asked about (a hash of words is not
 * involved, but an empty word set is one word away from any one-word literal) is refused by the
 * same sentence that refused it when the column was scanned.
 */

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
export function wordsOf(text: string): readonly string[] {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  const words: string[] = [];
  for (const word of spaced.split(/[^a-z0-9]+/)) {
    if (word === '' || STOP_WORDS.has(word)) continue;
    words.push(word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
  }
  return words;
}

/** One value in a column, with the words it is made of counted once rather than once per row. */
export interface ColumnWord {
  readonly value: string;
  readonly words: ReadonlySet<string>;
}

/**
 * A column, arranged twice: by the words most of it says, and by word sets missing one word.
 *
 * `convention` is the second half of the fit's licence — a word that most of the column carries is
 * a fact about how this store spells things, and it is computed here rather than per question
 * because it is a property of the column and not of the literal.
 */
export interface ColumnIndex {
  /** Words carried by at least two values and by half of them, sorted for a stable reading. */
  readonly convention: ReadonlySet<string>;
  /** A word set, minus one word, written as a key: the values that hold exactly those words. */
  readonly neighbours: ReadonlyMap<string, readonly ColumnWord[]>;
}

/** The separator cannot occur inside a word: `wordsOf` splits on everything that is not `[a-z0-9]`. */
const SEPARATOR = '\u0001';

/** A word set's identity, order-independent because two sets that differ only in order are one set. */
export function signatureOf(words: Iterable<string>): string {
  return [...words].sort().join(SEPARATOR);
}

/** The keys a set of words occupies: itself, and itself with each word taken out. */
function keysOf(words: ReadonlySet<string>): readonly string[] {
  const sorted = [...words].sort();
  const keys = [sorted.join(SEPARATOR)];
  for (let index = 0; index < sorted.length; index += 1) {
    keys.push([...sorted.slice(0, index), ...sorted.slice(index + 1)].join(SEPARATOR));
  }
  return keys;
}

/**
 * The column as a table keyed by word sets.
 *
 * One pass over the values; one key per value plus one per word it carries. A column of names
 * averages two or three words, so the table is a small multiple of the column and is built once per
 * snapshot — the caller caches it beside the values it describes.
 */
export function indexColumn(values: readonly ColumnWord[]): ColumnIndex {
  const neighbours = new Map<string, ColumnWord[]>();
  const counts = new Map<string, number>();
  for (const entry of values) {
    for (const word of entry.words) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const key of keysOf(entry.words)) {
      const bucket = neighbours.get(key);
      if (bucket === undefined) neighbours.set(key, [entry]);
      else bucket.push(entry);
    }
  }
  const convention = new Set<string>();
  for (const [word, count] of counts) if (count >= 2 && count * 2 >= values.length) convention.add(word);
  return { convention, neighbours };
}

/**
 * Whether two word sets differ by at most one word, and that word is one the column may add.
 *
 * Symmetric difference, so the rule reads the same in both directions: the two released corpora
 * contain both `'Journey to the West'` for a stored `'Journey to the West universe'` and
 * `'Natara River'` for a stored `'Natara'`, and neither direction is more a mistake than the other.
 * An empty difference passes too — the same words in another punctuation are the same name — and
 * the caller only reaches this after the fold failed, so a respelling is never reported as a fit.
 *
 * The word that differs must be the label's (`FictionalUniverse` → `universe`) or the column's
 * (`Genre` → `film`). That clause is the whole reason a column of unique names cannot absorb an
 * arbitrary literal: `pie` carried by one value out of two is not a convention, it is a coincidence.
 */
function oneWordApart(
  wanted: ReadonlySet<string>,
  held: ReadonlySet<string>,
  labelWords: ReadonlySet<string>,
  convention: ReadonlySet<string>,
): boolean {
  const difference = [...wanted].filter((word) => !held.has(word));
  const added = [...held].filter((word) => !wanted.has(word));
  // One comparison rather than two. A separate "difference of two" guard would be unreachable: the
  // table only ever hands over values whose key is the literal's word set or that set minus a word,
  // so a candidate with two words the literal lacks would also have two words in the sum below.
  if (difference.length + added.length > 1) return false;
  const word = difference[0] ?? added[0];
  return word === undefined || labelWords.has(word) || convention.has(word);
}

/**
 * The value a literal is one word away from, or `undefined` when the column has no single answer.
 *
 * `undefined` for the column as well as for the answer: a capped column means "a value missing from
 * here may simply not have been read", and the fit is a claim about what this column holds, so it
 * may only be made where the column was read whole.
 */
export function fitInColumn(index: ColumnIndex | undefined, literal: string, label: string): string | undefined {
  if (index === undefined) return undefined;
  const wanted = new Set(wordsOf(literal));
  if (wanted.size === 0) return undefined;
  const labelWords = new Set(wordsOf(label));
  const candidates = new Set<string>();
  for (const key of keysOf(wanted)) {
    for (const entry of index.neighbours.get(key) ?? []) {
      if (!oneWordApart(wanted, entry.words, labelWords, index.convention)) continue;
      candidates.add(entry.value);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}
