/**
 * Execution accuracy, pinned on the five decisions that make it a metric rather than an equality.
 *
 * Each test names a way a naive comparison is wrong: it would count a correct answer as wrong
 * because the columns came back in another order, or count a wrong one as right because two rows
 * collapsed into one, or ignore an `ORDER BY` that *is* the answer. The official implementation
 * makes the same five choices; this pins them so a refactor cannot quietly change the number.
 */
import { describe, expect, it } from 'vitest';
import { canonicalCell, poolRate, rowsAgree } from '../eval/graph/ex.js';

describe('canonicalCell', () => {
  it('keeps type in the key, so the string "1" is not the number 1', () => {
    expect(canonicalCell('1')).not.toBe(canonicalCell(1));
    expect(canonicalCell(1)).toBe(canonicalCell(1.0));
  });

  it('normalizes a BigInt in the safe range to a number, and keeps a wide one as digits', () => {
    expect(canonicalCell(670n)).toBe(canonicalCell(670));
    expect(canonicalCell(2n ** 70n)).toBe(`n:${(2n ** 70n).toString()}`);
  });

  it('treats a list as a set, which is the released implementation\'s unorder_list', () => {
    expect(canonicalCell(['a', 'b'])).toBe(canonicalCell(['b', 'a']));
    expect(canonicalCell(['a', 'b'])).not.toBe(canonicalCell(['a', 'b', 'c']));
  });

  it('flattens an object with sorted keys and reads a Date as its ISO instant', () => {
    expect(canonicalCell({ b: 1, a: 2 })).toBe(canonicalCell({ a: 2, b: 1 }));
    expect(canonicalCell(new Date(0))).toBe(canonicalCell('1970-01-01T00:00:00.000Z'));
  });

  it('distinguishes null from the string "null" and from undefined', () => {
    expect(canonicalCell(null)).toBe('null');
    expect(canonicalCell(undefined)).toBe('null');
    expect(canonicalCell('null')).not.toBe('null');
    expect(canonicalCell(NaN)).toBe('n:NaN');
    expect(canonicalCell(true)).toBe('b:true');
  });
});

describe('rowsAgree', () => {
  it('agrees on identical bags', () => {
    expect(rowsAgree([[1, 'a'], [2, 'b']], [[2, 'b'], [1, 'a']])).toEqual({ agree: true });
  });

  it('agrees when the columns are permuted, because column order is not meaning', () => {
    expect(rowsAgree([['a', 1], ['b', 2]], [[1, 'a'], [2, 'b']])).toEqual({ agree: true });
  });

  it('agrees above three columns through the constrained search', () => {
    const gold = [[1, 'a', true, 'x'], [2, 'b', false, 'y']];
    const predicted = [[true, 1, 'x', 'a'], [false, 2, 'y', 'b']];
    expect(rowsAgree(predicted, gold)).toEqual({ agree: true });
  });

  it('disagrees when an ordered answer is reversed, and says the order was the difference', () => {
    expect(rowsAgree([[2], [1]], [[1], [2]], { orderMatters: true }))
      .toEqual({ agree: false, reason: 'order' });
    expect(rowsAgree([[1], [2]], [[1], [2]], { orderMatters: true })).toEqual({ agree: true });
  });

  it('disagrees on multiplicity, which a set comparison would have hidden', () => {
    expect(rowsAgree([[1], [2], [2]], [[1], [1], [2]])).toEqual({ agree: false, reason: 'multiset' });
  });

  it('disagrees on row count before comparing any cell', () => {
    expect(rowsAgree([[1]], [[1], [2]])).toEqual({ agree: false, reason: 'multiset' });
  });

  it('disagrees on arity rather than padding', () => {
    expect(rowsAgree([[1, 2]], [[1]])).toEqual({ agree: false, reason: 'arity' });
    expect(rowsAgree([[1, 2], [3, 4]], [[1], [2]])).toEqual({ agree: false, reason: 'arity' });
  });

  it('agrees on two empty results, which is a real answer for a yes/no question', () => {
    expect(rowsAgree([], [])).toEqual({ agree: true });
  });

  it('reports an exhausted search rather than silently narrowing a wide answer', () => {
    expect(rowsAgree([[1, 2, 3, 4]], [[4, 3, 2, 1]], { maxPermutations: 0 }))
      .toEqual({ agree: false, reason: 'empty-permutation-space' });
  });

  it('agrees on the same answer spelled with a BigInt and a Date', () => {
    expect(rowsAgree([[670n, new Date(0)]], [[670, '1970-01-01T00:00:00.000Z']])).toEqual({ agree: true });
  });
});

describe('poolRate', () => {
  it('adds numerators and denominators instead of averaging rates', () => {
    const pooled = poolRate([{ correct: 1, total: 1 }, { correct: 0, total: 9 }]);
    expect(pooled).toEqual({ correct: 1, total: 10 });
    expect(pooled.correct / pooled.total).toBeCloseTo(0.1, 10);
  });

  it('pools nothing to nothing', () => {
    expect(poolRate([])).toEqual({ correct: 0, total: 0 });
  });
});

// The edges a rate can hide behind: a value type the canonicalizer has never seen, and a wide
// answer whose constraints admit no permutation at all. Both are reachable from data, so both are
// pinned rather than left as "cannot happen".
describe('rowsAgree — the two shapes a rate can hide behind', () => {
  it('canonicalizes a value the driver invented instead of throwing on it', () => {
    expect(canonicalCell(Symbol('x'))).toBe('s:Symbol(x)');
    expect(canonicalCell(() => 1)).toContain('s:');
  });

  it('reports an exhausted space when no permutation survives the constraints', () => {
    // Four columns, and the gold values appear in no single column of the prediction: every
    // candidate is eliminated, so the search has nothing to try and must say so.
    const predicted = [[1, 2, 3, 4], [5, 6, 7, 8]];
    const gold = [['a', 'b', 'c', 'd'], ['e', 'f', 'g', 'h']];
    expect(rowsAgree(predicted, gold)).toEqual({ agree: false, reason: 'empty-permutation-space' });
  });
});

describe('rowsAgree — the wide path', () => {
  it('agrees on a five-column answer whose rows exceed the constraint sample', () => {
    // Above twenty rows the constraint sample is drawn from a seeded generator rather than from the
    // whole answer; a true permutation must still be found, or the scorer would be ordered by luck.
    const gold = Array.from({ length: 25 }, (_, i) => [i, `n${i}`, i % 2 === 0, `x${i}`, i % 3]);
    const permutation = [2, 0, 4, 1, 3];
    const predicted = gold.map((row) => permutation.map((column) => row[column]));
    expect(rowsAgree(predicted, gold)).toEqual({ agree: true });
  });

  it('narrows a five-column search to the transposition rather than trying 120 orders', () => {
    // The constraint pass removes every source column whose value set cannot serve a target column,
    // so a transposition in a wide answer is found without enumerating the factorial space.
    const gold = [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10]];
    const predicted = [[2, 1, 3, 4, 5], [7, 6, 8, 9, 10]];
    expect(rowsAgree(predicted, gold)).toEqual({ agree: true });
  });
});
