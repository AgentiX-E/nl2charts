import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildResidualReport,
  classifyFeedback,
  loadResidualShard,
  main,
  parseArgs,
  ResidualError,
  runCli,
} from '../eval/graph/repair-residual.js';
import type { ResidualShard } from '../eval/graph/repair-residual.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nl2charts-residual-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() ?? '', { recursive: true, force: true });
});

function shard(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    graph: 'g1',
    stage: 'full',
    tokens: { promptTokens: 400, completionTokens: 50, cachedPromptTokens: 100 },
    cases: [
      { qid: 'q1', outcome: 'failed', statement: 'MATCH (n) RETURN n', feedback: 'The statement ran and returned 2 row(s), columns: n.', fixed: true, reason: 'fixed' },
      { qid: 'q2', outcome: 'failed', statement: 'MATCH (n) RETURN n', feedback: 'The statement ran and returned no rows. Columns: (none).', fixed: false, reason: 'wrong' },
      { qid: 'q3', outcome: 'rejected', statement: 'MATCH (', feedback: 'The engine refused the statement: NL2C_E_ENGINE_FAILED', fixed: false, reason: 'engine-error' },
      { qid: 'q4', outcome: 'rejected', statement: '', feedback: 'no recorded statement', fixed: false, reason: 'unrepairable' },
      { qid: 'q5', outcome: 'failed', statement: 'MATCH (n) RETURN n', feedback: 'The statement ran and returned 1 row(s), columns: n.', fixed: false, reason: 'provider-error' },
    ],
    ...overrides,
  };
}

function shardFile(dir: string, name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

const SHARD_A: ResidualShard = {
  graph: 'g1',
  stage: 'full',
  selected: 5,
  fixed: 1,
  tokens: { promptTokens: 400, cachedPromptTokens: 100, completionTokens: 50 },
  cases: [
    { qid: 'q1', outcome: 'failed', fixed: true, reason: 'fixed', feedbackKind: 'rows' },
    { qid: 'q2', outcome: 'failed', fixed: false, reason: 'wrong', feedbackKind: 'no-rows' },
    { qid: 'q3', outcome: 'rejected', fixed: false, reason: 'engine-error', feedbackKind: 'engine-refused' },
    { qid: 'q4', outcome: 'rejected', fixed: false, reason: 'unrepairable', feedbackKind: 'other' },
    { qid: 'q5', outcome: 'failed', fixed: false, reason: 'provider-error', feedbackKind: 'rows' },
  ],
};

const SHARD_B: ResidualShard = {
  graph: 'g2',
  stage: 'full',
  selected: 1,
  fixed: 0,
  tokens: { promptTokens: 200, cachedPromptTokens: 0, completionTokens: 30 },
  cases: [{ qid: 'q6', outcome: 'passed', fixed: false, reason: 'wrong', feedbackKind: 'no-rows' }],
};

describe('feedback classification', () => {
  it('names the three failure shapes the prompt can show and keeps the rest as other', () => {
    expect(classifyFeedback('The engine refused the statement: NL2C_E_ENGINE_FAILED')).toBe('engine-refused');
    expect(classifyFeedback('The statement ran and returned no rows. Columns: (none).')).toBe('no-rows');
    expect(classifyFeedback('The statement ran and returned 679 row(s), columns: c.name. First rows: (x)')).toBe('rows');
    expect(classifyFeedback('no recorded statement')).toBe('other');
  });
});

describe('shard loading', () => {
  it('loads the recorded report fields and derives the per-case feedback kind', () => {
    const dir = tempDir();
    const path = shardFile(dir, 'a.json', shard());
    const loaded = loadResidualShard(path);
    expect(loaded.graph).toBe('g1');
    expect(loaded.stage).toBe('full');
    expect(loaded.selected).toBe(5);
    expect(loaded.fixed).toBe(1);
    expect(loaded.tokens).toEqual({ promptTokens: 400, cachedPromptTokens: 100, completionTokens: 50 });
    expect(loaded.cases.map((item) => item.feedbackKind)).toEqual(['rows', 'no-rows', 'engine-refused', 'other', 'rows']);
  });

  it('refuses a report that is not the expected shape, naming the reason', () => {
    const dir = tempDir();
    const write = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, body);
      return path;
    };
    expect(() => loadResidualShard(join(dir, 'missing.json'))).toThrow(/not JSON/);
    expect(() => loadResidualShard(write('array.json', '[]'))).toThrow('expected an object');
    expect(() => loadResidualShard(write('meta.json', JSON.stringify({ graph: 1, stage: 'full' })))).toThrow('graph and stage must be strings');
    expect(() => loadResidualShard(write('tokens.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: [] })))).toThrow('tokens must be an object');
    expect(() => loadResidualShard(write('cases.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: {}, cases: {} })))).toThrow('cases must be a list');
    expect(() =>
      loadResidualShard(write('case.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: {}, cases: [1] }))),
    ).toThrow('cases[0] is not an object');
    expect(() =>
      loadResidualShard(write('fields.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: {}, cases: [{ qid: 'q', outcome: 'failed' }] }))),
    ).toThrow('needs qid, outcome and reason strings');
    expect(() =>
      loadResidualShard(write('fixed.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: {}, cases: [{ qid: 'q', outcome: 'failed', reason: 'wrong', feedback: 'x' }] }))),
    ).toThrow('needs a feedback string and a fixed boolean');
    expect(() =>
      loadResidualShard(write('token.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: { promptTokens: -1, completionTokens: 0, cachedPromptTokens: 0 }, cases: [] }))),
    ).toThrow('tokens.promptTokens must be a non-negative number');
    expect(() =>
      loadResidualShard(write('token2.json', JSON.stringify({ graph: 'g', stage: 'full', tokens: { promptTokens: 'x', completionTokens: 0, cachedPromptTokens: 0 }, cases: [] }))),
    ).toThrow('tokens.promptTokens must be a non-negative number');
  });
});

describe('residual buckets and the second-round ceiling', () => {
  it('buckets the round-1 outcome and projects fixes, accuracy and cost from the measured rate', () => {
    const report = buildResidualReport([SHARD_A, SHARD_B], { total: 100, baselinePassed: 90 });
    expect(report.denominator).toBe(100);
    expect(report.baselinePassed).toBe(90);
    expect(report.stage).toBe('full');
    expect(report.selected).toBe(6);
    expect(report.fixed).toBe(1);
    expect(report.residual).toBe(5);
    expect(report.accuracyPercent).toBe(91);
    expect(report.residualByReason).toEqual({ wrong: 2, 'engine-error': 1, unrepairable: 1, 'provider-error': 1 });
    expect(report.buckets).toEqual([
      { feedbackKind: 'rows', selected: 2, fixed: 1, fixRate: 0.5, residual: 1, residualByReason: { 'provider-error': 1 } },
      { feedbackKind: 'no-rows', selected: 2, fixed: 0, fixRate: 0, residual: 2, residualByReason: { wrong: 2 } },
      { feedbackKind: 'engine-refused', selected: 1, fixed: 0, fixRate: 0, residual: 1, residualByReason: { 'engine-error': 1 } },
      { feedbackKind: 'other', selected: 1, fixed: 0, fixRate: 0, residual: 1, residualByReason: { unrepairable: 1 } },
    ]);
    expect(report.perGraph).toEqual({
      g1: { selected: 5, fixed: 1, residual: 4, actionableResidual: 3 },
      g2: { selected: 1, fixed: 0, residual: 1, actionableResidual: 1 },
    });
    expect(report.costProjection.promptTokensPerQuestion).toBe(100);
    expect(report.costProjection.cachedPromptTokensPerQuestion).toBe(16.6667);
    expect(report.costProjection.completionTokensPerQuestion).toBe(13.3333);
    expect(report.costProjection.projectedCny).toBe(0.0011);
    expect(report.costProjection.safetyCny).toBe(0.0016);
    expect(report.ceiling).toEqual({
      actionableResidual: 4,
      upperBoundFixes: 4,
      upperBoundAccuracyPercent: 95,
      firstRoundFixRate: 0.1667,
      expectedFixesAtFirstRoundRate: 1,
      expectedAccuracyPercent: 92,
      halfRateFixes: 0,
      halfRateAccuracyPercent: 91,
      requiredFixes: 1,
      requiredFixRate: 0.25,
      verdict: 'measure',
    });
  });

  it('closes when the round-1 rate cannot reach the bar and omits an absent feedback bucket', () => {
    const noOther: ResidualShard = { ...SHARD_A, cases: SHARD_A.cases.filter((item) => item.feedbackKind !== 'other') };
    const report = buildResidualReport([noOther, SHARD_B]);
    expect(report.buckets.map((bucket) => bucket.feedbackKind)).toEqual(['rows', 'no-rows', 'engine-refused']);
    expect(report.denominator).toBe(2348);
    expect(report.baselinePassed).toBe(2017);
    expect(report.ceiling.requiredFixes).toBe(24);
    expect(report.ceiling.verdict).toBe('close');
  });

  it('prices an unknown model as null rather than zero and handles a zero actionable residual', () => {
    const unpriced = buildResidualReport([SHARD_A], { model: 'no-such-model', total: 10, baselinePassed: 5 });
    expect(unpriced.costProjection.projectedCny).toBeNull();
    expect(unpriced.costProjection.safetyCny).toBeNull();
    expect(unpriced.ceiling.requiredFixRate).toBeGreaterThan(0);

    const noneActionable: ResidualShard = {
      ...SHARD_A,
      cases: [
        { qid: 'q1', outcome: 'failed', fixed: true, reason: 'fixed', feedbackKind: 'rows' },
        { qid: 'q4', outcome: 'rejected', fixed: false, reason: 'unrepairable', feedbackKind: 'other' },
      ],
    };
    const closed = buildResidualReport([noneActionable], { total: 10, baselinePassed: 5 });
    expect(closed.ceiling.actionableResidual).toBe(0);
    expect(closed.ceiling.requiredFixRate).toBe(0);
    expect(closed.ceiling.verdict).toBe('close');
  });

  it('refuses an empty shard list', () => {
    expect(() => buildResidualReport([])).toThrow(ResidualError);
    expect(() => buildResidualReport([], {})).toThrow('at least one shard report is required');
  });
});

describe('the command line', () => {
  it('parses shard paths, output and optional totals', () => {
    expect(parseArgs(['--shards', 'a.json,b.json', '--out', 'r.json'])).toEqual({ shards: ['a.json', 'b.json'], out: 'r.json' });
    expect(parseArgs(['--shards', 'a.json', '--out', 'r.json', '--total', '60', '--baseline', '41'])).toEqual({
      shards: ['a.json'],
      out: 'r.json',
      total: 60,
      baseline: 41,
    });
    expect(parseArgs(['--shards', ' a.json , ', '--out', 'r.json']).shards).toEqual(['a.json']);
  });

  it('refuses malformed options before reading any file', () => {
    expect(() => parseArgs(['--nope', 'x'])).toThrow('unknown option --nope');
    expect(() => parseArgs(['--shards'])).toThrow('--shards needs a value');
    expect(() => parseArgs(['--shards', '--out', 'r.json'])).toThrow('--shards needs a value');
    expect(() => parseArgs(['--out', 'r.json'])).toThrow('--shards is required');
    expect(() => parseArgs(['--shards', 'a.json'])).toThrow('--out is required');
    expect(() => parseArgs(['--shards', ', ,', '--out', 'r.json'])).toThrow('--shards names no report');
    expect(() => parseArgs(['--shards', 'a.json', '--out', 'r.json', '--total', '0'])).toThrow('--total needs a positive integer');
    expect(() => parseArgs(['--shards', 'a.json', '--out', 'r.json', '--baseline', '2.5'])).toThrow('--baseline needs a positive integer');
  });

  it('writes the report and logs the one-line readout', () => {
    const dir = tempDir();
    const a = shardFile(dir, 'a.json', shard());
    const b = shardFile(dir, 'b.json', {
      graph: 'g2',
      stage: 'full',
      tokens: { promptTokens: 200, completionTokens: 30, cachedPromptTokens: 0 },
      cases: [{ qid: 'q6', outcome: 'failed', statement: 'MATCH (n) RETURN n', feedback: 'The statement ran and returned no rows.', fixed: false, reason: 'wrong' }],
    });
    const out = join(dir, 'nested', 'residual.json');
    const lines: string[] = [];
    expect(runCli(['--shards', `${a},${b}`, '--out', out, '--total', '100', '--baseline', '90'], { log: (line) => lines.push(line) })).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { residual: number; ceiling: { verdict: string } };
    expect(report.residual).toBe(5);
    expect(report.ceiling.verdict).toBe('measure');
    expect(lines).toEqual([
      'residual: 5 of 6 selected (fixed 1, 91.00%); actionable 4; expected fixes at round-1 rate 1 (half rate 0); required for +1.0pp 1; verdict measure',
    ]);
  });

  it('refuses shards from two different stages', () => {
    const dir = tempDir();
    const a = shardFile(dir, 'a.json', shard());
    const b = shardFile(dir, 'b.json', shard({ graph: 'g2', stage: 'slice' }));
    expect(() => runCli(['--shards', `${a},${b}`, '--out', join(dir, 'r.json')], { log: () => undefined })).toThrow('shards mix stages: full, slice');
  });

  it('main delegates to the command line and the default log writes a line', () => {
    const dir = tempDir();
    const a = shardFile(dir, 'a.json', shard());
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(main(['--shards', a, '--out', join(dir, 'r.json')])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain('residual: 4 of 5 selected');
    } finally {
      spy.mockRestore();
    }
  });
});
