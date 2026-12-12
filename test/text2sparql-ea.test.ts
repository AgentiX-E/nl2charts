/**
 * Execution accuracy: the definition every row of the Text2Sparql board is quoted against.
 *
 * The three decisions being tested are the three ways a comparison like this can be wrong, and
 * each of them has a public failure in this repository's history: a gold query that returns the
 * right films in a different order was counted wrong by an `ORDER BY`-sensitive comparison; a query
 * without `DISTINCT` where the gold had one was counted right by a set comparison; and a `COUNT`
 * rendered `3.0` by one engine and `3` by another was counted wrong by a text comparison.
 */
import { describe, expect, it } from 'vitest';
import {
  accuracyOf,
  canonical,
  cellsAgree,
  diagnose,
  formatTally,
  keyOf,
  sameResult,
  tallyOf,
  tuplesOf,
} from '../eval/text2sparql/ea.js';
import type { Scored, TabularResult } from '../eval/text2sparql/ea.js';

function result(columns: readonly string[], ...rows: readonly (readonly unknown[])[]): TabularResult {
  return { columns, rows: rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index]]))) };
}

describe('canonical', () => {
  it('writes a number one way, so a decimal and an integer that agree, agree', () => {
    expect(canonical('3.0')).toBe('3');
    expect(canonical('3')).toBe('3');
    expect(canonical('1e3')).toBe('1000');
    expect(canonical('-0')).toBe('0');
  });

  it('leaves an identifier that happens to be numeric-looking alone', () => {
    // `007` is how a code is written. Comparing it as seven is a false match that no reading would
    // ever surface, because both sides would be equally wrong.
    expect(canonical('007')).toBe('007');
    expect(canonical('01')).toBe('01');
  });

  it('leaves text, IRIs and the unbound marker alone', () => {
    expect(canonical('Kaloyan')).toBe('Kaloyan');
    expect(canonical('http://valuenet/ontop/singer')).toBe('http://valuenet/ontop/singer');
    expect(canonical('')).toBe('');
  });

  it('leaves a number too large to survive a double alone', () => {
    const huge = '9007199254740993';
    expect(canonical(huge)).toBe(huge);
  });

  it('agrees through the same function it compares with', () => {
    expect(cellsAgree('3.0', '3')).toBe(true);
    expect(cellsAgree('3.0', '3.1')).toBe(false);
    expect(cellsAgree('007', '7')).toBe(false);
  });
});

describe('tuplesOf', () => {
  it('reads a row in the order the columns name', () => {
    expect(tuplesOf(result(['b', 'a'], [2, 1]))).toEqual([['2', '1']]);
  });

  it('tells an unbound column from an empty one', () => {
    // `OPTIONAL` leaving a column unbound is a fact about the answer, and rendering it as `''`
    // would make it identical to a column whose value is the empty string.
    const unbound = tuplesOf({ columns: ['a', 'b'], rows: [{ a: 'x' }] });
    const empty = tuplesOf({ columns: ['a', 'b'], rows: [{ a: 'x', b: '' }] });
    expect(unbound).not.toEqual(empty);
  });

  it('renders a numeric cell the way the engine would', () => {
    expect(tuplesOf({ columns: ['n'], rows: [{ n: 3 }] })).toEqual([['3']]);
    expect(tuplesOf({ columns: ['n'], rows: [{ n: null }] })).toEqual([['\u0000unbound']]);
  });

  it('keeps an object cell as its JSON, which cannot collide with a lexical form', () => {
    expect(tuplesOf({ columns: ['o'], rows: [{ o: { a: 1 } }] })).toEqual([['{"a":1}']]);
  });
});

describe('keyOf', () => {
  it('joins cells with a character no lexical form contains', () => {
    expect(keyOf(['a', 'b'])).toBe('a\u0001b');
  });
});

describe('sameResult', () => {
  it('ignores the order rows arrive in, because an answer is not a sequence', () => {
    expect(sameResult(result(['n'], ['a'], ['b']), result(['n'], ['b'], ['a']))).toBe(true);
  });

  it('counts a duplicate row, so a missing DISTINCT is a different answer', () => {
    expect(sameResult(result(['n'], ['a'], ['a']), result(['n'], ['a'], ['b']))).toBe(false);
    expect(sameResult(result(['n'], ['a']), result(['n'], ['a'], ['a']))).toBe(false);
  });

  it('refuses a different arity rather than truncating to the shorter one', () => {
    expect(sameResult(result(['a', 'b'], [1, 2]), result(['a'], [1]))).toBe(false);
  });

  it('compares a number by value across its two spellings', () => {
    expect(sameResult(result(['n'], ['3.0']), result(['n'], ['3']))).toBe(true);
  });

  it('compares text exactly', () => {
    expect(sameResult(result(['n'], ['Kaloyan']), result(['n'], ['kaloyan']))).toBe(false);
  });

  it('treats two empty results as the same answer', () => {
    expect(sameResult(result(['n']), result(['n']))).toBe(true);
  });

  it('does not let a rendering tie decide a multiset difference', () => {
    // Sorted as text, `1,10` and `10,1` render the same; as tuples they are two different answers,
    // and the cell separator is what keeps them apart.
    expect(sameResult(result(['a', 'b'], [1], [10]), result(['a', 'b'], [10], [1]))).toBe(true);
    expect(sameResult(result(['a', 'b'], [1, 0], [10]), result(['a', 'b'], [1], [0, 10]))).toBe(false);
  });
});

describe('a projection written in another order', () => {
  it('names the order rather than forgiving it, because the board it quotes is positional', () => {
    // The gold is generated from SQL, so its projection order is the SQL SELECT's: aggregate first,
    // grouping key last. A model that writes the key first returns the same table and is scored
    // wrong — 41 of the 1,034 answers on this board are exactly this, and the number is worth
    // knowing without changing the comparison the published rows were read by.
    const gold = result(['m', 'type'], ['13.4', 'dog'], ['12', 'cat']);
    const answer = result(['pettype', 'maxweight'], ['dog', '13.4'], ['cat', '12']);
    expect(diagnose(gold, answer)).toEqual({ kind: 'reordered', columns: 2, order: [1, 0] });
    expect(sameResult(gold, answer)).toBe(false);
  });

  it('finds the one permutation that works out of six', () => {
    const gold = result(['a', 'b', 'c'], [1, 2, 3]);
    const answer = result(['x', 'y', 'z'], [3, 1, 2]);
    expect(diagnose(gold, answer)).toEqual({ kind: 'reordered', columns: 3, order: [1, 2, 0] });
  });

  it('does not call a different set of rows a reordering, however the columns are permuted', () => {
    // Only one of the two rows is transposed: no single order of the columns repairs both, which is
    // the difference between a projection written oddly and two rows written by different plans.
    const gold = result(['a', 'b'], [1, 2], [3, 4]);
    const answer = result(['x', 'y'], [2, 1], [3, 4]);
    expect(diagnose(gold, answer)).toMatchObject({ kind: 'values', shared: 1 });
  });

  it('stops at five columns, because past that a different order is a different plan', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'];
    const gold = result(six, [1, 2, 3, 4, 5, 6]);
    const answer = result(six, [6, 5, 4, 3, 2, 1]);
    expect(diagnose(gold, answer).kind).not.toBe('reordered');
    // Five is still tried, and one column has nothing to permute.
    const five = ['a', 'b', 'c', 'd', 'e'];
    expect(diagnose(result(five, [1, 2, 3, 4, 5]), result(five, [5, 4, 3, 2, 1]))).toMatchObject({ kind: 'reordered' });
    expect(diagnose(result(['a'], [1]), result(['a'], [2])).kind).toBe('values');
  });

  it('reuses the permutation table, because a board asks this of every unequal pair', () => {
    // The cache is not an optimisation a reader can see, so it is asserted by asking twice and
    // getting the same answer: a table that was rebuilt per call would be correct and slow, and a
    // table that was shared but keyed by the wrong width would be fast and wrong.
    const first = diagnose(result(['a', 'b'], [1, 2]), result(['x', 'y'], [2, 1]));
    const second = diagnose(result(['a', 'b'], [3, 4]), result(['x', 'y'], [4, 3]));
    expect(first).toEqual({ kind: 'reordered', columns: 2, order: [1, 0] });
    expect(second).toEqual(first);
  });

  it('keeps the duplicate diagnosis ahead of nothing, and behind a real reordering', () => {
    // Same support, one row repeated, and the columns in another order: the reordering is the
    // smaller statement about what is wrong, and the duplicate is what remains once it is read.
    const gold = result(['a', 'b'], [1, 2], [1, 2]);
    const answer = result(['x', 'y'], [2, 1]);
    expect(diagnose(gold, answer)).toMatchObject({ kind: 'row-count' });
  });
});

describe('the tally', () => {
  const pair = (index: number) => ({ kg: 'g', question: `q${String(index)}`, index });

  it('counts each bucket separately, because unread is not wrong', () => {
    const scored: Scored[] = [
      { pair: pair(1), verdict: { kind: 'correct' } },
      { pair: pair(2), verdict: { kind: 'wrong', why: 'differs' } },
      { pair: pair(3), verdict: { kind: 'unread', why: 'the graph is not on disk' } },
    ];
    expect(tallyOf(scored)).toEqual({ correct: 1, wrong: 1, unread: 1, total: 3 });
  });

  it('divides by the questions asked, not by the questions that ran', () => {
    // The gap between the two denominators is the cost of a missing archive, and hiding it is how a
    // board read over seventeen graphs becomes a number about twenty.
    expect(accuracyOf({ correct: 3, wrong: 1, unread: 6, total: 10 })).toBeCloseTo(0.3, 6);
  });

  it('has no accuracy for no pairs', () => {
    expect(accuracyOf({ correct: 0, wrong: 0, unread: 0, total: 0 })).toBe(0);
  });

  it('prints both denominators and says so when nothing could be read', () => {
    const line = formatTally('arm', { correct: 8, wrong: 2, unread: 10, total: 20 });
    expect(line).toContain('8 EA, 40.00% of 20');
    expect(line).toContain('80.00% of the 10 read');
    expect(formatTally('arm', { correct: 0, wrong: 0, unread: 4, total: 4 })).toContain('none of them read');
  });
});
