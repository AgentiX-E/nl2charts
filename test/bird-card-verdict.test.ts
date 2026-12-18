import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_BARS,
  CARD_LEFT,
  CARD_RIGHT,
  CARD_SHAPES,
  describeCard,
  judgeCard,
  main,
  parseArgs,
} from '../eval/bird/card-verdict.js';
import type { CardVerdict } from '../eval/bird/card-verdict.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-card-verdict-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

interface CaseSpec {
  readonly id: string;
  readonly passed: boolean;
  readonly reason: string;
}

function artifact(
  arm: string,
  cases: readonly CaseSpec[],
  tokens: { prompt: number; cached: number; completion: number } = { prompt: 1000, cached: 900, completion: 100 },
  callsMean = 1,
): unknown {
  return {
    model: 'deepseek-chat',
    arms: [{ arm, tokens, calls: { mean: callsMean } }],
    cases: cases.map((entry) => ({ arm, ...entry })),
  };
}

/** 20 paired cases: `leftWrong` are wrong on the baseline; `rightWrong` are wrong on the challenger. */
function pair(
  leftWrong: readonly number[],
  rightWrong: readonly number[],
  size = 20,
): { baseline: unknown; challenger: unknown } {
  const ids = Array.from({ length: size }, (_, index) => `q${String(index)}`);
  const left = ids.map((id, index) => ({
    id,
    passed: !leftWrong.includes(index),
    reason: leftWrong.includes(index) ? 'values' : 'match',
  }));
  const right = ids.map((id, index) => ({
    id,
    passed: !rightWrong.includes(index),
    reason: rightWrong.includes(index) ? 'values' : 'match',
  }));
  return {
    baseline: artifact(CARD_LEFT, left),
    challenger: artifact(CARD_RIGHT, right, { prompt: 965, cached: 875, completion: 95 }),
  };
}

describe('card-lines-160 verdict', () => {
  it('confirms a non-inferior challenger with a lower bill and unchanged shapes', () => {
    const { baseline, challenger } = pair([0, 1], [1], 200);
    const verdict = judgeCard(challenger, baseline);
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.action).toBe('second-confirming-dispatch');
    expect(verdict.examined).toBe(200);
    expect(verdict.wins).toBe(1);
    expect(verdict.losses).toBe(0);
    expect(verdict.both).toBe(198);
    expect(verdict.neither).toBe(1);
    expect(verdict.deltaPp).toBe(0.5);
    expect(verdict.lowerBoundPp).toBeGreaterThanOrEqual(CARD_BARS.minLowerBoundPp);
    expect(verdict.budget).toMatchObject({ leftBillBearing: 200, rightBillBearing: 185, promptRatio: 0.97 });
    expect(verdict.bars.map((bar) => [bar.bar, bar.passed])).toEqual([
      ['accuracy', true],
      ['cost', true],
      ['shapes', true],
    ]);
    expect(verdict.shapes.map((shape) => shape.shape)).toEqual([...CARD_SHAPES]);
    expect(verdict.problems).toEqual([]);
    const lines = describeCard(verdict);
    expect(lines[0]).toContain('card verdict: confirm');
    expect(lines.some((line) => line.includes('second confirming dispatch'))).toBe(true);
  });

  it('closes the lever when the lower bound or the bill bar fails, and names regressed shapes', () => {
    const accuracyPair = pair([], Array.from({ length: 8 }, (_, index) => index));
    const accuracyFail = judgeCard(accuracyPair.challenger, accuracyPair.baseline);
    expect(accuracyFail.verdict).toBe('close');
    expect(accuracyFail.action).toBe('close-lever');
    expect(accuracyFail.bars.find((bar) => bar.bar === 'accuracy')?.passed).toBe(false);
    expect(describeCard(accuracyFail).some((line) => line.includes('forbids a second dispatch'))).toBe(true);

    const { baseline } = pair([], []);
    const expensive = artifact(CARD_RIGHT, Array.from({ length: 20 }, (_, index) => ({
      id: `q${String(index)}`,
      passed: true,
      reason: 'match',
    })), { prompt: 1000, cached: 800, completion: 110 });
    const costFail = judgeCard(expensive, baseline);
    expect(costFail.verdict).toBe('close');
    expect(costFail.bars.find((bar) => bar.bar === 'cost')?.passed).toBe(false);
    expect(costFail.budget?.billBearingRatio).toBeGreaterThan(1);

    const shapedLeft = Array.from({ length: 20 }, (_, index) => ({
      id: `q${String(index)}`,
      passed: index >= 2,
      reason: index < 2 ? 'values' : 'match',
    }));
    const shapedRight = Array.from({ length: 20 }, (_, index) => ({
      id: `q${String(index)}`,
      passed: index >= 2,
      reason: index < 2 ? 'row-count' : 'match',
    }));
    const shapeFail = judgeCard(
      artifact(CARD_RIGHT, shapedRight, { prompt: 1000, cached: 900, completion: 99 }),
      artifact(CARD_LEFT, shapedLeft),
    );
    expect(shapeFail.bars.find((bar) => bar.bar === 'shapes')?.passed).toBe(false);
    expect(shapeFail.shapes.find((shape) => shape.shape === 'row-count')?.regressed).toBe(true);
  });

  it('reports an unreadable artifact for every malformed shape and for unpaired ids', () => {
    const caseRow = { arm: CARD_RIGHT, id: 'q', passed: true, reason: 'match' };
    const good = artifact(CARD_RIGHT, [{ id: 'q', passed: true, reason: 'match' }]);
    const base = artifact(CARD_LEFT, [{ id: 'q', passed: true, reason: 'match' }]);
    const unreadable = (candidate: unknown, baseline: unknown = base): CardVerdict => {
      const verdict = judgeCard(candidate, baseline);
      expect(verdict.verdict).toBe('unreadable');
      expect(verdict.action).toBe('fix-artifact');
      return verdict;
    };
    expect(unreadable(null).problems[0]).toContain('challenger artifact must be an object');
    expect(unreadable({ arms: [], cases: [] }).problems[0]).toContain('no arm row');
    expect(unreadable({}).problems[0]).toContain('no arms array');
    expect(unreadable({ arms: [{ arm: CARD_RIGHT }] }).problems[0]).toContain('no cases array');
    expect(unreadable({ arms: [{ arm: CARD_RIGHT }], cases: [] }).problems[0]).toContain('carries no tokens');
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: {} }], cases: [] }).problems[0]).toContain('no prompt/completion');
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: { prompt: 1, completion: 1 } }], cases: [] }).problems[0]).toContain(
      'no mean call count',
    );
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: { prompt: 1, completion: 1 }, calls: { mean: 1 } }], cases: [null] }).problems[0]).toContain(
      'must be an object',
    );
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: { prompt: 1, completion: 1 }, calls: { mean: 1 } }], cases: [{ arm: CARD_RIGHT, id: null }] }).problems[0]).toContain(
      'id must be a string or number',
    );
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: { prompt: 1, completion: 1 }, calls: { mean: 1 } }], cases: [caseRow, caseRow] }).problems[0]).toContain(
      'duplicate case id',
    );
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: { prompt: 1, completion: 1 }, calls: { mean: 1 } }], cases: [{ ...caseRow, passed: 'yes' }] }).problems[0]).toContain(
      'passed must be a boolean',
    );
    expect(unreadable({ arms: [{ arm: CARD_RIGHT, tokens: { prompt: 1, completion: 1 }, calls: { mean: 1 } }], cases: [] }).problems[0]).toContain(
      'holds no case',
    );
    expect(unreadable(artifact(CARD_RIGHT, [{ id: 'other', passed: true, reason: 'match' }])).problems[0]).toContain('not paired');
    expect(unreadable(good, artifact(CARD_LEFT, [{ id: 'other', passed: true, reason: 'match' }])).problems[0]).toContain('not paired');
    expect(unreadable(good, null).problems.join('|')).toContain('baseline artifact must be an object');
    // A missing cached count defaults to zero; a missing completion is refused.
    expect(
      judgeCard(
        { arms: [{ arm: CARD_RIGHT, tokens: { prompt: 9, completion: 9 }, calls: { mean: 1 } }], cases: [caseRow] },
        { arms: [{ arm: CARD_LEFT, tokens: { prompt: 10, completion: 10 }, calls: { mean: 1 } }], cases: [{ ...caseRow, arm: CARD_LEFT }] },
      ).verdict,
    ).toBe('confirm');
  });

  it('handles zero-prompt arms, foreign-arm cases and missing reasons without guessing', () => {
    const zero = (arm: string) => ({
      arms: [{ arm, tokens: { prompt: 0, completion: 0 }, calls: { mean: 1 } }],
      cases: [{ arm, id: 'q', passed: true, reason: 'match' }],
    });
    const verdict = judgeCard(zero(CARD_RIGHT), zero(CARD_LEFT));
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.budget).toMatchObject({ promptRatio: 0, billBearingRatio: 0, cachedShareDropPp: 0 });

    const challenger = {
      arms: [{ arm: CARD_RIGHT, tokens: { prompt: 9, completion: 9 }, calls: { mean: 1 } }],
      cases: [
        { arm: 'other', id: 'q', passed: false },
        { arm: CARD_RIGHT, id: 'q', passed: true },
      ],
    };
    const baseline = {
      arms: [{ arm: CARD_LEFT, tokens: { prompt: 10, completion: 10 }, calls: { mean: 1 } }],
      cases: [{ arm: CARD_LEFT, id: 'q', passed: true }],
    };
    expect(judgeCard(challenger, baseline).verdict).toBe('confirm');
  });

  it('parses flags and writes the verdict through injected and default sinks', () => {
    const directory = scratch();
    const { baseline, challenger } = pair([0], [0]);
    const artifactPath = join(directory, 'card.json');
    const baselinePath = join(directory, 'baseline.json');
    const out = join(directory, 'nested', 'verdict.json');
    writeFileSync(artifactPath, JSON.stringify(challenger));
    writeFileSync(baselinePath, JSON.stringify(baseline));
    const defaults = parseArgs(['--artifact', 'a.json', '--baseline', 'b.json']);
    expect(defaults).toMatchObject({ left: CARD_LEFT, right: CARD_RIGHT, lever: CARD_RIGHT, json: false });
    expect(defaults.out).toMatch(/eval[\\/]out[\\/]bird-card-verdict\.json$/);
    expect(parseArgs(['--artifact', 'a.json', '--baseline', 'b.json', '--left', 'l', '--right', 'r', '--lever', 'v', '--out', 'o', '--json'])).toEqual({
      artifact: 'a.json',
      baseline: 'b.json',
      out: 'o',
      left: 'l',
      right: 'r',
      lever: 'v',
      json: true,
    });
    expect(() => parseArgs([])).toThrow(/--artifact/);
    expect(() => parseArgs(['--artifact', 'a.json'])).toThrow(/--baseline/);
    expect(() => parseArgs(['--artifact'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--wat', 'x'])).toThrow(/unrecognized argument/);

    const lines: string[] = [];
    expect(main(['--artifact', artifactPath, '--baseline', baselinePath, '--out', out], { log: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toContain('card verdict: confirm');
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ verdict: 'confirm', examined: 20 });
    const jsonLines: string[] = [];
    expect(main(['--artifact', artifactPath, '--baseline', baselinePath, '--out', out, '--json'], {
      log: (line) => jsonLines.push(line),
    })).toBe(0);
    expect(JSON.parse(jsonLines.join('\n'))).toMatchObject({ verdict: 'confirm' });

    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(main(['--artifact', artifactPath, '--baseline', baselinePath, '--out', join(directory, 'direct.json')])).toBe(0);
    expect(logged).toHaveBeenCalled();
    const writer = vi.fn((...args: Parameters<typeof writeFileSync>) => writeFileSync(...args));
    expect(main(['--artifact', artifactPath, '--baseline', baselinePath, '--out', out], { log: () => undefined, write: writer })).toBe(0);
    expect(writer).toHaveBeenCalledOnce();

    const bad = join(directory, 'bad.json');
    writeFileSync(bad, JSON.stringify({ arms: [], cases: [] }));
    expect(main(['--artifact', bad, '--baseline', baselinePath, '--out', out], { log: () => undefined })).toBe(1);
  });
});

interface CardFrozenArm {
  readonly arm: string;
  readonly passed: number;
  readonly total: number;
  readonly tokens: { readonly prompt: number; readonly cached: number; readonly completion: number };
  readonly calls: { readonly mean: number };
}

interface CardFrozen {
  readonly questions: number;
  readonly model: string;
  readonly arms: readonly CardFrozenArm[];
  readonly shapes: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly verdict: CardVerdict;
}

function artifactFromFrozen(frozen: CardFrozen): unknown {
  const [left, right] = frozen.arms as [CardFrozenArm, CardFrozenArm];
  const { verdict } = frozen;
  const both = left.passed - verdict.losses;
  const neither = frozen.questions - verdict.wins - verdict.losses - both;
  const queue = (arm: CardFrozenArm): string[] => {
    const out: string[] = [];
    for (const [shape, count] of Object.entries(frozen.shapes[arm.arm] ?? {})) {
      if (shape === 'match') continue;
      for (let i = 0; i < count; i += 1) out.push(shape);
    }
    return out;
  };
  const leftQueue = queue(left);
  const rightQueue = queue(right);
  const cases: { arm: string; id: number; passed: boolean; reason: string }[] = [];
  let id = 0;
  const add = (leftShape: string, rightShape: string): void => {
    cases.push(
      { arm: left.arm, id, passed: leftShape === 'match', reason: leftShape },
      { arm: right.arm, id, passed: rightShape === 'match', reason: rightShape },
    );
    id += 1;
  };
  for (let i = 0; i < both; i += 1) add('match', 'match');
  for (let i = 0; i < verdict.wins; i += 1) add(leftQueue.shift() as string, 'match');
  for (let i = 0; i < verdict.losses; i += 1) add('match', rightQueue.shift() as string);
  for (let i = 0; i < neither; i += 1) add(leftQueue.shift() as string, rightQueue.shift() as string);
  if (leftQueue.length !== 0 || rightQueue.length !== 0) throw new Error('the frozen shape counts do not add up');
  const armRow = (arm: CardFrozenArm) => ({
    arm: arm.arm,
    tokens: arm.tokens,
    calls: { mean: arm.calls.mean },
  });
  return { model: frozen.model, arms: [armRow(left), armRow(right)], cases };
}

describe('the frozen reading of the dispatched card-lines-160 arm', () => {
  const frozen = JSON.parse(
    readFileSync(new URL('../eval/baseline/bird-card-160-dev.json', import.meta.url), 'utf8'),
  ) as CardFrozen;

  it('reproduces the recorded verdict from the frozen counts and shapes', () => {
    const verdict = judgeCard(artifactFromFrozen(frozen), artifactFromFrozen(frozen));
    expect(verdict).toEqual(frozen.verdict);
  });

  it('reproduces the recorded verdict against a baseline carrying the incumbent arm', () => {
    const leftArm = frozen.arms[0] as CardFrozenArm;
    const challenger = artifactFromFrozen(frozen);
    const rows = (challenger as { cases: { arm: string; id: number; passed: boolean; reason: string }[] }).cases;
    const baseline = {
      model: frozen.model,
      arms: [{ arm: CARD_LEFT, tokens: leftArm.tokens, calls: { mean: leftArm.calls.mean } }],
      cases: rows.filter((entry) => entry.arm === CARD_LEFT),
    };
    const verdict = judgeCard(challenger, baseline);
    expect(verdict).toEqual(frozen.verdict);
    expect(verdict.verdict).toBe('close');
    expect(verdict.action).toBe('close-lever');
    expect(verdict.wins).toBe(27);
    expect(verdict.losses).toBe(36);
    expect(verdict.bars.find((bar) => bar.bar === 'accuracy')?.passed).toBe(false);
    expect(verdict.bars.find((bar) => bar.bar === 'cost')?.passed).toBe(false);
    expect(verdict.bars.find((bar) => bar.bar === 'shapes')?.passed).toBe(true);
  });

  it('closes the retired lever in the registry with this run as its evidence', () => {
    const registry = JSON.parse(
      readFileSync(new URL('../eval/baseline/closed-levers.json', import.meta.url), 'utf8'),
    ) as { levers: readonly { id: string; verdict: string; evidence: string; domain: string }[] };
    const lever = registry.levers.find((entry) => entry.id === 'card-lines-160');
    expect(lever).toBeDefined();
    expect(lever?.verdict).toBe('closed');
    expect(lever?.domain).toBe('text2sql');
    expect(lever?.evidence).toContain('50228891544');
  });
});
