import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SWEEP_BUDGETS,
  compressionOf,
  describeCardSweep,
  ledgerOf,
  main,
  readArmTokens,
  resolveCardSweepSettings,
  runCardSweep,
  sweepProblems,
} from '../eval/bird/card-sweep.js';
import type { CardSweepReport, SweepPoint } from '../eval/bird/card-sweep.js';
import { CHAIN_QUESTIONS, MINI_DB, writeChainBirdDataset } from './helpers/bird-dataset.js';
import { resolveLayout } from '../eval/bird/run.js';

const directories: string[] = [];

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-card-sweep-test-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

function chainArtifact(options: { readonly cases?: unknown; readonly arms?: unknown; readonly withStamp?: boolean } = {}): {
  readonly dir: string;
  readonly artifact: string;
} {
  const dir = scratch();
  writeChainBirdDataset(dir);
  const artifact = join(dir, 'artifact.json');
  const body: Record<string, unknown> = {
    ...(options.withStamp === false ? {} : { split: 'minidev', generatedAt: '2026-01-01T00:00:00Z' }),
    controls: { schemaLines: 400, tablesInPrompts: 4, tablesTotal: 4, truncatedPrompts: [] },
    cases:
      options.cases ??
      CHAIN_QUESTIONS.map((question) => ({ arm: 'macsql-prompt', id: question.id, gold: question.sql, asked: { db: MINI_DB } })),
    arms: options.arms ?? [{ arm: 'macsql-prompt', tokens: { prompt: 120, cached: 100, completion: 8 } }],
  };
  writeFileSync(artifact, JSON.stringify(body));
  return { dir, artifact };
}

function point(over: Partial<SweepPoint> = {}): SweepPoint {
  return {
    lines: 40,
    questions: 3,
    tables: 4,
    columns: 11,
    hiddenTables: 0,
    questionsHiding: 0,
    hiddenColumns: 0,
    questionsHidingColumn: 0,
    unmodelledColumns: 0,
    ownNames: 0,
    cardCharsMean: 100,
    cardTokensMean: 50,
    cardShareOfPromptPercent: 10,
    ...over,
  };
}

describe('the arm token ledger', () => {
  it('reads the arm mean and refuses a missing arm, missing ledger or impossible numbers', () => {
    const artifact = {
      arms: [
        { arm: 'other', tokens: { prompt: 10, cached: 0, completion: 1 } },
        { arm: 'macsql-prompt', tokens: { prompt: 120, cached: 100, completion: 8 } },
      ],
    };
    expect(readArmTokens(artifact, 'macsql-prompt')).toEqual({ prompt: 120, cached: 100, completion: 8 });
    expect(readArmTokens({ arms: [{ arm: 'macsql-prompt', tokens: { prompt: 120, completion: 8 } }] }, 'macsql-prompt')).toEqual({
      prompt: 120,
      cached: 0,
      completion: 8,
    });
    expect(() => readArmTokens(artifact, 'absent')).toThrow(/artifact has no arm absent/);
    expect(() => readArmTokens(null, 'macsql-prompt')).toThrow(/artifact has no arm/);
    expect(() => readArmTokens({ arms: [{ arm: 'macsql-prompt' }] }, 'macsql-prompt')).toThrow(/has no token ledger/);
    const bad = (tokens: Record<string, unknown>) => ({ arms: [{ arm: 'macsql-prompt', tokens }] });
    expect(() => readArmTokens(bad({ prompt: 0, cached: 0, completion: 1 }), 'macsql-prompt')).toThrow(/invalid token ledger/);
    expect(() => readArmTokens(bad({ prompt: 100, cached: 0, completion: -1 }), 'macsql-prompt')).toThrow(/invalid token ledger/);
    expect(() => readArmTokens(bad({ prompt: 100, cached: 101, completion: 1 }), 'macsql-prompt')).toThrow(/invalid token ledger/);
    expect(() => readArmTokens(bad({ prompt: 100, cached: 'x', completion: 1 }), 'macsql-prompt')).toThrow(/invalid token ledger/);
  });

  it('derives miss and bill-bearing means with the freshness definition', () => {
    expect(ledgerOf({ prompt: 3694, cached: 3511, completion: 134 })).toEqual({
      promptMean: 3694,
      cachedMean: 3511,
      completionMean: 134,
      missMean: 183,
      billBearingMean: 317,
    });
  });
});

describe('the card width sweep', () => {
  it('sweeps widths from the artifact, finds the smallest safe width and records the ledger', async () => {
    const { dir, artifact } = chainArtifact();
    const report = await runCardSweep({
      root: dir,
      artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: dir }, dir),
      budgets: [400, 2, 8, 11],
      out: join(dir, 'sweep.json'),
    });
    expect(report.split).toBe('minidev');
    expect(report.arm).toBe('macsql-prompt');
    expect(report.questions).toBe(3);
    expect(report.databases).toBe(1);
    expect(report.schemaTables).toBe(4);
    expect(report.schemaColumns).toBe(11);
    expect(report.ledger).toMatchObject({ promptMean: 120, cachedMean: 100, completionMean: 8, missMean: 20, billBearingMean: 28 });
    expect(report.points.map((entry) => entry.lines)).toEqual([2, 8, 11, 400]);
    const narrow = report.points[0]!;
    expect(narrow.hiddenTables).toBeGreaterThan(0);
    expect(narrow.questionsHiding).toBeGreaterThan(0);
    expect(narrow.cardTokensMean).toBeGreaterThan(0);
    expect(narrow.cardShareOfPromptPercent).toBeGreaterThan(0);
    expect(narrow.cardCharsMean).toBeGreaterThan(0);
    const narrow8 = report.points[1]!;
    expect(narrow8.hiddenTables).toBe(1);
    expect(narrow8.hiddenColumns).toBeGreaterThan(0);
    expect(narrow8.questionsHidingColumn).toBeGreaterThan(0);
    expect(report.points[2]!.hiddenTables).toBe(0);
    expect(report.points[2]!.hiddenColumns).toBe(0);
    expect(report.points[3]!.cardTokensMean).toBe(report.points[2]!.cardTokensMean);
    expect(report.safeLines).toBe(11);
    expect(report.compression).toEqual({
      widestLines: 400,
      cardTokensAtWidest: report.points[3]!.cardTokensMean,
      safeLines: 11,
      cardTokensAtSafe: report.points[2]!.cardTokensMean,
      deltaTokensMean: 0,
      shareOfPromptPercent: 0,
      shareOfBillBearingPercentCeiling: 0,
      shareOfBillBearingPercentFloor: 0,
      cachedSharePercent: 83.33,
      cachedPrefixPresent: true,
    });
    expect(report.verdict).toContain('the widest swept; no card tokens can be saved inside this sweep');
    expect(report.problems).toEqual([]);
    expect(describeCardSweep(report).join('\n')).toContain('ledger: prompt 120');
    expect(describeCardSweep(report).at(-1)).toBe(`  ${report.verdict}`);
  });

  it('prices the saved card tokens when a safe width sits below the widest', async () => {
    const { dir, artifact } = chainArtifact({
      cases: [{ arm: 'macsql-prompt', id: 1, gold: 'select count(*) from items', asked: { db: MINI_DB } }],
    });
    const report = await runCardSweep({
      root: dir,
      artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: dir }, dir),
      budgets: [1, 400],
    });
    expect(report.safeLines).toBe(1);
    expect(report.compression?.deltaTokensMean).toBeGreaterThan(0);
    expect(report.compression?.shareOfPromptPercent).toBeGreaterThan(0);
    expect(report.compression?.shareOfBillBearingPercentCeiling).toBeGreaterThan(0);
    expect(report.compression?.shareOfBillBearingPercentFloor).toBe(0);
    expect(report.compression?.cachedPrefixPresent).toBe(true);
    expect(report.verdict).toContain('no gold table or column is hidden');
    expect(report.verdict).toContain('tokens a question');
    expect(report.verdict).toContain('the bill-bearing saving floor is 0%');
    expect(report.verdict).toContain('the card precedes the question so the floor applies');
  });

  it('reports no safe width when every swept width hides a gold table', async () => {
    const { dir, artifact } = chainArtifact();
    const report = await runCardSweep({
      root: dir,
      artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: dir }, dir),
      budgets: [2, 4],
    });
    expect(report.safeLines).toBeNull();
    expect(report.compression).toBeNull();
    expect(report.verdict).toContain('no width in the sweep kept every gold table and column visible');
    expect(report.problems).toEqual([]);
  });

  it('handles an artifact with no matching questions and records it as a problem', async () => {
    const { dir, artifact } = chainArtifact({
      cases: [{ arm: 'other-arm', id: 1, gold: CHAIN_QUESTIONS[0]!.sql, asked: { db: MINI_DB } }],
      withStamp: false,
    });
    const report = await runCardSweep({
      root: dir,
      artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: dir }, dir),
      budgets: [40],
    });
    expect(report.questions).toBe(0);
    expect(report.verdict).toBe('no question was read');
    expect(report.problems).toContain('SWEEP: the 40-line reading has no question to read');
    expect(report.source).toEqual({ path: artifact });
    expect(report.split).toBe('minidev');
  });

  it('states that the ceiling applies when the artifact cached no prefix', async () => {
    const { dir, artifact } = chainArtifact({
      cases: [{ arm: 'macsql-prompt', id: 1, gold: 'select count(*) from items', asked: { db: MINI_DB } }],
      arms: [{ arm: 'macsql-prompt', tokens: { prompt: 120, cached: 0, completion: 8 } }],
    });
    const report = await runCardSweep({
      root: dir,
      artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: dir }, dir),
      budgets: [1, 400],
    });
    expect(report.compression?.cachedPrefixPresent).toBe(false);
    expect(report.compression?.shareOfBillBearingPercentFloor).toBe(
      report.compression?.shareOfBillBearingPercentCeiling,
    );
    expect(report.verdict).toContain('no prefix was cached so the ceiling applies');
  });

  it('refuses an invalid budget list, a missing database schema and a missing arm ledger', async () => {
    const { dir, artifact } = chainArtifact();
    const layout = resolveLayout({ BIRD_DATA: dir }, dir);
    await expect(runCardSweep({ root: dir, artifact, arm: 'macsql-prompt', layout, budgets: [] })).rejects.toThrow(/positive integers/);
    await expect(runCardSweep({ root: dir, artifact, arm: 'macsql-prompt', layout, budgets: [0] })).rejects.toThrow(/positive integers/);
    const missingDb = chainArtifact({
      cases: [{ arm: 'macsql-prompt', id: 1, gold: 'select count(*) from items', asked: { db: 'absent' } }],
    });
    await expect(
      runCardSweep({ root: missingDb.dir, artifact: missingDb.artifact, arm: 'macsql-prompt', layout: resolveLayout({ BIRD_DATA: missingDb.dir }, missingDb.dir) }),
    ).rejects.toThrow(/has no entry for absent/);
    await expect(
      runCardSweep({ root: dir, artifact, arm: 'unknown-arm', layout }),
    ).rejects.toThrow(/artifact has no arm unknown-arm/);
  });

  it('uses the default sweep budgets and keeps the default split when the artifact omits it', async () => {
    const { dir, artifact } = chainArtifact({ withStamp: false });
    const report = await runCardSweep({ root: dir, artifact, arm: 'macsql-prompt', layout: resolveLayout({ BIRD_DATA: dir }, dir) });
    expect(report.points.map((entry) => entry.lines)).toEqual([...SWEEP_BUDGETS]);
    expect(report.split).toBe('minidev');
    expect(report.source.path).toBe(artifact);
  });
});

describe('the sweep gates and compression arithmetic', () => {
  it('flags every contradiction a sweep must not publish', () => {
    expect(sweepProblems([], 4, 11)).toEqual(['SWEEP: no width was read']);
    const bad = [
      point({ lines: 10, questions: 0, tables: 5, columns: 12, hiddenTables: 1, questionsHiding: 0, cardTokensMean: 60 }),
      point({ lines: 10, tables: 4, columns: 11, hiddenTables: 1, questionsHiding: 1, cardTokensMean: 50 }),
      point({ lines: 20, tables: 3, columns: 10, hiddenTables: 2, questionsHiding: 1, cardTokensMean: 40 }),
    ];
    const problems = sweepProblems(bad, 4, 11);
    expect(problems).toEqual(
      expect.arrayContaining([
        'SWEEP: the 10-line reading has no question to read',
        'SWEEP: 10 lines printed 5 tables, more than the 4 the schemas hold',
        'SWEEP: 10 lines printed 12 columns, more than the 11 the schemas hold',
        'SWEEP: the 10-line reading hides 1 table(s) over 0 question(s)',
        'SWEEP: widths are not strictly ascending at 10 lines',
        'SWEEP: 20 lines printed fewer columns than 10 lines',
        'SWEEP: 20 lines hid more than 10 lines',
        'SWEEP: 20 lines estimated fewer card tokens than 10 lines',
      ]),
    );
  });

  it('returns null when no point is safe and differences against the widest when one is', () => {
    const ledger = ledgerOf({ prompt: 100, cached: 80, completion: 10 });
    expect(compressionOf([point({ hiddenTables: 1, questionsHiding: 1 })], ledger)).toBeNull();
    const safe = compressionOf(
      [point({ lines: 40, cardTokensMean: 30 }), point({ lines: 400, hiddenColumns: 0, cardTokensMean: 50 })],
      ledger,
    );
    expect(safe).toEqual({
      widestLines: 400,
      cardTokensAtWidest: 50,
      safeLines: 40,
      cardTokensAtSafe: 30,
      deltaTokensMean: 20,
      shareOfPromptPercent: 20,
      shareOfBillBearingPercentCeiling: 66.67,
      shareOfBillBearingPercentFloor: 0,
      cachedSharePercent: 80,
      cachedPrefixPresent: true,
    });
  });

  it('keeps the ceiling as a ceiling: an uncached artifact makes the floor equal the ceiling', () => {
    const uncached = ledgerOf({ prompt: 100, cached: 0, completion: 10 });
    const reading = compressionOf(
      [point({ lines: 40, cardTokensMean: 30 }), point({ lines: 400, hiddenColumns: 0, cardTokensMean: 50 })],
      uncached,
    );
    expect(reading).toMatchObject({
      shareOfBillBearingPercentCeiling: 18.18,
      shareOfBillBearingPercentFloor: 18.18,
      cachedSharePercent: 0,
      cachedPrefixPresent: false,
    });
    const emptyBill = compressionOf(
      [point({ lines: 40, cardTokensMean: 30 }), point({ lines: 400, hiddenColumns: 0, cardTokensMean: 50 })],
      ledgerOf({ prompt: 100, cached: 100, completion: 0 }),
    );
    expect(emptyBill).toMatchObject({ shareOfBillBearingPercentCeiling: 0, shareOfBillBearingPercentFloor: 0 });
  });

  it('freezes the round-405 card-lines-160 counterexample: a 37-token prompt cut is not a bill cut', () => {
    const ledger = ledgerOf({ prompt: 3694, cached: 3511, completion: 134 });
    expect(ledger.missMean).toBe(183);
    expect(ledger.billBearingMean).toBe(317);
    const reading = compressionOf(
      [point({ lines: 160, cardTokensMean: 1852.55, hiddenColumns: 0 }), point({ lines: 400, cardTokensMean: 1884.21, hiddenColumns: 0 })],
      ledger,
    );
    expect(reading).toMatchObject({
      safeLines: 160,
      widestLines: 400,
      deltaTokensMean: 31.66,
      shareOfPromptPercent: 0.86,
      shareOfBillBearingPercentFloor: 0,
      shareOfBillBearingPercentCeiling: 9.99,
      cachedSharePercent: 95.05,
      cachedPrefixPresent: true,
    });
  });
});

describe('the sweep command', () => {
  it('parses flags with defaults and refuses bad input', () => {
    const root = '/tmp/root';
    expect(resolveCardSweepSettings([], root, { BIRD_DATA: '/data' })).toMatchObject({
      root,
      artifact: join(root, 'eval/out/bird-eval.json'),
      arm: 'macsql-prompt',
      budgets: [...SWEEP_BUDGETS],
      out: join(root, 'eval/out', 'card-sweep-macsql-prompt-minidev.json'),
    });
    const custom = resolveCardSweepSettings(
      ['--artifact', '/a.json', '--arm', 'other', '--budgets', '20, 80', '--out', '/o.json'],
      root,
      { BIRD_DATA: '/data' },
    );
    expect(custom).toMatchObject({ artifact: '/a.json', arm: 'other', budgets: [20, 80], out: '/o.json' });
    expect(() => resolveCardSweepSettings(['--bogus'], root, {})).toThrow(/unrecognized argument --bogus/);
    expect(() => resolveCardSweepSettings(['--arm'], root, {})).toThrow(/--arm needs a value/);
    expect(() => resolveCardSweepSettings(['--budgets', '0,4'], root, {})).toThrow(/positive integers/);
    expect(() => resolveCardSweepSettings(['--budgets', 'x'], root, {})).toThrow(/positive integers/);
  });

  it('writes the report from the command line and returns one when problems are present', async () => {
    const { dir, artifact } = chainArtifact();
    const out = join(dir, 'nested', 'sweep.json');
    const logs: string[] = [];
    const spy = console.log;
    console.log = (line: string) => logs.push(line);
    try {
      const code = await main(['--artifact', artifact, '--budgets', '2,11,400', '--out', out], dir, { BIRD_DATA: dir });
      expect(code).toBe(0);
      const written = JSON.parse(readFileSync(out, 'utf8')) as CardSweepReport;
      expect(written.safeLines).toBe(11);
      expect(logs[0]).toContain('card-sweep · macsql-prompt');
      expect(logs.at(-1)).toContain(`written to ${out}`);
    } finally {
      console.log = spy;
    }
    const bad = { ...JSON.parse(readFileSync(out, 'utf8')) as CardSweepReport, problems: ['SWEEP: synthetic'] };
    const logs2: string[] = [];
    console.log = (line: string) => logs2.push(line);
    try {
      const code = await main(['--out', out], dir, { BIRD_DATA: dir }, { sweep: async () => bad });
      expect(code).toBe(1);
      expect(logs2.some((line) => line.includes('SWEEP: synthetic'))).toBe(true);
    } finally {
      console.log = spy;
    }
  });
});
