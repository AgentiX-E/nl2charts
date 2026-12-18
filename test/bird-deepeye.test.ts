import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEEPEYE_CLAIM,
  DEEPEYE_MODULES,
  DEFAULT_ARM,
  describeDeepEye,
  deepeyeCasesOf,
  loadPredictions,
  main,
  parseArgs,
  scoreDeepEye,
} from '../eval/bird/deepeye.js';
import type { DeepEyeCase, DeepEyeOverlap } from '../eval/bird/deepeye.js';
import type { Oracle } from '../eval/bird/oracle.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-deepeye-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

function caseRow(id: string, passed: boolean, sql: string, gold: string, db = 'demo'): DeepEyeCase {
  return { id, db, sql, gold, passed };
}

describe('reading DeepEye predictions and the frozen artifact', () => {
  it('parses a prediction map and refuses malformed entries', () => {
    const map = loadPredictions({ '0': 'SELECT 1', '1': 'SELECT 2' });
    expect(map.get('0')).toBe('SELECT 1');
    expect(map.size).toBe(2);
    expect(() => loadPredictions(null)).toThrow(/must be an object mapping/);
    expect(() => loadPredictions([])).toThrow(/must be an object mapping/);
    expect(() => loadPredictions({ '0': '' })).toThrow(/prediction for 0 must be a non-empty string/);
    expect(() => loadPredictions({ '0': 4 })).toThrow(/prediction for 0 must be a non-empty string/);
    expect(() => loadPredictions({})).toThrow(/holds no question/);
  });

  it('projects one arm out of the artifact and refuses rows a judge cannot run', () => {
    const raw = {
      cases: [
        { arm: 'macsql-prompt', id: '0', passed: true, sql: 'SELECT 1', gold: 'SELECT 1', asked: { db: 'a' } },
        { arm: 'other-arm', id: '9', passed: false, sql: 'SELECT 9', gold: 'SELECT 9', asked: { db: 'z' } },
        { arm: 'macsql-prompt', id: '1', passed: false, sql: 'SELECT 2', gold: 'SELECT 1', asked: { db: 'b' } },
      ],
    };
    const rows = deepeyeCasesOf(raw, 'macsql-prompt');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: '0', db: 'a', sql: 'SELECT 1', gold: 'SELECT 1', passed: true });
    expect(rows[1]?.passed).toBe(false);
    expect(() => deepeyeCasesOf(null, 'macsql-prompt')).toThrow(/artifact must be an object/);
    expect(() => deepeyeCasesOf([], 'macsql-prompt')).toThrow(/artifact must be an object/);
    expect(() => deepeyeCasesOf({}, 'macsql-prompt')).toThrow(/artifact.cases must be an array/);
    expect(() => deepeyeCasesOf({ cases: [null] }, 'macsql-prompt')).toThrow(/cases\[0\] must be an object/);
    expect(() => deepeyeCasesOf({ cases: [{ arm: 'x', id: '' }] }, 'x')).toThrow(/id must be a non-empty string/);
    expect(() => deepeyeCasesOf({ cases: [{ arm: 'x', id: '1', sql: 4 }] }, 'x')).toThrow(/sql must be a string/);
    expect(() => deepeyeCasesOf({ cases: [{ arm: 'x', id: '1', sql: 'S', gold: '' }] }, 'x')).toThrow(/gold must be a non-empty string/);
    expect(() => deepeyeCasesOf({ cases: [{ arm: 'x', id: '1', sql: 'S', gold: 'G', asked: {} }] }, 'x')).toThrow(/asked\.db must be a non-empty string/);
    expect(() => deepeyeCasesOf({ cases: [] }, 'macsql-prompt')).toThrow(/holds no case for arm macsql-prompt/);
  });
});

describe('scoring the DeepEye overlap', () => {
  const cases: DeepEyeCase[] = [
    caseRow('0', true, 'SELECT a FROM t WHERE x = 1', 'SELECT a FROM t WHERE x = 1'),
    caseRow('1', true, 'SELECT a FROM t WHERE x = 1', 'SELECT a FROM t WHERE x = 1'),
    caseRow('2', false, 'SELECT a FROM t WHERE x = 2', 'SELECT a FROM t WHERE x = 3'),
    caseRow('3', false, 'SELECT a, b FROM t', 'SELECT a FROM t'),
    caseRow('4', false, 'SELECT count(*) FROM t', 'SELECT sum(a) FROM t'),
    caseRow('5', false, 'SELECT a FROM t', 'SELECT a FROM t'),
  ];
  const predictions = new Map<string, string>([
    ['0', 'SELECT a FROM t WHERE x = 1'],
    ['1', 'SELECT a FROM wrong WHERE x = 1'],
    ['2', 'SELECT a FROM t WHERE x = 3'],
    ['3', 'SELECT a FROM t'],
    ['4', 'SELECT count(*) FROM t'],
  ]);

  const judge = async (_db: string, sql: string, gold: string): Promise<boolean> => sql === gold;

  it('counts the four overlap cells, missing predictions and shapes of our failures', async () => {
    const report = await scoreDeepEye(predictions, cases, judge);
    expect(report.arm).toBe(DEFAULT_ARM);
    expect(report.scored).toBe(6);
    expect(report.oursCorrect).toBe(2);
    // DeepEye is right on 0, 2, 3 (its statement equals gold) and wrong on 1 and 4; id 5 is missing.
    expect(report.deepEyeCorrect).toBe(3);
    expect(report.bothCorrect).toBe(1);
    expect(report.deepEyeOnly).toBe(2);
    expect(report.oursOnly).toBe(1);
    // The missing prediction is counted as both wrong so the four cells sum to `scored`.
    expect(report.bothWrong).toBe(2);
    expect(report.predictionsMissing).toBe(1);
    expect(report.oursAccuracyPercent).toBe(33.33);
    expect(report.deepEyeAccuracyPercent).toBe(50);
    expect(report.claimedDevEx).toBe(DEEPEYE_CLAIM.devEx);
    expect(report.measuredVsClaimedPp).toBe(round2(50 - DEEPEYE_CLAIM.devEx));
    // id 2 differs in predicate; id 3 differs in projection.
    expect(report.deepEyeOnlyBuckets.predicate).toBe(1);
    expect(report.deepEyeOnlyBuckets.projection).toBe(1);
    expect(report.deepEyeOnlyBuckets['table-set']).toBe(0);
    expect(report.cost.promptMultiple).toBe(6.28);
    expect(report.cost.billMultiple).toBe(146.28);
    expect(report.cost.ourBillBearingTokensPerCase).toBe(317);

    const lines = describeDeepEye(report);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('ours 2 (33.33%)');
    expect(lines[0]).toContain('DeepEye 3 (50%) measured against 74.5% claimed');
    expect(lines[1]).toContain('both correct 1, DeepEye-only 2, ours-only 1, both wrong 2');
    expect(lines[1]).toContain('predictions missing 1');
    expect(lines[2]).toContain('predicate 1');
    expect(lines[2]).toContain('projection 1');
    expect(lines[3]).toContain('146.28x bill-bearing');
  });

  it('keeps the denominator on misses and refuses an empty case list or empty bill', async () => {
    const missing = await scoreDeepEye(new Map(), cases.slice(0, 2), judge);
    expect(missing.predictionsMissing).toBe(2);
    expect(missing.deepEyeCorrect).toBe(0);
    expect(missing.deepEyeOnlyBuckets.predicate).toBe(0);
    expect(describeDeepEye(missing)[2]).toBe('DeepEye-only wins by our failing shape: none');
    await expect(scoreDeepEye(predictions, [], judge)).rejects.toThrow(/at least one case/);
    await expect(
      scoreDeepEye(predictions, cases, judge, { ourTokens: { prompt: 10, cached: 20, completion: 0 } }),
    ).rejects.toThrow(/positive bill-bearing/);
    const custom = await scoreDeepEye(predictions, cases, judge, {
      claimedDevEx: 70,
      ourTokens: { prompt: 100, cached: 0, completion: 50 },
    });
    expect(custom.claimedDevEx).toBe(70);
    expect(custom.cost.ourBillBearingTokensPerCase).toBe(150);
    expect(custom.measuredVsClaimedPp).toBe(-20);
  });

  it('lists every DeepEye module with its ablation and the local axis that owns it', () => {
    expect(DEEPEYE_MODULES).toHaveLength(7);
    const ids = DEEPEYE_MODULES.map((module) => module.id);
    expect(new Set(ids).size).toBe(7);
    for (const module of DEEPEYE_MODULES) {
      expect(module.ablationPp).toBeLessThan(0);
      expect(module.evidence.length).toBeGreaterThan(10);
      expect(['measured-closed', 'shipped', 'pre-registered', 'open']).toContain(module.status);
    }
    expect(DEEPEYE_MODULES.find((module) => module.id === 'icl-generation')?.ablationPp).toBe(-2.5);
    expect(DEEPEYE_MODULES.find((module) => module.id === 'tool-chain-revision')?.status).toBe('pre-registered');
  });
});

describe('the DeepEye command', () => {
  const artifact = {
    cases: [
      { arm: 'macsql-prompt', id: '0', passed: true, sql: 'SELECT 1', gold: 'SELECT 1', asked: { db: 'd' } },
      { arm: 'macsql-prompt', id: '1', passed: false, sql: 'SELECT 2', gold: 'SELECT 1', asked: { db: 'd' } },
    ],
  };
  const predictions = { '0': 'SELECT 1', '1': 'SELECT 1' };

  it('writes the overlap report through injected judging and logs every line', async () => {
    const directory = scratch();
    const predPath = join(directory, 'pred.json');
    const artPath = join(directory, 'art.json');
    const out = join(directory, 'nested', 'deepeye.json');
    writeFileSync(predPath, JSON.stringify(predictions));
    writeFileSync(artPath, JSON.stringify(artifact));
    const logs: string[] = [];
    const code = await main(
      ['--predictions', predPath, '--artifact', artPath, '--out', out],
      { log: (line) => logs.push(line), judge: async (_db, sql, gold) => sql === gold },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as DeepEyeOverlap;
    expect(written.scored).toBe(2);
    expect(written.oursCorrect).toBe(1);
    expect(written.deepEyeCorrect).toBe(2);
    expect(written.bothCorrect).toBe(1);
    expect(written.deepEyeOnly).toBe(1);
    expect(written.deepEyeOnlyBuckets.projection).toBe(1);
    expect(logs).toEqual(describeDeepEye(written));

    const armLogs: string[] = [];
    const customOut = join(directory, 'custom.json');
    await main(
      ['--predictions', predPath, '--artifact', artPath, '--arm', 'macsql-prompt', '--out', customOut],
      {
        log: (line) => armLogs.push(line),
        judge: async () => false,
        ourTokens: { prompt: 100, cached: 50, completion: 10 },
      },
    );
    const custom = JSON.parse(readFileSync(customOut, 'utf8')) as DeepEyeOverlap;
    expect(custom.deepEyeOnly).toBe(0);
    expect(custom.arm).toBe('macsql-prompt');
  });

  it('runs the real-judge path through an injected oracle with the default logger', async () => {
    const directory = scratch();
    const predPath = join(directory, 'pred.json');
    const artPath = join(directory, 'art.json');
    const out = join(directory, 'oracle.json');
    writeFileSync(predPath, JSON.stringify(predictions));
    writeFileSync(artPath, JSON.stringify(artifact));
    const oracle = {
      run: async () => ({ id: 'q', ok: true, columns: [], rows: [], ms: 0, us: 0 }),
      close: async () => {},
    } as unknown as Oracle;
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await main(
        ['--predictions', predPath, '--artifact', artPath, '--out', out],
        { oracle },
      );
      expect(code).toBe(0);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const written = JSON.parse(readFileSync(out, 'utf8')) as DeepEyeOverlap;
    // Empty result sets are equal in both statements, so both questions are judged correct.
    expect(written.deepEyeCorrect).toBe(2);
    expect(written.oursCorrect).toBe(1);
    expect(written.oursOnly).toBe(0);
    expect(written.deepEyeOnly).toBe(1);
  });

  it('parses its flags and refuses missing or unknown ones', () => {
    expect(parseArgs(['--predictions', 'p.json', '--artifact', 'a.json'])).toEqual({
      predictions: 'p.json',
      artifact: 'a.json',
      arm: DEFAULT_ARM,
      out: expect.stringContaining('bird-deepeye.json'),
    });
    expect(parseArgs(['--predictions', 'p.json', '--artifact', 'a.json', '--arm', 'x', '--out', '/tmp/o.json'])).toEqual({
      predictions: 'p.json',
      artifact: 'a.json',
      arm: 'x',
      out: '/tmp/o.json',
    });
    expect(() => parseArgs(['--nope', 'x'])).toThrow(/unrecognized argument --nope/);
    expect(() => parseArgs(['--predictions', '--artifact', 'a.json'])).toThrow(/--predictions needs a value/);
    expect(() => parseArgs(['--artifact', 'a.json'])).toThrow(/--predictions .* is required/);
    expect(() => parseArgs(['--predictions', 'p.json'])).toThrow(/--artifact .* is required/);
  });
});

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
