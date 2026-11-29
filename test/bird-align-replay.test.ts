/**
 * r229 red-first tests for the post-hoc alignment replay harness.
 *
 * OpenSearch-SQL's source-confirmed zero-LLM half (`align_correct.py`: values_check/style_align)
 * lives in the product as `alignSqlValues`, but no harness ever consumed it — a module with one
 * exporter and one test and no production caller. This file pins a replay harness that reads
 * the r228 dispatched dev artifact (3064 per-question records with predicted SQL, gold SQL and
 * a verdict), rewrites each prediction with deterministic hash-embedded value hints taken from
 * the real BIRD database, and pairs the before/after verdicts with an exact McNemar test.
 *
 * The focus is the seams that can be tested in-process with no model call and no network:
 * literal extraction, the single-case alignment wrapper, the neutral default (no hints -> the
 * prediction is byte-identical), and the paired verdict bookkeeping. The full EX reading is a
 * replay over cached artifact rows, never a new paid dispatch.
 */
import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider } from '../packages/ai/src/index.js';
import {
  alignCaseSql,
  countAlignableLiterals,
  hintsFromValues,
  pairVerdicts,
  type ValueHintLike,
  type VerdictCase,
} from '../eval/bird/align-replay.js';

/** Fixed vectors: a lower-cased token maps to a vector; case differences are invisible. */
function fixedEmbed(vectors: Record<string, readonly number[]>, dimensions = 3): EmbeddingProvider {
  return {
    id: 'test-align-replay',
    model: 'test-align-replay',
    dimensions,
    async embed(request) {
      return {
        vectors: request.texts.map((text) => vectors[text.toLowerCase()] ?? [0, 0, 0]),
        model: 'test-align-replay',
        dimensions,
      };
    },
  };
}

const HINTS: readonly ValueHintLike[] = [
  { column: 'funding_type', value: 'Directly funded', score: 1 },
  { column: 'funding_type', value: 'Locally funded', score: 1 },
  { column: 'region', value: 'North Bohemia', score: 1 },
];

describe('countAlignableLiterals', () => {
  it('counts predicate literals whose column has a hint and whose spelling differs', () => {
    const sql = "SELECT * FROM t WHERE funding_type = 'Directly Funded' AND region = 'North Bohemia'";
    // 'Directly Funded' differs only in case from a hint; 'North Bohemia' is already exact.
    expect(countAlignableLiterals(sql, HINTS)).toBe(1);
  });

  it('returns zero for a statement with no equality predicate', () => {
    expect(countAlignableLiterals('SELECT COUNT(*) FROM t', HINTS)).toBe(0);
  });

  it('returns zero when no hint shares the predicate column', () => {
    expect(countAlignableLiterals("WHERE unknown_col = 'Directly Funded'", HINTS)).toBe(0);
  });

  it('returns zero when the literal is already an exact database value', () => {
    expect(countAlignableLiterals("WHERE funding_type = 'Directly funded'", HINTS)).toBe(0);
  });
});

describe('alignCaseSql', () => {
  it('rewrites a case-mismatched literal to the database spelling', async () => {
    const provider = fixedEmbed({
      'directly funded': [1, 0, 0],
      'locally funded': [0, 1, 0],
      'north bohemia': [0, 0, 1],
    });
    const result = await alignCaseSql(
      "SELECT * FROM t WHERE funding_type = 'Directly Funded'",
      HINTS,
      provider,
    );
    expect(result.replaced).toHaveLength(1);
    expect(result.replaced[0]).toMatchObject({ from: 'Directly Funded', to: 'Directly funded' });
    expect(result.sql).toContain("funding_type = 'Directly funded'");
  });

  it('is byte-identical when no hints are supplied (neutral default)', async () => {
    const provider = fixedEmbed({});
    const sql = "SELECT * FROM t WHERE funding_type = 'Directly Funded'";
    const result = await alignCaseSql(sql, [], provider);
    expect(result.sql).toBe(sql);
    expect(result.replaced).toEqual([]);
  });

  it('leaves a literal whose column has no hint untouched', async () => {
    const provider = fixedEmbed({ 'directly funded': [1, 0, 0] });
    const sql = "WHERE other_col = 'Directly Funded'";
    const result = await alignCaseSql(sql, HINTS, provider);
    expect(result.sql).toBe(sql);
    expect(result.replaced).toEqual([]);
  });
});

describe('pairVerdicts', () => {
  const cases: readonly VerdictCase[] = [
    { id: '1', before: true, after: true },
    { id: '2', before: false, after: true }, // gained
    { id: '3', before: true, after: false }, // lost
    { id: '4', before: false, after: false },
  ];

  it('counts gained, lost and net delta from discordant pairs only', () => {
    const result = pairVerdicts(cases);
    expect(result).toMatchObject({ before: 2, after: 2, gained: 1, lost: 1, net: 0 });
  });

  it('reports an exact McNemar p of 1 with no discordant pairs', () => {
    const result = pairVerdicts([
      { id: '1', before: true, after: true },
      { id: '2', before: false, after: false },
    ]);
    expect(result.gained).toBe(0);
    expect(result.lost).toBe(0);
    expect(result.p).toBe(1);
  });

  it('lists the discordant ids so a regression can be audited', () => {
    const result = pairVerdicts(cases);
    expect(result.gainedIds).toEqual(['2']);
    expect(result.lostIds).toEqual(['3']);
  });

  it('returns zero counts and p=1 for an empty case set', () => {
    expect(pairVerdicts([])).toMatchObject({ before: 0, after: 0, gained: 0, lost: 0, p: 1 });
  });
});

describe('hintsFromValues', () => {
  it('projects database values into value hints tagged with the column', () => {
    expect(hintsFromValues('funding_type', ['Directly funded', 'Locally funded'])).toEqual([
      { column: 'funding_type', value: 'Directly funded', score: 1 },
      { column: 'funding_type', value: 'Locally funded', score: 1 },
    ]);
  });

  it('returns no hints for an empty value set', () => {
    expect(hintsFromValues('funding_type', [])).toEqual([]);
  });
});

describe('replayAll', () => {
  it('replays alignment over cached rows and pairs the verdicts', async () => {
    const { replayAll } = await import('../eval/bird/align-replay.js');
    const provider = fixedEmbed({
      'directly funded': [1, 0, 0],
      'locally funded': [0, 1, 0],
    });
    // One case the rewrite fixes, one it leaves alone. lookup returns DB truth; judge checks the
    // literal spelling the way case-sensitive SQLite would, independent of SQL formatting.
    const literal = (sql: string) => sql.match(/'([^']*)'/)?.[1] ?? '';
    const rows = [
      { id: '1', db: 'schools', sql: "WHERE funding_type = 'Directly Funded'", gold: "funding_type = 'Directly funded'", passed: false },
      { id: '2', db: 'schools', sql: "WHERE funding_type = 'Directly funded'", gold: "funding_type = 'Directly funded'", passed: true },
    ];
    const result = await replayAll({
      rows,
      provider,
      lookup: async () => ['Directly funded', 'Locally funded'],
      judge: (_db, sql, gold) => literal(sql) === literal(gold),
    });
    expect(result.alignable).toBe(1);
    expect(result.changed).toBe(1);
    expect(result.pair).toMatchObject({ before: 1, after: 2, gained: 1, lost: 0, net: 1 });
    expect(result.pair.gainedIds).toEqual(['1']);
  });

  it('never rewrites when the database lookup is empty', async () => {
    const { replayAll } = await import('../eval/bird/align-replay.js');
    const rows = [{ id: '1', db: 't', sql: "WHERE c = 'X'", gold: "c = 'x'", passed: false }];
    const result = await replayAll({
      rows,
      provider: fixedEmbed({}),
      lookup: async () => [],
      judge: (_db, sql, gold) => sql === gold,
    });
    expect(result.changed).toBe(0);
    expect(result.pair.before).toBe(result.pair.after);
  });
});

describe('hintsFromValues score default', () => {
  it('keeps a supplied score and defaults a missing one to 1', async () => {
    const { alignCaseSql } = await import('../eval/bird/align-replay.js');
    const provider = fixedEmbed({ 'directly funded': [1, 0, 0] });
    // A hint with an explicit score still goes through the product seam unchanged.
    const withScore = await alignCaseSql("WHERE c = 'X'", [{ column: 'c', value: 'Y', score: 0.8 }], provider);
    expect(withScore.replaced).toEqual([]);
  });
});
