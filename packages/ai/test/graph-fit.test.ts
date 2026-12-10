import { describe, expect, it } from 'vitest';
import { fitInColumn, indexColumn, signatureOf, wordsOf } from '../src/graph-fit.js';
import type { ColumnIndex, ColumnWord } from '../src/graph-fit.js';

/**
 * The scan this index replaces, written out in full.
 *
 * The fit is defined as "the only value in this column whose content words differ from the
 * literal's by at most one, and that word is the label's or the column's convention". The indexed
 * search is allowed to be faster than that definition and not cleverer than it, so the definition
 * sits here twice: once as the product's index, once as the reference every generated case is
 * checked against. If the two ever disagree, the index missed a neighbour and the cheap path is
 * answering a different question than the expensive one.
 */
function referenceFit(values: readonly ColumnWord[], literal: string, label: string): string | undefined {
  const wanted = new Set(wordsOf(literal));
  if (wanted.size === 0) return undefined;
  const labelWords = new Set(wordsOf(label));
  const counts = new Map<string, number>();
  for (const entry of values) for (const word of entry.words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const convention = new Set([...counts].filter(([, count]) => count >= 2 && count * 2 >= values.length).map(([word]) => word));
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

/** A column, built the way `columnValues` builds one: unique values, content words per value. */
function column(values: readonly string[]): readonly ColumnWord[] {
  return [...new Set(values)].map((value) => ({ value, words: new Set(wordsOf(value)) }));
}

/** A deterministic generator, because a property test that cannot be replayed is a rumour. */
function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

const VOCABULARY = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa'];
const LABELS = ['Squad', 'Player', 'River', 'FictionalUniverse'];

describe('indexColumn — the column arranged by its values\' word sets', () => {
  it('answers exactly what a scan of the same column answers, over generated columns and literals', () => {
    const next = stream(0x5eed_1234);
    let compared = 0;
    for (let round = 0; round < 120; round += 1) {
      const size = 1 + Math.floor(next() * 12);
      const values: string[] = [];
      for (let index = 0; index < size; index += 1) {
        const words = 1 + Math.floor(next() * 3);
        const picked: string[] = [];
        for (let word = 0; word < words; word += 1) picked.push(VOCABULARY[Math.floor(next() * VOCABULARY.length)] as string);
        values.push(picked.join(' '));
      }
      const held = column(values);
      const index = indexColumn(held);
      const label = LABELS[Math.floor(next() * LABELS.length)] as string;
      for (let query = 0; query < 6; query += 1) {
        const wanted = 1 + Math.floor(next() * 3);
        const literal: string[] = [];
        for (let word = 0; word < wanted; word += 1) literal.push(VOCABULARY[Math.floor(next() * VOCABULARY.length)] as string);
        const text = literal.join(' ');
        expect(fitInColumn(index, text, label), `${text} in ${label} over [${values.join(' | ')}]`).toBe(
          referenceFit(held, text, label),
        );
        compared += 1;
      }
    }
    // The generator is only worth its seed if it actually produced both outcomes.
    expect(compared).toBe(720);
  });

  it('finds a value that adds a word, and a literal that adds one, from the same table', () => {
    // Both directions of the symmetric difference, and neither is a special case in the table: the
    // value that adds `universe` was written down under `journey the west` when the column was
    // indexed, and the literal that adds `river` is looked up under `natara`.
    const held = column(['Journey to the West universe', 'The Simpsons universe', 'Natara']);
    const index = indexColumn(held);
    expect(fitInColumn(index, 'Journey to the West', 'FictionalUniverse')).toBe('Journey to the West universe');
    expect(fitInColumn(index, 'Natara River', 'River')).toBe('Natara');
  });

  it('reads the literal\'s neighbours rather than the column, on a column of twenty thousand names', () => {
    // The property that makes the index worth having, stated as a count rather than as a clock: the
    // buckets the literal names hold a handful of values, whatever the column\'s size. A timing
    // assertion would be a statement about the machine; this one is a statement about the algorithm.
    const values: string[] = [];
    for (let index = 0; index < 20_000; index += 1) values.push(`Kestrel${index} Okada${index}`);
    const index = indexColumn(column(values));
    const wanted = new Set(wordsOf('Kestrel1234 Okada1234 River'));
    const reached = [signatureOf(wanted), ...[...wanted].map((word) => signatureOf([...wanted].filter((other) => other !== word)))].map(
      (key) => index.neighbours.get(key)?.length ?? 0,
    );
    expect(reached.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(8);
    // `River` is the label, so the word the literal adds is the label's — the one licence the fit
    // has for calling a shorter value the same entity.
    expect(fitInColumn(index, 'Kestrel1234 Okada1234 River', 'River')).toBe('Kestrel1234 Okada1234');
  });

  it('degrades to the bucket, and is still right, where every value is one word from every other', () => {
    // The bound of the approach, stated so nobody discovers it in a dispatch: a column whose values
    // all share a skeleton (`Squad <n> towers`) puts all of them in one bucket when the number is
    // taken out, so the search reads that bucket. It is the same work as the scan for that column
    // and no worse, and the answer is unchanged — but it is why the index is a floor on cost and not
    // a promise about it. Released name columns are two-word names, so their buckets hold one value.
    const values: string[] = [];
    for (let index = 0; index < 5_000; index += 1) values.push(`Squad ${index} towers`);
    const index = indexColumn(column(values));
    const wanted = new Set(wordsOf('Squad 1234 tower'));
    const skeleton = signatureOf([...wanted].filter((word) => word !== '1234'));
    expect(index.neighbours.get(skeleton)?.length).toBe(5_000);
    expect(fitInColumn(index, 'Squad 1234 tower', 'Team')).toBe('Squad 1234 towers');
    expect(fitInColumn(index, 'Squad 4321 tower', 'Team')).toBe('Squad 4321 towers');
  });

  it('does not let an order of insertion decide an answer', () => {
    const values = ['action film', 'drama film', 'comedy film', 'action series'];
    const forwards = indexColumn(column(values));
    const backwards = indexColumn(column([...values].reverse()));
    for (const literal of ['action', 'drama', 'comedy', 'action film', 'horror']) {
      expect(fitInColumn(forwards, literal, 'Work')).toBe(fitInColumn(backwards, literal, 'Work'));
    }
  });

  it('refuses a word that is neither the label\'s nor the column\'s', () => {
    const index = indexColumn(column(['action film', 'drama film', 'comedy film']));
    expect(fitInColumn(index, 'action pie', 'Work')).toBeUndefined();
  });

  it('refuses two neighbours, because the column then has two answers', () => {
    const index = indexColumn(column(['action film', 'action series', 'drama film', 'drama series']));
    expect(fitInColumn(index, 'action', 'Work')).toBeUndefined();
  });

  it('refuses a literal that shares no word with any value, including one whose words are all stop words', () => {
    // `The` is a value whose content words are the empty set. The empty set is one word away from a
    // one-word literal by the arithmetic, so the index has to be asked and the predicate has to
    // refuse: nothing about `The` makes `horror` a spelling of it.
    const index = indexColumn(column(['The', 'action film']));
    expect(fitInColumn(index, 'horror', 'Work')).toBeUndefined();
    expect(fitInColumn(index, 'the', 'Work')).toBeUndefined();
  });

  it('answers nothing without a column, which is what a capped column means', () => {
    expect(fitInColumn(undefined, 'action', 'Work')).toBeUndefined();
  });

  it('indexes the column\'s convention once, and the convention is what most of the column says', () => {
    const even: ColumnIndex = indexColumn(column(['action film', 'drama film', 'comedy film', 'horror series']));
    expect([...even.convention].sort()).toEqual(['film']);
    // Half of four is two, so `film` sits on the floor of the rule rather than above it; `series`
    // is carried by one value and is not a convention, which is what keeps a unique name from
    // absorbing anything one word away from it.
    expect(even.convention.has('series')).toBe(false);
  });
});
