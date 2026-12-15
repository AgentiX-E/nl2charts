/**
 * The remaining-shapes inventory: row-count, column-count and empty, priced without a model call.
 *
 * The end-to-end cases run a real SQLite database through the real oracle subprocess, because
 * every shape this tool files is a property of two result sets: an empty answer, a row count that
 * differs and a width that differs cannot be produced by a stub without agreeing with whatever
 * the stub was told. One case per shape is present, plus a passing answer carrying `DISTINCT` so
 * the loss tally has something it must count.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SHAPE_RULES,
  addDistinctSql,
  describeShapeGap,
  dropDistinctSql,
  dropLimitSql,
  goldDistinctSql,
  goldLimitSql,
  isEntry,
  main,
  resolveShapeGapSettings,
  runShapeGap,
  shapeGapProblems,
  trailingLimit,
} from '../eval/bird/shape-gap.js';
import { SHIPPED_ARM } from '../eval/bird/presence.js';
import { MINI_DB, writeMiniBirdDataset } from './helpers/bird-dataset.js';

const EXTRA_QUESTIONS = [
  { id: 8, sql: 'select distinct name from items', question: 'What distinct item names exist?' },
  { id: 9, sql: 'select name from items limit 2', question: 'What are the first two item names?' },
  { id: 10, sql: "select name from items where name = 'pen'", question: 'Which items are pens?' },
  { id: 11, sql: "select name from items where name = 'pen'", question: 'Which items are pens again?' },
  { id: 12, sql: 'select name, price from items where id = 1', question: 'What is the first item name and price?' },
  { id: 13, sql: 'select name from items', question: 'What are all item names?' },
] as const;

function fixture(): { dir: string; artifact: string } {
  const dir = mkdtempSync(join(tmpdir(), 'shape-gap-'));
  writeMiniBirdDataset(dir);
  const questions = JSON.parse(readFileSync(join(dir, 'mini_dev_sqlite.json'), 'utf8')) as Record<string, unknown>[];
  for (const extra of EXTRA_QUESTIONS) {
    questions.push({
      question_id: extra.id,
      db_id: MINI_DB,
      question: extra.question,
      evidence: '',
      SQL: extra.sql,
      difficulty: 'simple',
    });
  }
  writeFileSync(join(dir, 'mini_dev_sqlite.json'), JSON.stringify(questions));
  const predicted: Record<number, string> = {
    1: 'select count(*) from items',
    2: 'select sum(price) from items',
    3: 'select id from orders',
    4: 'select id, qty from orders order by qty desc limit 1',
    5: 'select count(distinct name) from items',
    6: 'select avg(price) from items',
    7: 'select count(*) from orders where item_id = 1',
    8: 'select distinct name from items',
    9: 'select name from items',
    10: "select name from items where name = 'PEN'",
    11: "select name from items where name = 'zzz'",
    12: 'select name from items where id = 1',
    13: 'select name from items where id = 1',
  };
  const artifact = join(dir, 'bird-eval.json');
  writeFileSync(
    artifact,
    JSON.stringify({
      split: 'minidev',
      cases: Object.entries(predicted).map(([id, sql], index) => ({
        arm: 'test-arm',
        id: Number(id),
        passed: index < 6,
        sql,
      })),
    }),
  );
  return { dir, artifact };
}

describe('the SQL text edits', () => {
  it('adds and removes DISTINCT after SELECT, and leaves the rest alone', () => {
    expect(addDistinctSql('select name from items')).toBe('select DISTINCT name from items');
    expect(addDistinctSql('SELECT DISTINCT name from items')).toBe('SELECT DISTINCT name from items');
    expect(addDistinctSql('delete from items')).toBe('delete from items');
    expect(dropDistinctSql('SELECT DISTINCT name from items')).toBe('SELECT name from items');
    expect(dropDistinctSql('select name from items')).toBe('select name from items');
  });

  it('reads, removes and writes a trailing LIMIT clause', () => {
    expect(trailingLimit('select name from items LIMIT 5')).toBe(' LIMIT 5');
    expect(trailingLimit('select name from items limit 5 offset 2;')).toBe(' limit 5 offset 2;');
    expect(trailingLimit('select name from items')).toBeUndefined();
    expect(dropLimitSql('select name from items LIMIT 5')).toBe('select name from items');
    expect(dropLimitSql('select name from items')).toBe('select name from items');
    expect(goldLimitSql('select name from items', 'select name from items limit 2')).toBe(
      'select name from items limit 2',
    );
    expect(goldLimitSql('select name from items limit 5', 'select name from items limit 2')).toBe(
      'select name from items limit 2',
    );
    expect(goldLimitSql('select name from items limit 2', 'select name from items limit 2')).toBeUndefined();
    expect(goldLimitSql('select name from items', 'select name from items')).toBeUndefined();
    expect(goldLimitSql('select name from items;', 'select name from items limit 2')).toBe(
      'select name from items limit 2',
    );
    expect(goldDistinctSql('select name from items', 'select distinct name from items')).toBe(
      'select DISTINCT name from items',
    );
    expect(goldDistinctSql('select distinct name from items', 'select name from items')).toBe(
      'select name from items',
    );
    expect(goldDistinctSql('select name from items', 'select name from items')).toBeUndefined();
  });
});

describe('resolving the settings', () => {
  it('defaults the arm, takes --arm and --out, and refuses incomplete flags', () => {
    const base = { BIRD_SPLIT: 'minidev' };
    const settings = resolveShapeGapSettings(base, ['a.json'], '/tmp/root');
    expect(settings.arm).toBe(SHIPPED_ARM);
    expect(settings.out).toContain(`shape-gap-${SHIPPED_ARM}.json`);
    const named = resolveShapeGapSettings(base, ['a.json', '--arm', 'other', '--out', 'out.json'], '/tmp/root');
    expect(named.arm).toBe('other');
    expect(named.out).toBe('out.json');
    expect(() => resolveShapeGapSettings(base, [], '/tmp/root')).toThrow(/usage/);
    expect(() => resolveShapeGapSettings(base, ['a.json', '--arm'], '/tmp/root')).toThrow(/--arm needs a name/);
    expect(() => resolveShapeGapSettings(base, ['a.json', '--out'], '/tmp/root')).toThrow(/--out needs a path/);
  });
});

describe('runShapeGap', () => {
  it('re-derives the three shapes, prices the rules and ceilings, and closes the axis', async () => {
    const { dir, artifact } = fixture();
    const env = { BIRD_SPLIT: 'minidev', BIRD_DATA: dir };
    const settings = resolveShapeGapSettings(env, [artifact, '--arm', 'test-arm', '--out', join(dir, 'out.json')], dir);
    const report = await runShapeGap(settings);
    expect(report.scored).toBe(13);
    expect(report.failing).toBe(6);
    expect(report.shapes).toEqual({
      error: 0,
      empty: 2,
      'row-count': 2,
      'column-count': 2,
      scale: 0,
      values: 0,
    });
    expect(report.rowCount).toMatchObject({ total: 2, more: 1, fewer: 1 });
    expect(report.rowCount.buckets).toEqual({ aggregate: 1, predicate: 1 });
    expect(report.columnCount).toMatchObject({ total: 2, wide: 1, narrow: 1, recovered: 1, unexplored: 0 });
    expect(report.columnCount.buckets).toMatchObject({ aggregate: 1, projection: 1 });
    expect(report.empty.literal).toEqual({
      sites: 2,
      unread: 0,
      kinds: { case: 1, padding: 0, parenthetical: 0, absent: 1 },
      repairable: 1,
    });
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(report.rules.map((entry) => entry.rule)).toEqual(SHAPE_RULES.map((entry) => entry.rule));
    expect(byRule.get('add-distinct')).toMatchObject({ changed: 12, wins: 0, losses: 0 });
    expect(byRule.get('drop-distinct')).toMatchObject({ changed: 1, wins: 0, losses: 0 });
    expect(byRule.get('drop-limit')).toMatchObject({ changed: 1, wins: 0, losses: 0 });
    expect(byRule.get('oracle-gold-limit')).toMatchObject({ changed: 0, wins: 0 });
    expect(byRule.get('oracle-gold-distinct')).toMatchObject({ changed: 0, wins: 0 });
    expect(byRule.get('oracle-trim-columns')).toMatchObject({ changed: 1, wins: 1 });
    expect(byRule.get('oracle-trim-columns')?.winsByShape).toEqual({ 'column-count': 1 });
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'add-distinct',
      bestWins: 0,
      bestLosses: 0,
      closes: true,
    });
    expect(shapeGapProblems(report)).toEqual([]);
  });

  it('prints the shapes and the verdict, and writes the artifact', async () => {
    const { dir, artifact } = fixture();
    const env = { BIRD_SPLIT: 'minidev', BIRD_DATA: dir };
    const out = join(dir, 'nested', 'shape.json');
    const lines: string[] = [];
    const code = await main([artifact, '--arm', 'test-arm', '--out', out], dir, env, {
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { scored: number };
    expect(written.scored).toBe(13);
    expect(lines[0]).toContain('row-count 2, column-count 2, empty 2');
    expect(lines.join('\n')).toContain('repairable 1');
    expect(lines.at(-1)).toContain('decision: bar 1');
    expect(lines.at(-1)).toContain('axis closes without spend');
  });

  it('reports the dispatch sentence on a report whose bar is met, and problems when drops are non-zero', async () => {
    const { dir, artifact } = fixture();
    const env = { BIRD_SPLIT: 'minidev', BIRD_DATA: dir };
    const settings = resolveShapeGapSettings(env, [artifact, '--arm', 'test-arm', '--out', join(dir, 'o.json')], dir);
    const base = await runShapeGap(settings);
    const open = { ...base, decision: { ...base.decision, closes: false } };
    expect(describeShapeGap(open).join('\n')).toContain('bar met; a paired arm may be dispatched');
    const empty = { ...base, scored: 0 };
    expect(describeShapeGap(empty).join('\n')).toContain('row-count: more 1, fewer 1');
    const bad = {
      ...base,
      drops: { ...base.drops, unknownQuestion: 1 },
      empty: { ...base.empty, literal: { ...base.empty.literal, unread: 2 } },
    };
    expect(shapeGapProblems(empty)).toHaveLength(1);
    expect(shapeGapProblems(empty).join('\n')).toContain('no scored case');
    const problems = shapeGapProblems(bad);
    expect(problems).toHaveLength(2);
    expect(problems.join('\n')).toContain('questions the loaded split does not hold');
    const bare = {
      ...base,
      rowCount: { ...base.rowCount, buckets: {} },
      columnCount: { ...base.columnCount, buckets: {} },
      empty: { ...base.empty, buckets: {} },
    };
    const bareLines = describeShapeGap(bare);
    expect(bareLines[1]).toBe('  row-count: more 1, fewer 1');
    expect(bareLines[3]).toBe('  empty: 2 comparison sites (unread 0): case 1, padding 0, parenthetical 0, absent 1; repairable 1');
  });

  it('keeps the retention fallback, the error shape and non-lookup or satisfied literals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shape-gap-edge-'));
    writeMiniBirdDataset(dir);
    const questions = JSON.parse(readFileSync(join(dir, 'mini_dev_sqlite.json'), 'utf8')) as Record<string, unknown>[];
    const extra: readonly { id: number; sql: string; question: string }[] = [
      { id: 30, sql: "select name from items where name = 'pen'", question: 'Retained answer?' },
      { id: 31, sql: 'select count(*) from items', question: 'Dropped answer?' },
      { id: 32, sql: "select name from items where name = 'pen'", question: 'Broken prediction?' },
      { id: 33, sql: "select name from items where name = 'pen'", question: 'Like predicate?' },
      { id: 34, sql: "select name from items where name = 'pen'", question: 'Unsatisfied literal?' },
      { id: 35, sql: 'select name from items', question: 'Plain answer?' },
    ];
    for (const entry of extra) {
      questions.push({
        question_id: entry.id,
        db_id: MINI_DB,
        question: entry.question,
        evidence: '',
        SQL: entry.sql,
        difficulty: 'simple',
      });
    }
    writeFileSync(join(dir, 'mini_dev_sqlite.json'), JSON.stringify(questions));
    const artifact = join(dir, 'bird-eval.json');
    writeFileSync(
      artifact,
      JSON.stringify({
        split: 'minidev',
        cases: [
          { arm: 'edge-arm', id: 30 },
          { arm: 'edge-arm', id: 31 },
          { arm: 'edge-arm', id: 32, sql: 'select * from missing_table' },
          { arm: 'edge-arm', id: 33, sql: "select name from items where name like 'zzz%'" },
          { arm: 'edge-arm', id: 34, sql: "select name from items where name = 'pen' and 1 = 0" },
          { arm: 'edge-arm', id: 35, sql: 'select name from items' },
          { arm: 'edge-arm', id: 36, sql: 'select count(*) from items' },
        ],
        failures: {
          'edge-arm': [
            { id: 30, predicted: "select name from items where name = 'pen'" },
          ],
        },
      }),
    );
    const settings = resolveShapeGapSettings({ BIRD_SPLIT: 'minidev', BIRD_DATA: dir }, [artifact, '--arm', 'edge-arm', '--out', join(dir, 'o.json')], dir);
    const report = await runShapeGap(settings);
    expect(report.scored).toBe(5);
    expect(report.drops).toEqual({ unknownQuestion: 1, emptyPrediction: 1, goldFailed: 0 });
    expect(report.failing).toBe(3);
    expect(report.shapes).toMatchObject({ error: 1, empty: 2, 'row-count': 0, 'column-count': 0 });
    expect(report.empty.literal).toEqual({
      sites: 0,
      unread: 0,
      kinds: { case: 0, padding: 0, parenthetical: 0, absent: 0 },
      repairable: 0,
    });
  });

  it('is an entry only when invoked as the module, and runs as one when it is', async () => {
    expect(isEntry(undefined, import.meta.url)).toBe(false);
    expect(isEntry('/tmp/not-shape-gap.mjs', import.meta.url)).toBe(false);
    const { dir, artifact } = fixture();
    const saved = process.argv.slice();
    const exits = process.exitCode;
    const savedEnv = { BIRD_SPLIT: process.env.BIRD_SPLIT, BIRD_DATA: process.env.BIRD_DATA };
    process.env.BIRD_SPLIT = 'minidev';
    process.env.BIRD_DATA = dir;
    process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/shape-gap.ts'), artifact, '--arm', 'test-arm', '--out', join(dir, 'entry.json'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      vi.resetModules();
      await import('../eval/bird/shape-gap.js');
      await vi.waitFor(() => { expect(log).toHaveBeenCalled(); });
      await vi.waitFor(() => { expect(process.exitCode).toBe(0); });
      expect(readFileSync(join(dir, 'entry.json'), 'utf8')).toContain('"scored": 13');
    } finally {
      process.argv.splice(0, process.argv.length, ...saved);
      process.exitCode = exits;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      log.mockRestore();
      vi.resetModules();
    }
  });

  it('reports a startup error when the entry is called without arguments', async () => {
    const saved = process.argv.slice();
    const exits = process.exitCode;
    process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/shape-gap.ts'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      vi.resetModules();
      await import('../eval/bird/shape-gap.js');
      await vi.waitFor(() => { expect(process.exitCode).toBe(1); });
      expect(error.mock.calls.flat().join('\n')).toContain('usage: shape-gap.ts');
    } finally {
      process.argv.splice(0, process.argv.length, ...saved);
      process.exitCode = exits;
      error.mockRestore();
      vi.resetModules();
    }
  });

  it('fails the entry when the artifact names a question the split does not hold', async () => {
    const { dir, artifact } = fixture();
    const body = JSON.parse(readFileSync(artifact, 'utf8')) as { cases: Record<string, unknown>[] };
    body.cases.push({ arm: 'test-arm', id: 999, passed: false, sql: 'select 1' });
    writeFileSync(artifact, JSON.stringify(body));
    const lines: string[] = [];
    const code = await main([artifact, '--arm', 'test-arm', '--out', join(dir, 'bad.json')], dir, {
      BIRD_SPLIT: 'minidev',
      BIRD_DATA: dir,
    }, { log: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('SHAPEGAP: 1 cases name questions');
  });
});

describe('the ceilings, the losses and the drops', () => {
  function lopsidedFixture(): { dir: string; artifact: string } {
    const dir = mkdtempSync(join(tmpdir(), 'shape-gap-lop-'));
    writeMiniBirdDataset(dir);
    const database = new DatabaseSync(join(dir, 'dev_databases', MINI_DB, `${MINI_DB}.sqlite`));
    database.exec('create table empty_t (x text)');
    database.close();
    const questions = JSON.parse(readFileSync(join(dir, 'mini_dev_sqlite.json'), 'utf8')) as Record<string, unknown>[];
    const extra: readonly { id: number; sql: string; question: string }[] = [
      { id: 14, sql: 'select name from items limit 1', question: 'One item name?' },
      { id: 15, sql: 'select distinct name from items', question: 'Distinct names?' },
      { id: 16, sql: 'select id, name from items limit 2', question: 'Two item rows?' },
      { id: 17, sql: 'select id from items', question: 'All item ids?' },
      { id: 18, sql: "select name from items where name = 'pen'", question: 'Named item?' },
      { id: 19, sql: 'select count(*) from items', question: 'Never answered?' },
      { id: 20, sql: 'select * from missing_table', question: 'Broken gold?' },
      { id: 21, sql: 'select id, name from items', question: 'All item rows?' },
    ];
    for (const entry of extra) {
      questions.push({
        question_id: entry.id,
        db_id: MINI_DB,
        question: entry.question,
        evidence: '',
        SQL: entry.sql,
        difficulty: 'simple',
      });
    }
    writeFileSync(join(dir, 'mini_dev_sqlite.json'), JSON.stringify(questions));
    const wide = `select ${Array.from({ length: 65 }, () => 'id').join(', ')} from items`;
    const predicted: Record<number, string> = {
      14: 'select name from items',
      15: 'select price from items',
      16: 'select id, name from items limit 2',
      17: wide,
      18: "select name from items, empty_t where empty_t.x = 'zzz'",
      19: '   ',
      20: 'select 1',
      21: 'select id, name from items limit 2',
    };
    const artifact = join(dir, 'bird-eval.json');
    writeFileSync(
      artifact,
      JSON.stringify({
        split: 'minidev',
        cases: Object.entries(predicted).map(([id, sql]) => ({ arm: 'lop-arm', id: Number(id), sql })),
      }),
    );
    return { dir, artifact };
  }

  it('prices gold limits, unexplored trims, unread literals and dropped cases', async () => {
    const { dir, artifact } = lopsidedFixture();
    const settings = resolveShapeGapSettings({ BIRD_SPLIT: 'minidev', BIRD_DATA: dir }, [artifact, '--arm', 'lop-arm', '--out', join(dir, 'o.json')], dir);
    const report = await runShapeGap(settings);
    expect(report.scored).toBe(6);
    expect(report.drops).toEqual({ unknownQuestion: 0, emptyPrediction: 1, goldFailed: 1 });
    expect(report.failing).toBe(5);
    expect(report.shapes).toMatchObject({ 'row-count': 3, 'column-count': 1, empty: 1, error: 0, values: 0 });
    expect(report.rowCount).toMatchObject({ total: 3, more: 2, fewer: 1 });
    expect(report.columnCount).toMatchObject({ total: 1, wide: 1, narrow: 0, recovered: 0, unexplored: 1 });
    expect(report.empty.literal).toEqual({
      sites: 0,
      unread: 1,
      kinds: { case: 0, padding: 0, parenthetical: 0, absent: 0 },
      repairable: 0,
    });
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('add-distinct')).toMatchObject({ changed: 6, wins: 0, losses: 0 });
    expect(byRule.get('drop-distinct')).toMatchObject({ changed: 0, wins: 0, losses: 0 });
    expect(byRule.get('drop-limit')).toMatchObject({ changed: 2, wins: 1, losses: 1 });
    expect(byRule.get('drop-limit')?.winsByShape).toEqual({ 'row-count': 1 });
    expect(byRule.get('oracle-gold-limit')).toMatchObject({ changed: 1, wins: 1 });
    expect(byRule.get('oracle-gold-limit')?.winsByShape).toEqual({ 'row-count': 1 });
    expect(byRule.get('oracle-gold-distinct')).toMatchObject({ changed: 1, wins: 0 });
    expect(byRule.get('oracle-trim-columns')).toMatchObject({ changed: 1, wins: 0 });
    expect(report.decision).toEqual({ bar: 1, bestRule: 'drop-limit', bestWins: 1, bestLosses: 1, closes: true });
    const text = describeShapeGap(report).join('\n');
    expect(text).toContain('1 unexplored');
    expect(text).toContain('unread 1');
    expect(shapeGapProblems(report)).toEqual(['SHAPEGAP: 1 literal site(s) could not be read against their column']);
  });
});
