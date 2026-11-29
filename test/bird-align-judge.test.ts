/**
 * r229 red-first tests for the replay judge. BIRD's EX compares result sets, not bags: a
 * prediction that returns the same tuple twice is judged on the set of tuples. A judge that
 * keeps duplicates marks such a prediction wrong where the dispatched judge accepted it, which
 * would corrupt the paired before/after reading with a reader bug rather than a model result.
 */
import { describe, expect, it } from 'vitest';
import { judgeSql, rowsFromArtifact, lookupColumn } from '../eval/bird/align-replay-run.js';
import type { Oracle, OracleResult } from '../eval/bird/oracle.js';

/** A tiny Oracle stub: maps SQL text to a result, no process, no database. */
function oracleWith(answer: (sql: string) => OracleResult): Oracle {
  return {
    databaseRoot: '/stub',
    run: async (_db, sql) => answer(sql),
    close: async () => undefined,
  };
}

const result = (rows: readonly (readonly unknown[])[]): OracleResult => ({ ok: true, columns: [], rows, ms: 0 });

describe('judgeSql (set semantics)', () => {
  it('treats duplicate result rows as one, matching BIRD EX', async () => {
    const oracle = oracleWith((sql) =>
      sql.startsWith('PRED') ? result([['a'], ['a'], ['b']]) : result([['a'], ['b']]),
    );
    expect(await judgeSql(oracle, 'db', 'PRED', 'GOLD')).toBe(true);
  });

  it('reports different result sets as not equal', async () => {
    const oracle = oracleWith((sql) => (sql.startsWith('PRED') ? result([['a']]) : result([['b']])));
    expect(await judgeSql(oracle, 'db', 'PRED', 'GOLD')).toBe(false);
  });

  it('reports a failed execution as not equal', async () => {
    const oracle = oracleWith((sql) =>
      sql.startsWith('PRED') ? { ok: false, columns: [], rows: [], ms: 0, error: 'no such column' } : result([['a']]),
    );
    expect(await judgeSql(oracle, 'db', 'PRED', 'GOLD')).toBe(false);
  });
});

describe('rowsFromArtifact', () => {
  it('projects only the rows of the named arm that carry a db', () => {
    const artifact = {
      cases: [
        { arm: 'inline+evidence', id: '1', sql: 'P', gold: 'G', passed: true, asked: { db: 'd' } },
        { arm: 'other', id: '2', sql: 'P', gold: 'G', passed: false, asked: { db: 'd' } },
        { arm: 'inline+evidence', id: '3', sql: 'P', gold: 'G', passed: false },
      ],
    };
    expect(rowsFromArtifact(artifact, 'inline+evidence')).toEqual([
      { id: '1', db: 'd', sql: 'P', gold: 'G', passed: true },
    ]);
  });
});

describe('lookupColumn', () => {
  it('collects distinct string values across tables that have the column', async () => {
    const oracle = oracleWith((sql) => {
      if (sql.includes('sqlite_master')) return result([['t1'], ['t2']]);
      if (sql.includes('FROM "t1"')) return result([['A'], ['B'], ['A']]);
      return result([['C'], [3]]);
    });
    expect(await lookupColumn(oracle, 'db', 'col')).toEqual(['A', 'B', 'C']);
  });

  it('returns no values when the table listing fails', async () => {
    const oracle = oracleWith(() => ({ ok: false, columns: [], rows: [], ms: 0 }));
    expect(await lookupColumn(oracle, 'db', 'col')).toEqual([]);
  });
});

describe('rowsFromArtifact edge cases', () => {
  it('returns no rows when the artifact has no cases key', () => {
    expect(rowsFromArtifact({}, 'inline+evidence')).toEqual([]);
  });

  it('skips rows with non-string id, sql or gold', () => {
    const artifact = { cases: [
      { arm: 'inline+evidence', id: 1, sql: 'P', gold: 'G', asked: { db: 'd' } },
      { arm: 'inline+evidence', id: '2', sql: 3, gold: 'G', asked: { db: 'd' } },
      { arm: 'inline+evidence', id: '3', sql: 'P', gold: 4, asked: { db: 'd' } },
    ] };
    expect(rowsFromArtifact(artifact, 'inline+evidence')).toEqual([]);
  });
});

describe('lookupColumn edge cases', () => {
  it('skips non-string table names and failed value queries', async () => {
    const oracle = oracleWith((sql) => {
      if (sql.includes('sqlite_master')) return result([['t1'], [42], ['t2']]);
      if (sql.includes('FROM "t1"')) return { ok: false, columns: [], rows: [], ms: 0 };
      return result([['C']]);
    });
    expect(await lookupColumn(oracle, 'db', 'col')).toEqual(['C']);
  });
});

describe('judgeSql null cells', () => {
  it('normalises NULL so a prediction with NULL matches gold with NULL', async () => {
    const oracle = oracleWith((sql) => (sql.startsWith('PRED') ? result([[null]]) : result([[null]])));
    expect(await judgeSql(oracle, 'db', 'PRED', 'GOLD')).toBe(true);
  });
});
