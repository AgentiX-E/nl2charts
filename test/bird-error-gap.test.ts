/**
 * The engine-refusal inventory: what a zero-call edit keeps, and the bar that closes the axis.
 *
 * The end-to-end fixture runs a real SQLite database through the oracle subprocess: every error
 * shape is produced by the engine rather than asserted by a stub, and each deterministic rule has
 * a statement it repairs plus a multi-statement / nested-cast statement it must leave alone.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ERROR_CLASSES,
  ERROR_RULES,
  ERROR_SHAPES,
  clauseSpan,
  closeCastAtType,
  dateFunctionsToStrftime,
  describeErrorGap,
  errorGapProblems,
  firstStatement,
  goldBodyClauses,
  goldFromClause,
  isEntry,
  lastStatement,
  main,
  requalifyCandidate,
  resolveErrorGapSettings,
  runErrorGap,
  statementsOf,
} from '../eval/bird/error-gap.js';
import { SHIPPED_ARM } from '../eval/bird/presence.js';
import { resolveLayout } from '../eval/bird/run.js';
import { MINI_DB, MINI_GOLD, MINI_QUESTIONS, writeMiniBirdDataset } from './helpers/bird-dataset.js';
import type { ErrorGapReport } from '../eval/bird/error-gap.js';

const SCHEMA = {
  tables: ['items', 'orders'],
  columnsOf: (table: string) => (table === 'items' ? ['id', 'name', 'price'] : ['id', 'item_id', 'qty']),
};

const EXTRA = [
  {
    id: 8,
    question: 'Requalified count?',
    gold: 'select count(*) from items',
    predicted: 'select count(T2.id) from items as T1',
  },
  {
    id: 9,
    question: 'Month of a literal?',
    gold: "select count(*) from items where CAST(STRFTIME('%m', '2020-05-01') AS INTEGER) = 5",
    predicted: "select count(*) from items where MONTH('2020-05-01') = 5",
  },
  {
    id: 10,
    question: 'Year of a literal?',
    gold: "select count(*) from items where CAST(STRFTIME('%Y', '2020-05-01') AS INTEGER) = 2020",
    predicted: "select count(*) from items where YEAR('2020-05-01') = 2020",
  },
  {
    id: 11,
    question: 'First statement count?',
    gold: 'select count(*) from items',
    predicted: 'select count(*) from items; select 1;',
  },
  {
    id: 12,
    question: 'Last statement count?',
    gold: 'select count(*) from orders',
    predicted: 'select 1; select count(*) from orders;',
  },
  {
    id: 13,
    question: 'Half the count?',
    gold: 'select CAST(count(*) AS REAL) / 2 from items',
    predicted: 'select cast(count(*) as real / 2) from items',
  },
  {
    id: 14,
    question: 'Nested cast difference?',
    gold: 'select count(*) from items',
    predicted: 'select cast(count(*) as real - count(*) as real) from items',
  },
  {
    id: 15,
    question: 'Aggregate in where?',
    gold: 'select name from items',
    predicted: 'select name from items where count(*) > 1',
  },
  {
    id: 16,
    question: 'Ambiguous id?',
    gold: 'select count(*) from items',
    predicted: 'select id from items t1 join orders t2 on 1 = 1',
  },
  {
    id: 17,
    question: 'Wrong table?',
    gold: 'select count(*) from orders',
    predicted: 'select count(*) from items where qty > 0',
  },
  {
    id: 18,
    question: 'Wrong table and filter?',
    gold: 'select count(*) from orders where item_id = 1',
    predicted: 'select count(*) from items where item_id = 99',
  },
  {
    id: 19,
    question: 'Wrong table same filter?',
    gold: 'select count(*) from orders where item_id = 1',
    predicted: 'select count(*) from items where item_id = 1',
  },
] as const;

function fixture(options: { readonly unknown?: boolean; readonly noErrors?: boolean } = {}): { dir: string; artifact: string } {
  const dir = mkdtempSync(join(tmpdir(), 'error-gap-'));
  writeMiniBirdDataset(dir);
  const questions = JSON.parse(readFileSync(join(dir, 'mini_dev_sqlite.json'), 'utf8')) as Record<string, unknown>[];
  for (const entry of EXTRA) {
    questions.push({
      question_id: entry.id,
      db_id: MINI_DB,
      question: entry.question,
      evidence: '',
      SQL: entry.gold,
      difficulty: 'simple',
    });
  }
  writeFileSync(join(dir, 'mini_dev_sqlite.json'), JSON.stringify(questions));
  const cases: Record<string, unknown>[] = MINI_QUESTIONS.map((entry) => ({
    arm: 'err-arm',
    id: entry.id,
    passed: true,
    sql: MINI_GOLD[entry.question],
  }));
  if (!options.noErrors) {
    cases.push(
      { arm: 'err-arm', id: 8, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such column: T2.id', sql: EXTRA[0].predicted },
      { arm: 'err-arm', id: 9, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such function: MONTH', sql: EXTRA[1].predicted },
      { arm: 'err-arm', id: 10, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such function: YEAR', sql: EXTRA[2].predicted },
      { arm: 'err-arm', id: 11, passed: false, errorKind: 'execution', error: 'execution: ProgrammingError: You can only execute one statement at a time.', sql: EXTRA[3].predicted },
      { arm: 'err-arm', id: 12, passed: false, errorKind: 'execution', error: 'execution: ProgrammingError: You can only execute one statement at a time.' },
      { arm: 'err-arm', id: 13, passed: false, errorKind: 'execution', error: 'execution: OperationalError: near "/": syntax error', sql: EXTRA[5].predicted },
      { arm: 'err-arm', id: 14, passed: false, errorKind: 'execution', error: 'execution: OperationalError: near "-": syntax error', sql: EXTRA[6].predicted },
      { arm: 'err-arm', id: 15, passed: false, errorKind: 'execution', error: 'execution: OperationalError: misuse of aggregate: count()', sql: EXTRA[7].predicted },
      { arm: 'err-arm', id: 16, passed: false, errorKind: 'execution', error: 'execution: OperationalError: ambiguous column name: id', sql: EXTRA[8].predicted },
      { arm: 'err-arm', id: 17, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such column: qty', sql: EXTRA[9].predicted },
      { arm: 'err-arm', id: 18, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such column: item_id', sql: EXTRA[10].predicted },
      { arm: 'err-arm', id: 19, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such column: item_id', sql: EXTRA[11].predicted },
    );
  }
  if (options.unknown === true) {
    cases.push({ arm: 'err-arm', id: 999, passed: true, sql: 'select 1' });
  }
  const artifact = join(dir, 'bird-eval.json');
  writeFileSync(
    artifact,
    JSON.stringify({
      split: 'minidev',
      cases,
      failures: {
        'err-arm': [{ id: 12, predicted: 'select 1; select count(*) from orders;' }],
      },
      // A second arm row must be ignored by the arm filter.
      ...{},
    }),
  );
  return { dir, artifact };
}

describe('the SQL text edits', () => {
  it('fixes a qualifier whose column lives in one read table, and leaves settled clauses alone', () => {
    expect(requalifyCandidate('select count(T2.id) from items as T1', SCHEMA)).toBe('select count(T1.id) from items as T1');
    expect(requalifyCandidate('select T2.name from items as T1 where T2.id > 0', SCHEMA)).toBe('select T1.name from items as T1 where T1.id > 0');
    expect(requalifyCandidate('select id from items', SCHEMA)).toBeUndefined();
    expect(requalifyCandidate('select T2.price from items as T1 join orders as T3 on T1.id = T3.item_id', SCHEMA)).toBe(
      'select T1.price from items as T1 join orders as T3 on T1.id = T3.item_id',
    );
    expect(requalifyCandidate('select T2.id from items as T1 join orders as T3 on T1.id = T3.item_id', SCHEMA)).toBeUndefined();
    expect(requalifyCandidate('select T2.qty from items as T1', SCHEMA)).toBeUndefined();
  });

  it('rewrites YEAR and MONTH to cast strftime, skipping codes inside literals and comments', () => {
    expect(dateFunctionsToStrftime("select year(date), MONTH(date) from t")).toBe(
      "select CAST(STRFTIME('%Y', date) AS INTEGER), CAST(STRFTIME('%m', date) AS INTEGER) from t",
    );
    expect(dateFunctionsToStrftime("select 'year(x)', \"MONTH(\" from t -- year(y)")).toBe(
      "select 'year(x)', \"MONTH(\" from t -- year(y)",
    );
    expect(dateFunctionsToStrftime("select YEAR(CURRENT_TIMESTAMP) from t")).toBe(
      "select CAST(STRFTIME('%Y', CURRENT_TIMESTAMP) AS INTEGER) from t",
    );
    expect(dateFunctionsToStrftime('select year(x from t')).toBe('select year(x from t');
    expect(dateFunctionsToStrftime('select 1 from t')).toBe('select 1 from t');
    expect(dateFunctionsToStrftime('select YEAR(CAST(x AS TEXT)) from t')).toBe(
      "select CAST(STRFTIME('%Y', CAST(x AS TEXT)) AS INTEGER) from t",
    );
  });

  it('splits statements outside literals and comments and keeps the ends', () => {
    const sql = "-- first\nselect ';' from items;\n/* ; */ select 2;";
    expect(statementsOf(sql)).toEqual(["-- first\nselect ';' from items", '/* ; */ select 2']);
    expect(firstStatement(sql)).toBe("-- first\nselect ';' from items");
    expect(lastStatement(sql)).toBe('/* ; */ select 2');
    expect(firstStatement('select 1')).toBe('select 1');
    expect(lastStatement('select 1')).toBe('select 1');
    expect(statementsOf('select 1;')).toEqual(['select 1']);
    expect(statementsOf('-- only a comment\n')).toEqual([]);
  });

  it('moves a CAST close to right after the type and skips malformed or nested cases', () => {
    expect(closeCastAtType('select cast(count(*) as real / 2) from items')).toBe('select cast(count(*) as real) / 2 from items');
    expect(closeCastAtType('select cast(x as decimal(10, 2) * 100) from t')).toBe('select cast(x as decimal(10, 2)) * 100 from t');
    expect(closeCastAtType('select cast(x as real - y as real) from t')).toBe('select cast(x as real - y as real) from t');
    expect(closeCastAtType('select cast(x as real) / 2 from t')).toBe('select cast(x as real) / 2 from t');
    expect(closeCastAtType('select cast(x from t')).toBe('select cast(x from t');
    expect(closeCastAtType('select cast(x as) from t')).toBe('select cast(x as) from t');
    expect(closeCastAtType("select 'cast(x as real * 2)' from t")).toBe("select 'cast(x as real * 2)' from t");
    expect(closeCastAtType('select cast (x as real + 1) from t')).toBe('select cast (x as real) + 1 from t');
    expect(closeCastAtType('select cast((select x as y from t) as real * 2) from t')).toBe(
      'select cast((select x as y from t) as real) * 2 from t',
    );
  });

  it('reads FROM and WHERE spans at top level and copies the gold clauses', () => {
    expect(clauseSpan('select count(*) from items where id > 0 group by name', 'from')).toEqual({ start: 16, end: 26 });
    expect(clauseSpan('select count(*) from items where id > 0', 'where')).toEqual({ start: 27, end: 39 });
    expect(clauseSpan('select (select id from orders) from items', 'from')?.start).toBe(31);
    expect(clauseSpan('select 1', 'from')).toBeUndefined();
    expect(clauseSpan('select * from (select 1) where id = 1;', 'where')).toEqual({ start: 25, end: 37 });
    expect(goldFromClause('select count(*) from items where qty > 0', 'select count(*) from orders')).toBe(
      'select count(*) from orders where qty > 0',
    );
    expect(goldFromClause('select count(*) from items', 'select count(*) from items;')).toBeUndefined();
    expect(goldFromClause('select 1', 'select count(*) from orders')).toBeUndefined();
    expect(goldBodyClauses('select count(*) from items where item_id = 99', 'select count(*) from orders where item_id = 1')).toBe(
      'select count(*) from orders where item_id = 1',
    );
    expect(goldBodyClauses('select count(*) from items where item_id = 1', 'select count(*) from orders where item_id = 1')).toBe(
      'select count(*) from orders where item_id = 1',
    );
    expect(goldBodyClauses('select count(*) from items where qty > 0', 'select count(*) from orders')).toBe(
      'select count(*) from orders where qty > 0',
    );
    expect(goldBodyClauses('select count(*) from items', 'select count(*) from items')).toBeUndefined();
    expect(goldBodyClauses('select 1', 'select count(*) from orders')).toBeUndefined();
  });
});

describe('runErrorGap', () => {
  function settings(dir: string, artifact: string, extra: readonly string[] = []) {
    return resolveErrorGapSettings(
      { BIRD_SPLIT: 'minidev', BIRD_DATA: dir },
      [artifact, '--arm', 'err-arm', '--out', join(dir, 'out.json'), ...extra],
      dir,
    );
  }

  it('classifies the twenty-three-style error population and prices rules and ceilings', async () => {
    const { dir, artifact } = fixture();
    const report = await runErrorGap(settings(dir, artifact));
    expect(report.scored).toBe(19);
    expect(report.errors).toBe(12);
    expect(report.shapes).toEqual({
      'unknown-identifier': 4,
      syntax: 2,
      grouping: 1,
      ambiguous: 1,
      type: 2,
      other: 2,
    });
    expect(report.classes).toEqual({
      'name-misqualified': 1,
      'name-not-joined': 3,
      'name-nowhere': 0,
      'date-function': 1,
      'other-function': 1,
      'step-budget': 0,
      'statement-count': 2,
      other: 4,
    });
    expect(report.drops).toEqual({ unknownQuestion: 0, emptyPrediction: 0, goldFailed: 0 });
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('requalify')).toMatchObject({ changed: 1, wins: 1, losses: 0 });
    expect(byRule.get('requalify')?.winsByShape).toEqual({ 'unknown-identifier': 1 });
    expect(byRule.get('date-strftime')).toMatchObject({ changed: 2, wins: 2, losses: 0 });
    expect(byRule.get('date-strftime')?.winsByShape).toEqual({ type: 2 });
    expect(byRule.get('first-statement')).toMatchObject({ changed: 2, wins: 1, losses: 0 });
    expect(byRule.get('last-statement')).toMatchObject({ changed: 2, wins: 1, losses: 0 });
    expect(byRule.get('close-cast')).toMatchObject({ changed: 1, wins: 1, losses: 0 });
    expect(byRule.get('close-cast')?.winsByShape).toEqual({ syntax: 1 });
    expect(byRule.get('oracle-from-gold')).toMatchObject({ changed: 6, wins: 3, losses: 0 });
    expect(byRule.get('oracle-from-gold')?.winsByShape).toEqual({ other: 1, 'unknown-identifier': 2 });
    expect(byRule.get('oracle-gold-body')).toMatchObject({ changed: 8, wins: 6, losses: 0 });
    expect(byRule.get('oracle-gold-body')?.winsByShape).toEqual({ type: 2, other: 1, 'unknown-identifier': 3 });
    expect(report.decision).toEqual({
      bar: 1,
      bestRule: 'date-strftime',
      bestWins: 2,
      bestLosses: 0,
      closes: false,
    });
  });

  it('reports the fallback prediction from the failures block and ignores dropped cases', async () => {
    const { dir, artifact } = fixture({ unknown: true });
    const report = await runErrorGap(settings(dir, artifact));
    expect(report.drops.unknownQuestion).toBe(1);
    expect(errorGapProblems(report)[0]).toContain('questions the loaded split does not hold');
    expect(report.rules.find((entry) => entry.rule === 'last-statement')?.wins).toBe(1);
  });

  it('refuses to publish a report when the artifact holds no refused case', async () => {
    const { dir, artifact } = fixture({ noErrors: true });
    const report = await runErrorGap(settings(dir, artifact));
    expect(report.scored).toBe(7);
    expect(report.errors).toBe(0);
    const problems = errorGapProblems(report);
    expect(problems).toHaveLength(1);
    expect(problems.join('\n')).toContain('no engine-refused case');
    const lines = describeErrorGap(report);
    expect(lines).toHaveLength(ERROR_RULES.length + 3);
    expect(lines[0]).toContain('7 scored, 0 errors');
    expect(ERROR_SHAPES).toHaveLength(6);
    expect(ERROR_CLASSES).toHaveLength(8);
  });

  it('fails the entry when the artifact names a question the split does not hold', async () => {
    const { dir, artifact } = fixture({ unknown: true });
    const exits = process.exitCode;
    const saved = { BIRD_SPLIT: process.env.BIRD_SPLIT, BIRD_DATA: process.env.BIRD_DATA };
    process.env.BIRD_SPLIT = 'minidev';
    process.env.BIRD_DATA = dir;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await main([artifact, '--arm', 'err-arm', '--out', join(dir, 'main.json')]);
      expect(code).toBe(1);
      expect(log.mock.calls.flat().join('\n')).toContain('questions the loaded split does not hold');
    } finally {
      process.exitCode = exits;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      log.mockRestore();
    }
  });

  it('resolves default arm and output path, and rejects malformed flags', () => {
    const root = '/tmp/root';
    const base = resolveErrorGapSettings({ BIRD_SPLIT: 'dev', BIRD_DATA: '/tmp/d' }, ['artifact.json'], root);
    expect(base.arm).toBe(SHIPPED_ARM);
    expect(base.out).toContain(`error-gap-${SHIPPED_ARM}.json`);
    expect(() => resolveErrorGapSettings({}, [], root)).toThrow(/usage: error-gap/);
    expect(() => resolveErrorGapSettings({}, ['a.json', '--arm'], root)).toThrow(/--arm needs a name/);
    expect(() => resolveErrorGapSettings({}, ['a.json', '--out'], root)).toThrow(/--out needs a path/);
  });

  it('prints the report and writes JSON from the entry point', async () => {
    const { dir, artifact } = fixture();
    const saved = { BIRD_SPLIT: process.env.BIRD_SPLIT, BIRD_DATA: process.env.BIRD_DATA };
    const exits = process.exitCode;
    process.env.BIRD_SPLIT = 'minidev';
    process.env.BIRD_DATA = dir;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const out = join(dir, 'entry.json');
    try {
      vi.resetModules();
      process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/error-gap.ts'), artifact, '--arm', 'err-arm', '--out', out);
      await import('../eval/bird/error-gap.js');
      await vi.waitFor(() => { expect(process.exitCode).toBe(0); });
      expect(JSON.parse(readFileSync(out, 'utf8')).errors).toBe(12);
      expect(log.mock.calls.flat().join('\n')).toContain('error-gap minidev · err-arm');
    } finally {
      process.exitCode = exits;
      for (const [key, value] of Object.entries(saved)) {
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
    process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/error-gap.ts'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      vi.resetModules();
      await import('../eval/bird/error-gap.js');
      await vi.waitFor(() => { expect(process.exitCode).toBe(1); });
      expect(error.mock.calls.flat().join('\n')).toContain('usage: error-gap.ts');
    } finally {
      process.argv.splice(0, process.argv.length, ...saved);
      process.exitCode = exits;
      error.mockRestore();
      vi.resetModules();
    }
  });

  it('handles guard errors, retained statements, empty predictions and gold failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'error-gap-edge-'));
    writeMiniBirdDataset(dir);
    const questions = JSON.parse(readFileSync(join(dir, 'mini_dev_sqlite.json'), 'utf8')) as Record<string, unknown>[];
    questions.push(
      { question_id: 30, db_id: MINI_DB, question: 'Broken gold?', evidence: '', SQL: 'select * from missing_table', difficulty: 'simple' },
      { question_id: 31, db_id: MINI_DB, question: 'Retained multi?', evidence: '', SQL: 'select count(*) from items', difficulty: 'simple' },
      { question_id: 32, db_id: MINI_DB, question: 'Empty prediction?', evidence: '', SQL: 'select count(*) from items', difficulty: 'simple' },
      { question_id: 33, db_id: MINI_DB, question: 'Guard refusal?', evidence: '', SQL: 'select count(*) from items', difficulty: 'simple' },
      { question_id: 34, db_id: MINI_DB, question: 'Message-less error?', evidence: '', SQL: 'select count(*) from items', difficulty: 'simple' },
      { question_id: 35, db_id: MINI_DB, question: 'Non-error win?', evidence: '', SQL: 'select 1', difficulty: 'simple' },
      { question_id: 36, db_id: MINI_DB, question: 'Loss path?', evidence: '', SQL: 'select count(*) from items', difficulty: 'simple' },
    );
    writeFileSync(join(dir, 'mini_dev_sqlite.json'), JSON.stringify(questions));
    const artifact = join(dir, 'bird-eval.json');
    writeFileSync(
      artifact,
      JSON.stringify({
        split: 'minidev',
        cases: [
          { arm: 'edge-arm', id: 30, passed: false, errorKind: 'execution', error: 'execution: OperationalError: no such function: YEAR', sql: 'select year(x); select 2;' },
          { arm: 'edge-arm', id: 31, passed: false, errorKind: 'execution', error: 'execution: one statement?', sql: 'select count(*) from items; select 1;' },
          { arm: 'edge-arm', id: 32, passed: false, errorKind: 'execution', error: 'execution: x', sql: '   ' },
          { arm: 'edge-arm', id: 33, passed: false, errorKind: 'guard', error: 'guard: multiple-statements', sql: 'select count(*) from items; select 2;' },
          { arm: 'edge-arm', id: 34, passed: false, errorKind: 'execution', sql: 'select count(*) from items' },
          { arm: 'edge-arm', id: 35, passed: false, reason: 'values', sql: 'select 1; select 2;' },
          { arm: 'edge-arm', id: 36, passed: true, sql: 'select cast(count(*) as real * 2) from items' },
        ],
        failures: {
          'edge-arm': [{ id: 31, predicted: 'select count(*) from items; select 1;' }],
        },
      }),
    );
    const report = await runErrorGap({
      root: dir,
      artifact,
      arm: 'edge-arm',
      layout: { ...resolveLayout({}, dir), split: 'minidev', questionsFile: join(dir, 'mini_dev_sqlite.json'), tablesFile: join(dir, 'dev_tables.json'), databaseRoot: join(dir, 'dev_databases'), oracleScript: 'eval/bird/oracle.py', out: join(dir, 'eval', 'out') },
      out: join(dir, 'out.json'),
    });
    expect(report.scored).toBe(6);
    expect(report.drops).toEqual({ unknownQuestion: 0, emptyPrediction: 1, goldFailed: 1 });
    expect(report.errors).toBe(4);
    expect(report.shapes).toMatchObject({ type: 1, other: 3 });
    expect(report.classes['step-budget']).toBe(0);
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    // The broken gold blocks candidate scoring: the changed statements are counted, then skipped.
    expect(byRule.get('first-statement')?.changed).toBeGreaterThanOrEqual(2);
    // A deterministic win on a non-error failure lands under `other`, and a pass broken is a loss.
    expect(byRule.get('first-statement')?.wins).toBe(3);
    expect(byRule.get('close-cast')?.losses).toBe(1);
    // Statements without an artifact message fall back to the empty sentence: unknown-identifier is
    // not claimed, `other` is.
    expect(report.shapes.other).toBeGreaterThanOrEqual(3);
  });

  it('falls back cleanly when the artifact has no failures block and fails an async entry error', async () => {
    const { dir, artifact } = fixture({ noErrors: true });
    const body = JSON.parse(readFileSync(artifact, 'utf8')) as Record<string, unknown>;
    delete body.failures;
    writeFileSync(artifact, JSON.stringify(body));
    const report = await runErrorGap(settings(dir, artifact));
    expect(report.scored).toBe(7);
    const saved = process.argv.slice();
    const exits = process.exitCode;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/error-gap.ts'), join(dir, 'missing-artifact.json'));
    try {
      vi.resetModules();
      await import('../eval/bird/error-gap.js');
      await vi.waitFor(() => { expect(process.exitCode).toBe(1); });
      expect(error.mock.calls.flat().join('\n')).toContain('missing-artifact.json');
    } finally {
      process.argv.splice(0, process.argv.length, ...saved);
      process.exitCode = exits;
      error.mockRestore();
      vi.resetModules();
    }
  });

  it('is an entry only when invoked as the module, and describes the dispatch sentence', () => {
    expect(isEntry(undefined, import.meta.url)).toBe(false);
    expect(isEntry('/tmp/not-error-gap.mjs', import.meta.url)).toBe(false);
    const report = {
      split: 'dev', arm: 'a', artifact: 'f', scored: 10, errors: 1,
      shapes: { 'unknown-identifier': 1, syntax: 0, grouping: 0, ambiguous: 0, type: 0, other: 0 },
      classes: ERROR_CLASSES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as Record<(typeof ERROR_CLASSES)[number], number>),
      drops: { unknownQuestion: 0, emptyPrediction: 0, goldFailed: 0 },
      rules: ERROR_RULES.map(({ rule, kind }) => ({ rule, kind, changed: 0, wins: 0, losses: 0, winsByShape: {} })),
      decision: { bar: 1, bestRule: 'requalify', bestWins: 0, bestLosses: 0, closes: true },
    } satisfies ErrorGapReport;
    const text = describeErrorGap(report).join('\n');
    expect(text).toContain('axis closes without spend');
    const open = describeErrorGap({ ...report, decision: { bar: 1, bestRule: 'requalify', bestWins: 1, bestLosses: 0, closes: false } });
    expect(open.join('\n')).toContain('bar met; a paired arm may be dispatched');
    expect(errorGapProblems({ ...report, scored: 0 })).toHaveLength(1);
  });
});
