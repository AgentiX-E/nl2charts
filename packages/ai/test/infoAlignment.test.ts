import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider } from '../src/embedding.js';
import type { ValueHint } from '../src/columnRecall.js';
import { alignSqlValues, repairConcatWithSpace } from '../src/infoAlignment.js';

/**
 * Deterministic provider fixture: fixed vectors per lowercase token. A value whose vector is
 * within the cosine threshold of a hint is a near-miss worth rewriting; a distant one is not.
 */
function fixedEmbed(vectors: Record<string, readonly number[]>, dimensions = 3): EmbeddingProvider {
  return {
    id: 'test-align',
    model: 'test-align',
    dimensions,
    async embed(request) {
      return {
        vectors: request.texts.map((text) => vectors[text.toLowerCase()] ?? [0, 0, 0]),
        model: 'test-align',
        dimensions,
      };
    },
  };
}

const hints: readonly ValueHint[] = [
  { column: 'city', value: 'paris', score: 1 },
  { column: 'city', value: 'lyon', score: 0.9 },
];

describe('repairConcatWithSpace', () => {
  it('rewrites the concatenation idiom to a comma', () => {
    expect(repairConcatWithSpace("SELECT a || ' ' || b FROM t")).toBe('SELECT a, b FROM t');
  });

  it('rewrites every occurrence', () => {
    expect(repairConcatWithSpace("a || ' ' || b || ' ' || c")).toBe('a, b, c');
  });

  it('leaves SQL without the idiom untouched', () => {
    const sql = "SELECT name FROM city WHERE city = 'paris'";
    expect(repairConcatWithSpace(sql)).toBe(sql);
  });
});

describe('alignSqlValues', () => {
  it('replaces an out-of-database literal whose cosine clears the threshold', async () => {
    // 'pariz' is a near-miss of 'paris' (cosine 1 in this fixture) but is not an exact DB value.
    const provider = fixedEmbed({ pariz: [1, 0, 0.01], paris: [1, 0, 0], lyon: [0, 1, 0] });
    const result = await alignSqlValues("SELECT * FROM city WHERE city = 'pariz'", hints, provider);
    expect(result.replaced).toHaveLength(1);
    expect(result.replaced[0]).toMatchObject({ from: 'pariz', to: 'paris' });
    expect(result.sql).toContain("city = 'paris'");
    expect(result.sql).not.toContain('pariz');
  });

  it('leaves an exact database value untouched', async () => {
    const provider = fixedEmbed({ paris: [1, 0, 0], lyon: [0, 1, 0] });
    const result = await alignSqlValues("SELECT * FROM city WHERE city = 'paris'", hints, provider);
    expect(result.replaced).toEqual([]);
    expect(result.sql).toContain("city = 'paris'");
  });

  it('does not rewrite a literal too far from every hint', async () => {
    const provider = fixedEmbed({ berlin: [0, 0, 1], paris: [1, 0, 0], lyon: [0, 1, 0] });
    const result = await alignSqlValues("WHERE city = 'berlin'", hints, provider);
    expect(result.replaced).toEqual([]);
    expect(result.sql).toContain('berlin');
  });

  it('only considers hints of the matching column', async () => {
    const provider = fixedEmbed({ pariz: [1, 0, 0], paris: [1, 0, 0], lyon: [0, 1, 0] });
    const result = await alignSqlValues("WHERE revenue = 'pariz'", hints, provider);
    expect(result.replaced).toEqual([]);
  });

  it('handles double-quoted identifiers', async () => {
    const provider = fixedEmbed({ pariz: [1, 0, 0.01], paris: [1, 0, 0], lyon: [0, 1, 0] });
    const result = await alignSqlValues('WHERE "city" = \'pariz\'', hints, provider);
    expect(result.replaced[0]?.to).toBe('paris');
  });

  it('handles a SQL with no literal at all', async () => {
    const provider = fixedEmbed({});
    const sql = 'SELECT COUNT(*) FROM city';
    const result = await alignSqlValues(sql, hints, provider);
    expect(result).toEqual({ sql, replaced: [] });
  });

  it('returns the original SQL when there are no hints', async () => {
    const provider = fixedEmbed({ pariz: [1, 0, 0] });
    const sql = "WHERE city = 'pariz'";
    expect(await alignSqlValues(sql, [], provider)).toEqual({ sql, replaced: [] });
  });

  it('honours a stricter cosine threshold', async () => {
    // cosine('pariz','paris') with a 0.01 z-component is ~0.99995: above 0.95, below 0.99999.
    const provider = fixedEmbed({ pariz: [1, 0, 0.01], paris: [1, 0, 0], lyon: [0, 1, 0] });
    const loose = await alignSqlValues("WHERE city = 'pariz'", hints, provider, { cos: 0.9 });
    const strict = await alignSqlValues("WHERE city = 'pariz'", hints, provider, { cos: 0.99999 });
    expect(loose.replaced).toHaveLength(1);
    expect(strict.replaced).toEqual([]);
  });

  it('replaces multiple literals in one statement', async () => {
    const provider = fixedEmbed({ pariz: [1, 0, 0.01], lyonx: [0, 1, 0.01], paris: [1, 0, 0], lyon: [0, 1, 0] });
    const result = await alignSqlValues("WHERE city = 'pariz' OR city = 'lyonx'", hints, provider);
    expect(result.replaced.map((entry) => entry.to)).toEqual(['paris', 'lyon']);
  });

  it('breaks an equal-cosine tie on value name for a stable rewrite', async () => {
    // Both candidates are equidistant from the literal; the smaller value ('alpha') must win.
    const tied: readonly ValueHint[] = [
      { column: 'city', value: 'zeta', score: 1 },
      { column: 'city', value: 'alpha', score: 1 },
    ];
    const provider = fixedEmbed({ pariz: [1, 0, 0], zeta: [1, 0, 0], alpha: [1, 0, 0] });
    const result = await alignSqlValues("WHERE city = 'pariz'", tied, provider);
    expect(result.replaced[0]?.to).toBe('alpha');
  });

  it('propagates a dimension mismatch from the boundary', async () => {
    const bad = fixedEmbed({ pariz: [1, 0, 0], paris: [1, 0], lyon: [1, 0] });
    await expect(alignSqlValues("WHERE city = 'pariz'", hints, bad)).rejects.toThrow('dimension mismatch');
  });
});
