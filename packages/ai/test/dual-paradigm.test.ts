import { describe, expect, it } from 'vitest';
import {
  alignRows,
  bsF1,
  canonicalRowKey,
  normalizeCell,
  rankCandidates,
  rowSimilarity,
} from '../src/dualParadigm.js';
import type { DualCandidate, DualRanking } from '../src/dualParadigm.js';

/**
 * DPC (Dual-Paradigm Consistency) is a *selection* method: an independent Python
 * reimplementation of the question's logic is executed, and each SQL candidate is
 * scored by how closely its result agrees with that reference. The deterministic
 * core — value normalisation, optimal row alignment, and the bipartite F1 — is what
 * makes the comparison meaningful without a model in the loop, so it is tested here
 * with real values and no mocks at all.
 */

describe('normalizeCell', () => {
  it('maps decimal and float values onto the same four-decimal canonical number', () => {
    expect(normalizeCell(1.23456)).toBe(1.2346);
    expect(normalizeCell('1.23456')).toBe(1.2346);
    expect(normalizeCell(1.2)).toBe(normalizeCell('1.20'));
  });

  it('does not confuse a numeric string with a boolean or a word', () => {
    expect(normalizeCell('true')).toBe('true');
    expect(normalizeCell(true)).toBe(true);
    expect(normalizeCell('12abc')).toBe('12abc');
  });

  it('keeps integers beyond the safe range distinct instead of losing precision', () => {
    // Number() rounds 9007199254740993 and 9007199254740992 to the same double.
    // SUM/ID columns in a result set can exceed 2^53; folding them together would
    // score two different answers as a full match.
    expect(normalizeCell('9007199254740993')).not.toBe(normalizeCell('9007199254740992'));
    expect(normalizeCell('9223372036854775807')).not.toBe(normalizeCell('9223372036854775806'));
    // Safe integers still converge with their string spelling.
    expect(normalizeCell('9007199254740991')).toBe(normalizeCell(9007199254740991));
    expect(rowSimilarity(['9007199254740993'], ['9007199254740992'])).toBe(0);
  });

  it('folds every spelling of absence onto one null', () => {
    expect(normalizeCell(null)).toBeNull();
    expect(normalizeCell(undefined)).toBeNull();
    expect(normalizeCell(Number.NaN)).toBeNull();
    expect(normalizeCell('null')).toBeNull();
    expect(normalizeCell('NaN')).toBeNull();
  });

  it('renders dates as ISO strings so dialects with different date objects agree', () => {
    const date = new Date('2026-01-02T03:04:05.000Z');
    expect(normalizeCell(date)).toBe('2026-01-02T03:04:05.000Z');
    expect(normalizeCell('2026-01-02T03:04:05.000Z')).toBe(normalizeCell(date));
  });

  it('trims strings so whitespace is not a semantic difference', () => {
    expect(normalizeCell('  Paris  ')).toBe('Paris');
    expect(normalizeCell('Paris')).toBe(normalizeCell('\tParis\n'));
  });

  it('keeps bigint and byte values distinct from numbers and strings', () => {
    expect(normalizeCell(BigInt(9))).toBe('n:9');
    expect(normalizeCell(new Uint8Array([1, 2]))).toBe('x:0102');
    expect(normalizeCell({ $b64: 'AQI=' })).toBe('x:AQI=');
  });

  it('canonicalises unknown objects through their JSON spelling', () => {
    expect(normalizeCell({ a: 1 })).toBe('{"a":1}');
    expect(normalizeCell([1, 2])).toBe('[1,2]');
  });
});

describe('canonicalRowKey', () => {
  it('gives reordered-but-equal rows a stable identity', () => {
    expect(canonicalRowKey([1, 'a', null])).toBe(canonicalRowKey([1, 'a', null]));
  });

  it('separates rows whose normalized cells differ', () => {
    expect(canonicalRowKey([1, 'a'])).not.toBe(canonicalRowKey([1, 'b']));
    expect(canonicalRowKey([1, 'a'])).not.toBe(canonicalRowKey([1, 'a', 3]));
  });

  it('tags every cell by type so 1, "1" and true are three different rows', () => {
    const one = canonicalRowKey([1]);
    expect(one).not.toBe(canonicalRowKey(['1']));
    expect(one).not.toBe(canonicalRowKey([true]));
  });

  it('keeps NaN distinct from null and gives bytes and blobs their own identity', () => {
    expect(canonicalRowKey([Number.NaN])).not.toBe(canonicalRowKey([null]));
    expect(canonicalRowKey([new Uint8Array([1, 2])])).toBe('x:0102');
    expect(canonicalRowKey([{ $b64: 'AQI=' }])).toBe('x:AQI=');
    expect(canonicalRowKey([BigInt(9)])).toBe('n:9');
  });

  it('renders an unknown object by its JSON spelling', () => {
    expect(canonicalRowKey([{ a: 1 }])).toBe('j:{"a":1}');
  });

  it('keeps two distinct objects apart instead of collapsing them to [object Object]', () => {
    // Deliberately stricter than the benchmark judge's String(value) rule. The
    // judge folds every plain object to `[object Object]`; using that here would
    // let two different results share an identity and lose a real distinction
    // during candidate selection. Lock the intent so a "mirror the judge" change
    // cannot silently reintroduce the collision.
    expect(canonicalRowKey([{ a: 1 }])).not.toBe(canonicalRowKey([{ b: 2 }]));
  });
});

describe('rowSimilarity', () => {
  it('is 1 for two rows whose cells agree after normalisation', () => {
    expect(rowSimilarity([1, ' a '], [1.0, 'a'])).toBe(1);
  });

  it('is 0 for two rows that share no cell', () => {
    expect(rowSimilarity([1, 2], [3, 4])).toBe(0);
  });

  it('scores partial agreement as the fraction of matching columns', () => {
    // One matching cell out of two columns.
    expect(rowSimilarity([1, 2], [1, 9])).toBeCloseTo(0.5);
  });

  it('counts columns missing from the narrower row as mismatches', () => {
    expect(rowSimilarity([1, 2, 3], [1, 2])).toBeCloseTo(2 / 3);
  });

  it('does not let a missing column masquerade as an explicit null', () => {
    // A column present on only one side is a mismatch, even when that side's value
    // normalises to null. Otherwise [1, <missing>] would score 1 against [1, null],
    // handing a false full match to a row that dropped a column.
    expect(rowSimilarity([1, null], [1])).toBeCloseTo(0.5);
    expect(rowSimilarity([1], [1, null])).toBeCloseTo(0.5);
  });

  it('does not let a missing column match a NaN-normalised null', () => {
    expect(rowSimilarity([1, NaN], [1])).toBeCloseTo(0.5);
  });

  it('treats two empty rows as fully similar rather than dividing by zero', () => {
    expect(rowSimilarity([], [])).toBe(1);
    expect(rowSimilarity([], [1])).toBe(0);
  });
});

describe('alignRows (Hungarian optimal matching)', () => {
  it('pairs reordered rows by content rather than by position', () => {
    const left = [
      [1, 'a'],
      [2, 'b'],
      [3, 'c'],
    ];
    const right = [
      [3, 'c'],
      [1, 'a'],
      [2, 'b'],
    ];
    const matches = alignRows(left, right);
    expect(matches).toHaveLength(3);
    expect(matches.every((match) => match.similarity === 1)).toBe(true);
    const byLeft = new Map(matches.map((match) => [match.left, match.right]));
    expect(byLeft.get(0)).toBe(1);
    expect(byLeft.get(1)).toBe(2);
    expect(byLeft.get(2)).toBe(0);
  });

  it('finds the global optimum where a greedy first match would not', () => {
    // left[0] matches right[0] and right[1] equally (one of two cells each);
    // left[1] matches only right[0]. A greedy first row would take right[0] and
    // leave left[1] with a zero-similarity pair, totalling 0.5. The optimum gives
    // right[1] to left[0] and right[0] to left[1], totalling 1.0.
    const left = [
      [1, 2],
      [1, 9],
    ];
    const right = [
      [1, 8],
      [7, 2],
    ];
    const matches = alignRows(left, right);
    const total = matches.reduce((sum, match) => sum + match.similarity, 0);
    expect(total).toBeCloseTo(1);
    const byLeft = new Map(matches.map((match) => [match.left, match.right]));
    expect(byLeft.get(0)).toBe(1);
    expect(byLeft.get(1)).toBe(0);
  });

  it('drops zero-similarity pairs so an unmatched row is not reported as a match', () => {
    // left[0] agrees with the single reference row; left[1] shares no cell with
    // it, so that pair is dropped rather than reported as a zero-similarity match.
    const matches = alignRows(
      [
        [1],
        [2],
      ],
      [[1]],
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.left).toBe(0);
    expect(matches[0]?.right).toBe(0);
  });

  it('handles an empty side without throwing', () => {
    expect(alignRows([], [[1]])).toEqual([]);
    expect(alignRows([[1]], [])).toEqual([]);
    expect(alignRows([], [])).toEqual([]);
  });

  it('never matches one row to two columns', () => {
    const matches = alignRows(
      [[1]],
      [
        [1],
        [1],
      ],
    );
    expect(matches).toHaveLength(1);
    expect(new Set(matches.map((match) => match.right)).size).toBe(1);
  });
});

describe('bsF1', () => {
  it('is 1 when SQL and Python results are equal up to row order and value spelling', () => {
    const sql = [
      [1, 'a'],
      [2, 'b'],
    ];
    const py = [
      ['2', 'b'],
      [1.0, ' a '],
    ];
    expect(bsF1(sql, py).f1).toBeCloseTo(1);
  });

  it('is 0 when the two results share no row', () => {
    const result = bsF1(
      [
        [1],
        [2],
      ],
      [
        [8],
        [9],
      ],
    );
    expect(result.f1).toBe(0);
  });

  it('reports the row counts so precision and recall asymmetry is visible', () => {
    // SQL returned two rows, the reference one. One matched pair: precision is
    // matched/SQL (1/2), recall is matched/reference (1/1) — the extra SQL row
    // is a precision penalty, a missing reference row would be a recall penalty.
    const result = bsF1(
      [
        [1],
        [2],
      ],
      [[1]],
    );
    expect(result.sqlRows).toBe(2);
    expect(result.pythonRows).toBe(1);
    expect(result.precision).toBeCloseTo(0.5);
    expect(result.recall).toBeCloseTo(1);
    expect(result.f1).toBeCloseTo(2 / 3);
  });

  it('is 1 when both results are empty — the two agree on an empty answer', () => {
    expect(bsF1([], []).f1).toBe(1);
  });

  it('is 0 when exactly one side is empty', () => {
    expect(bsF1([[1]], []).f1).toBe(0);
    expect(bsF1([], [[1]]).f1).toBe(0);
  });

  it('scores partial row agreement below a fully aligned result', () => {
    const full = bsF1(
      [
        [1, 2],
        [3, 4],
      ],
      [
        [3, 4],
        [1, 2],
      ],
    );
    const partial = bsF1(
      [
        [1, 2],
        [3, 4],
      ],
      [
        [1, 9],
        [3, 9],
      ],
    );
    expect(partial.f1).toBeLessThan(full.f1);
    expect(partial.f1).toBeGreaterThan(0);
  });

  it('keeps every one-to-one match in the trace for auditing', () => {
    const result = bsF1([[1]], [[1]]);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ left: 0, right: 0, similarity: 1 });
  });
});

describe('rankCandidates', () => {
  const reference = [
    [1, 'a'],
    [2, 'b'],
  ];
  const candidates: DualCandidate[] = [
    { sql: 'SELECT id, name FROM t ORDER BY id', rows: reference },
    { sql: 'SELECT id FROM t', rows: [[1], [2]] },
    {
      sql: 'SELECT id, name FROM t WHERE name = "a"',
      rows: [
        [1, 'a'],
        [1, 'a'],
      ],
    },
  ];

  it('picks the candidate whose result best agrees with the Python reference', () => {
    const ranking = rankCandidates(reference, candidates);
    expect(ranking.index).toBe(0);
    expect(ranking.sql).toBe(candidates[0]?.sql);
    expect(ranking.decided).toBe(true);
  });

  it('reports a score for every candidate, in input order', () => {
    const ranking = rankCandidates(reference, candidates);
    expect(ranking.scores).toHaveLength(candidates.length);
    expect(ranking.scores[0]?.f1).toBeGreaterThan(ranking.scores[1]?.f1 ?? 0);
  });

  it('breaks an exact tie toward the earliest candidate', () => {
    const tied: DualCandidate[] = [
      { sql: 'first', rows: [[1]] },
      { sql: 'second', rows: [[1]] },
    ];
    expect(rankCandidates([[1]], tied).index).toBe(0);
  });

  it('rejects an empty candidate set rather than inventing a winner', () => {
    expect(() => rankCandidates(reference, [])).toThrow(/at least one/);
  });

  it('handles an empty reference by ranking all candidates at zero agreement', () => {
    const ranking: DualRanking = rankCandidates([], candidates);
    expect(ranking.decided).toBe(true);
    expect(ranking.scores.every((score) => score.f1 === 0)).toBe(true);
  });

  it('is deterministic — the same inputs produce the same ranking', () => {
    expect(rankCandidates(reference, candidates)).toEqual(rankCandidates(reference, candidates));
  });
});
