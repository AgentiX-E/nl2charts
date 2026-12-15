/**
 * The residual coverage audit: every failing BIRD dev case carries exactly one of the five
 * closed shapes, and every shape names a closed lever.
 *
 * The fixture runs a real SQLite database through the oracle subprocess and builds one case per
 * shape (`values` twice, `row-count`, `column-count`, `empty`, `error`, `scale`) plus a passing
 * case, an unknown question, an empty prediction, a failed gold and a retention fallback, so the
 * drops, the cross-tab and the uncovered-shape path are all exercised by real rows.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SHAPE_ORDER,
  describeResidualAudit,
  isEntry,
  main,
  residualAuditProblems,
  resolveResidualAuditSettings,
  runResidualAudit,
} from '../eval/bird/residual-audit.js';
import { SHIPPED_ARM } from '../eval/bird/presence.js';
import { resolveLayout } from '../eval/bird/run.js';
import { MINI_DB, MINI_GOLD, MINI_QUESTIONS, writeMiniBirdDataset } from './helpers/bird-dataset.js';
import type { ResidualAuditReport, ResidualAuditSettings } from '../eval/bird/residual-audit.js';

const LEVERS = 'eval/baseline/closed-levers.json';

const EXTRA = [
  { id: 8, question: 'What are the item prices?', gold: 'select price from items' },
  { id: 9, question: 'What are the item names?', gold: 'select name from items' },
  { id: 10, question: 'How many items for the error case?', gold: 'select count(*) from items' },
  { id: 11, question: 'What are the item prices for the scale case?', gold: 'select price from items' },
  { id: 12, question: 'Return one?', gold: 'select 1' },
  { id: 13, question: 'Broken gold?', gold: 'select * from missing_table' },
  { id: 14, question: 'How many items again?', gold: 'select count(*) from items' },
  { id: 15, question: 'Which items cost more than two?', gold: 'select name from items where price > 2' },
] as const;

function fixture(options: { readonly arm?: string; readonly scale?: boolean; readonly lean?: boolean } = {}): { dir: string; artifact: string } {
  const dir = mkdtempSync(join(tmpdir(), 'residual-audit-'));
  writeMiniBirdDataset(dir);
  const questions = JSON.parse(
    // The written questions file is the authority the oracle path reads.
    JSON.stringify([
      ...MINI_QUESTIONS.map((entry) => ({
        question_id: entry.id,
        db_id: MINI_DB,
        question: entry.question,
        evidence: '',
        SQL: entry.sql,
        difficulty: entry.difficulty,
      })),
      ...EXTRA.map((entry) => ({
        question_id: entry.id,
        db_id: MINI_DB,
        question: entry.question,
        evidence: '',
        SQL: entry.gold,
        difficulty: 'simple',
      })),
    ]),
  ) as Record<string, unknown>[];
  writeFileSync(join(dir, 'mini_dev_sqlite.json'), JSON.stringify(questions));
  const arm = options.arm ?? 'audit-arm';
  const cases: Record<string, unknown>[] = MINI_QUESTIONS.slice(0, 5).map((entry) => ({
    arm,
    id: entry.id,
    passed: true,
    reason: 'equal',
    sql: MINI_GOLD[entry.question],
  }));
  cases.push(
    { arm, id: 6, passed: false, reason: 'values', sql: 'select max(price) from items' },
    { arm, id: 15, passed: false, reason: 'values', sql: 'select name from items' },
    { arm, id: 8, passed: false, reason: 'column-count', sql: 'select price, name from items' },
    { arm, id: 9, passed: false, reason: 'values', sql: "select name from items where name = 'zzz'" },
    { arm, id: 10, passed: false, reason: null, errorKind: 'execution', sql: 'select nope from items' },
    ...(options.scale === true
      ? [{ arm, id: 11, passed: false, reason: 'values', sql: 'select price * 2 from items' }]
      : []),
    { arm, id: 14, passed: false, reason: 'values' },
    ...(options.lean === true
      ? []
      : [
          { arm, id: 12, passed: false, sql: '' },
          { arm, id: 13, passed: false, sql: 'select 1' },
          { arm, id: 99, passed: false, sql: 'select 1' },
        ]),
  );
  const artifact = join(dir, 'bird-eval.json');
  writeFileSync(artifact, JSON.stringify({
    split: 'minidev',
    cases,
    failures: { [arm]: [{ id: 14, predicted: 'select 1' }] },
  }));
  return { dir, artifact };
}

function settingsFor(fixtureDir: string, artifact: string, levers = LEVERS): ResidualAuditSettings {
  return {
    root: fixtureDir,
    artifact,
    arm: 'audit-arm',
    layout: {
      ...resolveLayout({}, fixtureDir),
      split: 'minidev' as const,
      questionsFile: join(fixtureDir, 'mini_dev_sqlite.json'),
      tablesFile: join(fixtureDir, 'dev_tables.json'),
      databaseRoot: join(fixtureDir, 'dev_databases'),
      oracleScript: 'eval/bird/oracle.py',
      out: join(fixtureDir, 'eval', 'out'),
    },
    levers,
    out: join(fixtureDir, 'residual-audit.json'),
  };
}

describe('the settings', () => {
  it('defaults the arm, output path and lever registry and accepts explicit flags', () => {
    const root = '/tmp/root';
    const defaults = resolveResidualAuditSettings({}, ['artifact.json'], root);
    expect(defaults.arm).toBe(SHIPPED_ARM);
    expect(defaults.out).toBe(join(defaults.layout.out, `residual-audit-${SHIPPED_ARM}.json`));
    expect(defaults.levers).toBe(join(root, LEVERS));
    const explicit = resolveResidualAuditSettings(
      {},
      ['artifact.json', '--arm', 'custom', '--out', '/tmp/o.json', '--levers', '/tmp/l.json'],
      root,
    );
    expect(explicit.arm).toBe('custom');
    expect(explicit.out).toBe('/tmp/o.json');
    expect(explicit.levers).toBe('/tmp/l.json');
  });

  it('refuses a missing artifact and flags without values', () => {
    expect(() => resolveResidualAuditSettings({}, [], '/tmp/root')).toThrow(/usage: residual-audit/);
    expect(() => resolveResidualAuditSettings({}, ['artifact.json', '--arm'], '/tmp/root')).toThrow(/--arm needs a name/);
    expect(() => resolveResidualAuditSettings({}, ['artifact.json', '--out'], '/tmp/root')).toThrow(/--out needs a path/);
    expect(() => resolveResidualAuditSettings({}, ['artifact.json', '--levers'], '/tmp/root')).toThrow(/--levers needs a path/);
  });
});

describe('runResidualAudit', () => {
  it('classifies every failing case into one shape, cross-tabs the artifact reason and finds no unread axis', async () => {
    const { dir, artifact } = fixture();
    const report = await runResidualAudit(settingsFor(dir, artifact));
    expect(report.split).toBe('minidev');
    expect(report.arm).toBe('audit-arm');
    expect(report.scored).toBe(11);
    expect(report.passed).toBe(5);
    expect(report.failing).toBe(6);
    expect(report.shapes).toEqual({
      error: 1,
      empty: 1,
      'row-count': 1,
      'column-count': 1,
      scale: 0,
      values: 2,
    });
    expect(report.reported).toEqual({ equal: 5, values: 4, 'column-count': 1, error: 1 });
    expect(report.crossTab['row-count']).toEqual({ values: 1 });
    expect(report.crossTab['error']).toEqual({ error: 1 });
    expect(report.crossTab['column-count']).toEqual({ 'column-count': 1 });
    expect(report.drops).toEqual({ unknownQuestion: 1, emptyPrediction: 1, goldFailed: 1 });
    expect(report.unclassified).toBe(0);
    expect(report.uncovered).toEqual([]);
    expect(report.levers).toEqual({
      error: 'bird-error-rewrite',
      empty: 'shape-rewrite',
      'row-count': 'shape-rewrite',
      'column-count': 'shape-rewrite',
      scale: null,
      values: 'values-rewrite',
    });
  });

  it('counts a missing failures block as an empty prediction instead of crashing', async () => {
    const { dir, artifact } = fixture();
    const body = JSON.parse(readFileSync(artifact, 'utf8')) as Record<string, unknown>;
    delete body.failures;
    writeFileSync(artifact, JSON.stringify(body));
    const report = await runResidualAudit(settingsFor(dir, artifact));
    expect(report.drops).toEqual({ unknownQuestion: 1, emptyPrediction: 2, goldFailed: 1 });
    expect(report.failing).toBe(5);
  });

  it('reports a populated scale shape as unread because no closed lever priced it', async () => {
    const { dir, artifact } = fixture({ scale: true });
    const report = await runResidualAudit(settingsFor(dir, artifact));
    expect(report.shapes.scale).toBe(1);
    expect(report.crossTab['scale']).toEqual({ values: 1 });
    expect(report.uncovered).toEqual(['scale']);
    expect(report.levers.scale).toBeNull();
    expect(residualAuditProblems(report)).toContain('RESIDUALAUDIT: shapes without a closed lever: scale');
  });

  it('refuses an unread shape when the registry lacks its lever', async () => {
    const { dir, artifact } = fixture();
    const levers = join(dir, 'levers.json');
    writeFileSync(levers, JSON.stringify({
      levers: [
        { id: 'values-rewrite', domain: 'text2sql' },
        { id: 'shape-rewrite', domain: 'text2sparql' },
      ],
    }));
    const report = await runResidualAudit(settingsFor(dir, artifact, levers));
    expect(report.uncovered).toEqual(['error', 'empty', 'row-count', 'column-count']);
    expect(report.levers.empty).toBe('shape-rewrite');
    expect(residualAuditProblems(report)).toContain(
      'RESIDUALAUDIT: shapes without a closed lever: error, empty, row-count, column-count',
    );
  });
});

describe('the report lines and problems', () => {
  const baseReport = (overrides: Partial<ResidualAuditReport> = {}): ResidualAuditReport => ({
    split: 'dev',
    arm: 'macsql-prompt',
    artifact: 'a.json',
    scored: 10,
    passed: 5,
    failing: 5,
    shapes: { error: 1, empty: 1, 'row-count': 1, 'column-count': 1, scale: 0, values: 1 },
    reported: { values: 3, 'column-count': 1, error: 1 },
    crossTab: {},
    drops: { unknownQuestion: 0, emptyPrediction: 0, goldFailed: 0 },
    levers: { error: 'bird-error-rewrite', empty: 'shape-rewrite', 'row-count': 'shape-rewrite', 'column-count': 'shape-rewrite', scale: null, values: 'values-rewrite' },
    uncovered: [],
    unclassified: 0,
    ...overrides,
  });

  it('prints the shape totals, the reported tally and the unread axes', () => {
    const lines = describeResidualAudit(baseReport());
    expect(lines[0]).toBe(
      'residual-audit dev · macsql-prompt: 10 scored, 5 passed, 5 failing; '
        + 'shapes: error 1, empty 1, row-count 1, column-count 1, scale 0, values 1',
    );
    expect(lines[1]).toBe('  reported: values 3, column-count 1, error 1; unclassified 0; unread axes: none');
    expect(SHAPE_ORDER).toEqual(['error', 'empty', 'row-count', 'column-count', 'scale', 'values']);
    const uncovered = describeResidualAudit(baseReport({ reported: {}, uncovered: ['scale', 'error'] }));
    expect(uncovered[1]).toContain('reported: none; unclassified 0; unread axes: scale, error');
    const clean = describeResidualAudit(baseReport({ reported: { equal: 5 } }));
    expect(clean[1]).toContain('reported: equal 5');
  });

  it('lists every problem a reading can have', () => {
    expect(residualAuditProblems(baseReport())).toEqual([]);
    const problems = residualAuditProblems(baseReport({
      scored: 0,
      drops: { unknownQuestion: 2, emptyPrediction: 0, goldFailed: 0 },
      unclassified: 1,
      uncovered: ['scale'],
    }));
    expect(problems).toEqual([
      'RESIDUALAUDIT: the artifact holds no scored case for this arm',
      'RESIDUALAUDIT: 2 cases name questions the loaded split does not hold',
      'RESIDUALAUDIT: 1 failing cases carry no shape',
      'RESIDUALAUDIT: shapes without a closed lever: scale',
    ]);
  });

  it('writes the report and returns zero on a clean reading and one on problems', async () => {
    const { dir, artifact } = fixture({ lean: true });
    const out = join(dir, 'out.json');
    const lines: string[] = [];
    const code = await main(
      [artifact, '--arm', 'audit-arm', '--out', out, '--levers', LEVERS],
      dir,
      { BIRD_DATA: dir },
      { log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    expect(lines[0]).toContain('residual-audit minidev · audit-arm: 11 scored, 5 passed, 6 failing');
    expect(lines[1]).toContain('unclassified 0; unread axes: none');
    expect(JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(out, 'utf8'))).failing).toBe(6);

    const partial = join(dir, 'partial.json');
    writeFileSync(partial, JSON.stringify({ levers: [{ id: 'values-rewrite', domain: 'text2sql' }] }));
    const failing = await main(
      [artifact, '--arm', 'audit-arm', '--out', out, '--levers', partial],
      dir,
      { BIRD_DATA: dir },
      { log: () => undefined },
    );
    expect(failing).toBe(1);
  });

  it('runs from the entry point on a clean reading and on a missing artifact', async () => {
    const { dir, artifact } = fixture({ lean: true });
    const savedArgv = process.argv.slice();
    const savedEnv = { BIRD_SPLIT: process.env.BIRD_SPLIT, BIRD_DATA: process.env.BIRD_DATA };
    const savedExit = process.exitCode;
    const out = join(dir, 'entry.json');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.BIRD_SPLIT = 'minidev';
    process.env.BIRD_DATA = dir;
    try {
      vi.resetModules();
      process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/residual-audit.ts'), artifact, '--arm', 'audit-arm', '--out', out, '--levers', resolve(LEVERS));
      await import('../eval/bird/residual-audit.js');
      await vi.waitFor(() => { expect(process.exitCode).toBe(0); });
      expect(JSON.parse(readFileSync(out, 'utf8')).failing).toBe(6);
      expect(log.mock.calls.flat().join('\n')).toContain('residual-audit minidev · audit-arm');

      vi.resetModules();
      process.exitCode = undefined;
      process.argv.splice(0, process.argv.length, 'node', resolve('eval/bird/residual-audit.ts'), join(dir, 'missing-artifact.json'));
      await import('../eval/bird/residual-audit.js');
      await vi.waitFor(() => { expect(process.exitCode).toBe(1); });
      expect(error.mock.calls.flat().join('\n')).toContain('missing-artifact.json');
    } finally {
      process.argv.splice(0, process.argv.length, ...savedArgv);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.exitCode = savedExit;
      log.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });

  it('logs to the console by default and recognises its entry path', async () => {
    const { dir, artifact } = fixture({ lean: true });
    const out = join(dir, 'console.json');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await main([artifact, '--arm', 'audit-arm', '--out', out, '--levers', LEVERS], dir, { BIRD_DATA: dir });
      expect(code).toBe(0);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    expect(isEntry(undefined, 'file:///x.js')).toBe(false);
    expect(isEntry('/tmp/not-the-module.mjs', import.meta.url)).toBe(false);
  });
});
