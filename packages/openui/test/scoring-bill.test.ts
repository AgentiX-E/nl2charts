import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { aaVerdict, exactSetMatch, f1AtK, mcnemarExact, pairedBootstrap } from '../src/scoring.js';
import { billHash, costOf, recomputeBill } from '../src/bill.js';

// A cross-check against the harness's own implementation of the same statistic: two
// implementations that agree on the same inputs are one definition with a witness.
import { mcnemarExact as harnessMcNemar } from '@agentix-e/nl2charts-devkit';

describe('exactSetMatch — row order and duplicates', () => {
  it('accepts the same rows in a different order', () => {
    expect(exactSetMatch([['a', 1], ['b', 2]], [['b', 2], ['a', 1]])).toBe(true);
  });

  it('rejects a different column order, because the columns mean different things', () => {
    expect(exactSetMatch([['a', 1]], [[1, 'a']])).toBe(false);
  });

  it('counts duplicates rather than collapsing them', () => {
    expect(exactSetMatch([['a'], ['a']], [['a'], ['a']])).toBe(true);
    expect(exactSetMatch([['a'], ['a']], [['a'], ['b']])).toBe(false);
  });

  it('rejects a different row count, even when every row matches', () => {
    expect(exactSetMatch([['a']], [['a'], ['a']])).toBe(false);
  });

  it('accepts two empty sets', () => {
    expect(exactSetMatch([], [])).toBe(true);
  });

  it('notices a surplus duplicate on the produced side', () => {
    expect(exactSetMatch([['a'], ['b']], [['a'], ['b'], ['b']])).toBe(false);
  });
});

describe('f1AtK — the prediction is truncated, never the answer key', () => {
  it('scores one hit in the top three against one expected row at 0.5', () => {
    expect(f1AtK([['x']], [['y'], ['x'], ['z'], ['w']], 3)).toBeCloseTo(0.5, 10);
  });

  it('scores zero when nothing matches', () => {
    expect(f1AtK([['x']], [['y'], ['z']], 3)).toBe(0);
  });

  it('scores zero for an empty expectation rather than dividing by zero', () => {
    expect(f1AtK([], [['x']], 3)).toBe(0);
  });

  it('scores zero for a k below one', () => {
    expect(f1AtK([['x']], [['x']], 0)).toBe(0);
  });
});

describe('mcnemarExact — the exact tail, and its agreement with the harness', () => {
  it('gives 2 / 2^11 when every disagreement went one way', () => {
    expect(mcnemarExact(0, 11)).toBeCloseTo(2 / 2 ** 11, 12);
  });

  it('gives 1 when the arms never disagreed', () => {
    expect(mcnemarExact(0, 0)).toBe(1);
  });

  it('never exceeds 1, however balanced the disagreements are', () => {
    expect(mcnemarExact(5, 5)).toBe(1);
  });

  it('agrees with the harness implementation on the same counts', () => {
    for (const [left, right] of [[0, 11], [3, 9], [7, 7], [2, 25]] as const) {
      expect(mcnemarExact(left, right)).toBeCloseTo(harnessMcNemar(left, right), 12);
    }
  });
});

describe('pairedBootstrap — the same seed, the same interval', () => {
  const pairs: readonly (readonly [number, number])[] = [
    [1, 0], [1, 0], [0, 1], [1, 1], [0, 0], [1, 0], [1, 0], [1, 0],
  ];

  it('is deterministic for a seed', () => {
    expect(pairedBootstrap(pairs, { seed: 11 })).toEqual(pairedBootstrap(pairs, { seed: 11 }));
  });

  it('moves the interval when the seed moves', () => {
    // Binary outcomes give an interval whose bounds are a handful of discrete values, so two seeds
    // can legitimately land on the same edge. Continuous deltas leave no such excuse.
    const continuous = Array.from({ length: 40 }, (_, index) => [(index % 7) / 7, (index % 5) / 5] as const);
    expect(pairedBootstrap(continuous, { seed: 11 }).low).not.toBe(pairedBootstrap(continuous, { seed: 12 }).low);
  });

  it('reports the observed delta and an interval around it', () => {
    const result = pairedBootstrap(pairs, { rounds: 500 });
    expect(result.delta).toBeCloseTo(0.5, 10);
    expect(result.low).toBeLessThanOrEqual(result.delta);
    expect(result.high).toBeGreaterThanOrEqual(result.delta);
    expect(result.rounds).toBe(500);
  });

  it('defaults to two thousand rounds', () => {
    expect(pairedBootstrap(pairs).rounds).toBe(2000);
  });

  it('returns zeroes for no pairs rather than a NaN', () => {
    expect(pairedBootstrap([])).toEqual({ delta: 0, low: 0, high: 0, rounds: 0 });
  });

  it('is one-sided when alpha is a half', () => {
    const twoSided = pairedBootstrap(pairs, { seed: 3, alpha: 0.5 });
    expect(twoSided.low).toBeLessThan(twoSided.high);
  });
});

describe('aaVerdict — three outcomes, and the middle one is the honest name', () => {
  it('says no measurable difference when the interval spans zero', () => {
    expect(aaVerdict({ low: -0.02, high: 0.03 })).toBe('no-measurable-difference');
  });

  it('says improved when the whole interval is above zero', () => {
    expect(aaVerdict({ low: 0.01, high: 0.05 })).toBe('improved');
  });

  it('says regressed when the whole interval is below zero', () => {
    expect(aaVerdict({ low: -0.05, high: -0.01 })).toBe('regressed');
  });
});

describe('bill — a total a second party can reach', () => {
  const TARIFFS = { 'model-a': { inputPerMTok: 0.27, outputPerMTok: 1.1 }, 'model-b': { inputPerMTok: 2, outputPerMTok: 8 } };

  it('prices a call from tokens per million', () => {
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 0 }, TARIFFS['model-a'])).toBeCloseTo(0.27, 10);
    expect(costOf({ inputTokens: 0, outputTokens: 1_000_000 }, TARIFFS['model-a'])).toBeCloseTo(1.1, 10);
  });

  it('recomputes a bill with no difference from the recorded total', () => {
    const records = [
      { caseId: 'c1', model: 'model-a', usage: { inputTokens: 1200, outputTokens: 400 } },
      { caseId: 'c2', model: 'model-b', usage: { inputTokens: 800, outputTokens: 200 } },
    ];
    const total = records.reduce((sum, record) => sum + costOf(record.usage, TARIFFS[record.model as keyof typeof TARIFFS]), 0);
    const bill = recomputeBill(records, TARIFFS, total);
    expect(bill.diff).toBeCloseTo(0, 12);
    expect(bill.perCase.map((entry) => entry.caseId)).toEqual(['c1', 'c2']);
    expect(bill.hash).toMatch(/^[0-9a-f]{8}$/);
  });

  it('reports a difference rather than hiding it', () => {
    const bill = recomputeBill([{ caseId: 'c1', model: 'model-a', usage: { inputTokens: 1_000_000, outputTokens: 0 } }], TARIFFS, 0.2);
    expect(bill.diff).toBeCloseTo(0.07, 10);
  });

  it('reports no difference against nothing recorded', () => {
    expect(recomputeBill([], TARIFFS).diff).toBe(0);
  });

  it('refuses a model with no tariff instead of pricing it at zero', () => {
    expect.assertions(2);
    try {
      recomputeBill([{ caseId: 'c1', model: 'model-z', usage: { inputTokens: 1, outputTokens: 1 } }], TARIFFS);
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
    }
  });

  it('refuses a negative or non-finite token count', () => {
    expect(() => recomputeBill([{ caseId: 'c1', model: 'model-a', usage: { inputTokens: -1, outputTokens: 0 } }], TARIFFS)).toThrow();
    expect(() =>
      recomputeBill([{ caseId: 'c1', model: 'model-a', usage: { inputTokens: Number.NaN, outputTokens: 0 } }], TARIFFS),
    ).toThrow();
  });

  it('hashes the record set, not the order it arrived in', () => {
    const a = { caseId: 'c1', model: 'model-a', usage: { inputTokens: 1, outputTokens: 2 } };
    const b = { caseId: 'c2', model: 'model-b', usage: { inputTokens: 3, outputTokens: 4, calls: 2 } };
    expect(billHash([a, b])).toBe(billHash([b, a]));
    expect(billHash([a, b])).not.toBe(billHash([a]));
  });
});
