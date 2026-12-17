import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  main,
  overAsked,
  parseArgs,
  reliabilityCensus,
  reliabilityVerdictOf,
  reviewReliability,
} from '../eval/nvbench2/reliability.js';

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nvbench2-reliability-'));
  dirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const artifact = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  split: 'test',
  model: 'deepseek-reasoner',
  asked: 10,
  failed: 2,
  truncated: 1,
  unparseable: 1,
  replayed: 0,
  reading: {
    questions: 8,
    f1: { 3: 0.5 },
    hit: { 3: 0.625 },
  },
  perQuestion: { questions: 8, hit: { 3: [1, 0, 1, 0, 1, 0, 1, 0] } },
  failureCodes: { NL2C_E_LLM_UNAVAILABLE: 2 },
  ...overrides,
});

describe('overAsked', () => {
  it('rescales a reported mean over the asked denominator and bounds the missing rows', () => {
    expect(overAsked(0.5, 8, 10)).toEqual({ floor: 0.4, ceiling: 0.6 });
    expect(overAsked(0.5, 10, 10)).toEqual({ floor: 0.5, ceiling: 0.5 });
    expect(overAsked(0.5, 12, 10)).toEqual({ floor: 0.6, ceiling: 0.6 });
  });

  it('returns zeros when no question was asked or scored', () => {
    expect(overAsked(0.5, 0, 10)).toEqual({ floor: 0, ceiling: 0 });
    expect(overAsked(0.5, 8, 0)).toEqual({ floor: 0, ceiling: 0 });
  });
});

describe('reliabilityCensus', () => {
  it('counts a dropped-failure artifact as a floor and states both ends of the interval', () => {
    const census = reliabilityCensus(artifact());
    expect(census.asked).toBe(10);
    expect(census.failed).toBe(2);
    expect(census.truncated).toBe(1);
    expect(census.unparseable).toBe(1);
    expect(census.scoredQuestions).toBe(8);
    expect(census.perQuestionQuestions).toBe(8);
    expect(census.missingRows).toBe(2);
    expect(census.f1At3Reported).toBe(0.5);
    expect(census.f1At3OverAsked).toBeCloseTo(0.4);
    expect(census.f1At3IfAllHit).toBeCloseTo(0.6);
    expect(census.hitAt3Reported).toBe(0.625);
    expect(census.hitAt3OverAsked).toBeCloseTo(0.5);
    expect(census.hitAt3IfAllHit).toBeCloseTo(0.7);
    expect(census.failureCodes).toEqual({ NL2C_E_LLM_UNAVAILABLE: 2 });
    expect(census.coversAsked).toBe(false);
    expect(census.status).toBe('floor');
  });

  it('calls a complete artifact a measurement', () => {
    const complete = artifact({
      asked: 8,
      failed: 0,
      truncated: 0,
      unparseable: 0,
      reading: { questions: 8, f1: { 3: 0.5 }, hit: { 3: 0.5 } },
      failureCodes: undefined,
    });
    const census = reliabilityCensus(complete);
    expect(census.missingRows).toBe(0);
    expect(census.coversAsked).toBe(true);
    expect(census.status).toBe('measurement');
    expect(census.failureCodes).toEqual({});
  });

  it('marks a complete reading with a short paired vector as a floor', () => {
    const shortVector = artifact({
      asked: 8,
      failed: 0,
      truncated: 0,
      reading: { questions: 8, f1: { 3: 0.5 }, hit: { 3: 0.5 } },
      perQuestion: { questions: 4, hit: { 3: [1, 0, 1, 0] } },
    });
    const census = reliabilityCensus(shortVector);
    expect(census.missingRows).toBe(0);
    expect(census.perQuestionQuestions).toBe(4);
    expect(census.coversAsked).toBe(false);
    expect(census.status).toBe('floor');
  });

  it('reads the question count from the hit vector when the field is absent and tolerates malformed shapes', () => {
    const fromVector = reliabilityCensus({
      asked: 4,
      reading: { questions: 4, f1: { 3: 0.25 }, hit: { 3: 0.5 } },
      perQuestion: { hit: { 3: [1, 0, 1, 0] } },
    });
    expect(fromVector.scoredQuestions).toBe(4);
    expect(fromVector.perQuestionQuestions).toBe(4);
    expect(fromVector.status).toBe('measurement');

    const malformed = reliabilityCensus({
      asked: -3,
      failed: 'many',
      truncated: Number.NaN,
      unparseable: null,
      replayed: undefined,
      reading: 'not-a-record',
      perQuestion: { questions: -1, hit: 'nope' },
      failureCodes: { NL2C_E_LLM_UNAVAILABLE: 0, NL2C_E_LLM_TRUNCATED: 'x', NL2C_E_LLM_REJECTED: 3 },
    });
    expect(malformed.asked).toBe(0);
    expect(malformed.failed).toBe(0);
    expect(malformed.truncated).toBe(0);
    expect(malformed.scoredQuestions).toBe(0);
    expect(malformed.perQuestionQuestions).toBe(0);
    expect(malformed.f1At3Reported).toBe(0);
    expect(malformed.failureCodes).toEqual({ NL2C_E_LLM_REJECTED: 3 });

    const noHitTable = reliabilityCensus({ asked: 2, reading: { f1: {} }, perQuestion: { questions: 2, hit: 5 } });
    expect(noHitTable.f1At3Reported).toBe(0);
    expect(noHitTable.hitAt3Reported).toBe(0);
    expect(noHitTable.perQuestionQuestions).toBe(2);

    const nonNumericScore = reliabilityCensus({ asked: 2, reading: { questions: 2, f1: { 3: 'half' } } });
    expect(nonNumericScore.f1At3Reported).toBe(0);

    const missingHitTable = reliabilityCensus({ asked: 2, perQuestion: { hit: {} } });
    expect(missingHitTable.perQuestionQuestions).toBe(0);
  });
});

describe('reviewReliability and verdict', () => {
  it('reads split and model from the artifact and defaults them when absent', () => {
    const dir = scratch();
    const full = join(dir, 'full.json');
    writeFileSync(full, JSON.stringify(artifact()));
    const review = reviewReliability(full, 'reasoner-test');
    expect(review.split).toBe('test');
    expect(review.model).toBe('deepseek-reasoner');
    expect(review.label).toBe('reasoner-test');
    expect(review.artifact).toBe(full);

    const bare = join(dir, 'bare.json');
    writeFileSync(bare, JSON.stringify({ asked: 0 }));
    const bareReview = reviewReliability(bare, 'bare');
    expect(bareReview.split).toBe('');
    expect(bareReview.model).toBe('');
    expect(bareReview.census.status).toBe('measurement');
  });

  it('names every arm below the bar and says when nothing is', () => {
    const dir = scratch();
    const floorPath = join(dir, 'floor.json');
    writeFileSync(floorPath, JSON.stringify(artifact()));
    const donePath = join(dir, 'done.json');
    writeFileSync(donePath, JSON.stringify(artifact({
      asked: 8,
      failed: 0,
      truncated: 0,
      reading: { questions: 8, f1: { 3: 0.5 }, hit: { 3: 0.5 } },
      perQuestion: { questions: 8, hit: { 3: [1, 0, 1, 0, 1, 0, 1, 0] } },
    })));
    const floor = reviewReliability(floorPath, 'reasoner-test');
    const done = reviewReliability(donePath, 'chat-test');

    const verdict = reliabilityVerdictOf([floor, done]);
    expect(verdict.action).toBe('re-dispatch');
    expect(verdict.labels).toEqual(['reasoner-test']);
    expect(verdict.reason).toContain('reasoner-test (2 missing of 10)');

    const clean = reliabilityVerdictOf([done]);
    expect(clean.action).toBe('measurement');
    expect(clean.labels).toEqual(['chat-test']);
    expect(clean.reason).toContain('every artifact covers');

    const empty = reliabilityVerdictOf([]);
    expect(empty.action).toBe('measurement');
    expect(empty.labels).toEqual([]);
  });
});

describe('CLI', () => {
  it('parses flags and refuses malformed ones', () => {
    expect(parseArgs(['--artifact', 'a=a.json', '--out', 'o.json'])).toEqual({
      labels: ['a'],
      artifacts: ['a.json'],
      out: 'o.json',
    });
    expect(() => parseArgs([])).toThrow('at least one');
    expect(() => parseArgs(['--artifact'])).toThrow('bad argument');
    expect(() => parseArgs(['--artifact', 'a=a.json'])).toThrow('--out');
    expect(() => parseArgs(['--out', 'o.json'])).toThrow('at least one');
    expect(() => parseArgs(['--artifact', '=a.json', '--out', 'o.json'])).toThrow('label=path');
    expect(() => parseArgs(['--artifact', 'a=', '--out', 'o.json'])).toThrow('label=path');
  });

  it('writes the report and logs one line per arm plus the verdict', () => {
    const dir = scratch();
    const path = join(dir, 'arm.json');
    writeFileSync(path, JSON.stringify(artifact()));
    const out = join(dir, 'report.json');
    const lines: string[] = [];
    const code = main(['--artifact', `arm=${path}`, '--out', out], (line) => lines.push(line));
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { reviews: unknown[]; verdict: { action: string } };
    expect(written.reviews).toHaveLength(1);
    expect(written.verdict.action).toBe('re-dispatch');
    expect(lines[0]).toContain('reliability arm: 8 scored of 10 asked');
    expect(lines[0]).toContain('floor');
    expect(lines[1]).toContain('verdict: re-dispatch (arm)');
  });

  it('logs to the console when no logger is passed', () => {
    const dir = scratch();
    const path = join(dir, 'arm.json');
    writeFileSync(path, JSON.stringify(artifact({
      asked: 8,
      failed: 0,
      truncated: 0,
      reading: { questions: 8, f1: { 3: 0.5 }, hit: { 3: 0.5 } },
      perQuestion: { questions: 8, hit: { 3: [1, 0, 1, 0, 1, 0, 1, 0] } },
    })));
    const out = join(dir, 'report.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main(['--artifact', `arm=${path}`, '--out', out])).toBe(0);
      expect(spy.mock.calls).toHaveLength(2);
      expect(String(spy.mock.calls[1]?.[0])).toContain('verdict: measurement (arm)');
    } finally {
      spy.mockRestore();
    }
  });
});
