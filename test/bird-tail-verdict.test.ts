import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TAIL_PROMPT_SLACK_TOKENS,
  TAIL_VERDICT_BARS,
  TAIL_VERDICT_LEFT,
  TAIL_VERDICT_SHAPES,
  describeTailVerdict,
  judgeTail,
  main,
  parseTailVerdictArgs,
  promptSlackTokens,
} from '../eval/bird/tail-verdict.js';
import type { TailVerdict } from '../eval/bird/tail-verdict.js';
import { TAIL_CANDIDATES, TAIL_CANDIDATE_SPECS } from '../eval/bird/tail.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-tail-verdict-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

const BASE_TOKENS = { prompt: 3694, cached: 3511, completion: 134 };

interface CaseSpec {
  readonly id: string;
  readonly passed: boolean;
  readonly reason: string;
}

function artifact(
  arm: string,
  cases: readonly CaseSpec[],
  tokens: { prompt: number; cached?: number; completion: number } = BASE_TOKENS,
  callsMean = 1,
): unknown {
  return {
    model: 'deepseek-chat',
    arms: [{ arm, tokens, calls: { mean: callsMean } }],
    cases: cases.map((entry) => ({ arm, ...entry })),
  };
}

/** Paired cases: `leftWrong` fail on `macsql-prompt`; `rightWrong` fail on the candidate. */
function pair(
  right: string,
  leftWrong: readonly number[],
  rightWrong: readonly number[],
  options: {
    readonly size?: number;
    readonly rightTokens?: { prompt: number; cached?: number; completion: number };
    readonly rightCallsMean?: number;
  } = {},
): { baseline: unknown; challenger: unknown } {
  const size = options.size ?? 200;
  const ids = Array.from({ length: size }, (_, index) => `q${String(index)}`);
  const left = ids.map((id, index) => ({
    id,
    passed: !leftWrong.includes(index),
    reason: leftWrong.includes(index) ? 'values' : 'match',
  }));
  const rightCases = ids.map((id, index) => ({
    id,
    passed: !rightWrong.includes(index),
    reason: rightWrong.includes(index) ? 'values' : 'match',
  }));
  return {
    baseline: artifact(TAIL_VERDICT_LEFT, left),
    challenger: artifact(
      right,
      rightCases,
      options.rightTokens ?? { prompt: 3670, cached: 3511, completion: 134 },
      options.rightCallsMean ?? 1,
    ),
  };
}

describe('the tail candidate verdict', () => {
  it('confirms tail-user-lead with a non-inferior lower bound and a lower bill', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0, 1], [1]);
    const verdict = judgeTail(challenger, baseline, { right: 'tail-user-lead' });
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.action).toBe('second-confirming-dispatch');
    expect(verdict.left).toBe(TAIL_VERDICT_LEFT);
    expect(verdict.right).toBe('tail-user-lead');
    expect(verdict.lever).toBe('userLeadOnly');
    expect(verdict.promptSlackTokens).toBe(TAIL_PROMPT_SLACK_TOKENS['tail-user-lead']);
    expect(verdict.examined).toBe(200);
    expect(verdict.wins).toBe(1);
    expect(verdict.losses).toBe(0);
    expect(verdict.both).toBe(198);
    expect(verdict.neither).toBe(1);
    expect(verdict.deltaPp).toBe(0.5);
    expect(verdict.lowerBoundPp).toBeGreaterThanOrEqual(TAIL_VERDICT_BARS.minLowerBoundPp);
    expect(verdict.budget).toMatchObject({
      leftPrompt: 3694,
      rightPrompt: 3670,
      leftBillBearing: 317,
      rightBillBearing: 293,
      promptRatio: 0.99,
      cachedShareDropPp: -0.62,
    });
    expect(verdict.budget?.billBearingRatio).toBeLessThan(1);
    expect(verdict.bars.map((bar) => [bar.bar, bar.passed])).toEqual([
      ['accuracy', true],
      ['cost', true],
      ['shapes', true],
    ]);
    expect(verdict.bars.find((bar) => bar.bar === 'cost')?.detail).toContain('prompt 0.99x (limit <= 1.00x)');
    expect(verdict.bars.find((bar) => bar.bar === 'cost')?.detail).not.toContain('+ 1 token');
    expect(verdict.shapes.map((shape) => shape.shape)).toEqual([...TAIL_VERDICT_SHAPES]);
    expect(verdict.problems).toEqual([]);
    const lines = describeTailVerdict(verdict);
    expect(lines[0]).toBe('tail verdict: confirm (macsql-prompt -> tail-user-lead; lever userLeadOnly)');
    expect(lines.some((line) => line.includes("before 'tail-user-lead' may move a default"))).toBe(true);
  });

  it('gives tail-closing-first one token of prompt slack, and fails above it', () => {
    const { baseline, challenger } = pair('tail-closing-first', [0, 1], [1], {
      rightTokens: { prompt: 3695, cached: 3540, completion: 134 },
    });
    const verdict = judgeTail(challenger, baseline, { right: 'tail-closing-first' });
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.lever).toBe('closingFirst');
    expect(verdict.promptSlackTokens).toBe(TAIL_PROMPT_SLACK_TOKENS['tail-closing-first']);
    expect(verdict.promptSlackTokens).toBe(1);
    expect(verdict.budget).toMatchObject({ leftPrompt: 3694, rightPrompt: 3695, promptRatio: 1, rightBillBearing: 289 });
    expect(verdict.bars.find((bar) => bar.bar === 'cost')?.detail).toContain('prompt 1.00x (limit <= 1.00x + 1 token)');
    expect(verdict.bars.find((bar) => bar.bar === 'cost')?.passed).toBe(true);

    const over = pair('tail-closing-first', [0, 1], [1], {
      rightTokens: { prompt: 3700, cached: 3545, completion: 134 },
    });
    const failed = judgeTail(over.challenger, over.baseline, { right: 'tail-closing-first' });
    expect(failed.verdict).toBe('close');
    expect(failed.bars.find((bar) => bar.bar === 'cost')?.passed).toBe(false);
    expect(failed.bars.find((bar) => bar.bar === 'cost')?.detail).toContain('limit <= 1.00x + 1 token');
  });

  it('closes the lever when accuracy, cost or a failure shape fails a bar', () => {
    const accuracy = pair('tail-user-lead', [], Array.from({ length: 8 }, (_, index) => index), { size: 20 });
    const closed = judgeTail(accuracy.challenger, accuracy.baseline, { right: 'tail-user-lead' });
    expect(closed.verdict).toBe('close');
    expect(closed.action).toBe('close-lever');
    expect(closed.bars.find((bar) => bar.bar === 'accuracy')?.passed).toBe(false);
    expect(describeTailVerdict(closed).some((line) => line.includes("retire 'userLeadOnly' into closed-levers"))).toBe(true);

    const expensive = pair('tail-user-lead', [], [], {
      size: 20,
      rightTokens: { prompt: 3670, cached: 3400, completion: 134 },
      rightCallsMean: 2,
    });
    const cost = judgeTail(expensive.challenger, expensive.baseline, { right: 'tail-user-lead' });
    expect(cost.verdict).toBe('close');
    expect(cost.bars.find((bar) => bar.bar === 'cost')?.passed).toBe(false);
    expect(cost.budget?.billBearingRatio).toBeGreaterThan(1);

    const ids = Array.from({ length: 20 }, (_, index) => `q${String(index)}`);
    const leftCases = ids.map((id, index) => ({
      id,
      passed: index !== 0,
      reason: index === 0 ? 'values' : 'match',
    }));
    const rightCases = ids.map((id, index) => ({
      id,
      passed: index > 1,
      reason: index <= 1 ? 'row-count' : 'match',
    }));
    const shaped = judgeTail(
      artifact('tail-user-lead', rightCases),
      artifact(TAIL_VERDICT_LEFT, leftCases),
      { right: 'tail-user-lead' },
    );
    expect(shaped.verdict).toBe('close');
    expect(shaped.bars.find((bar) => bar.bar === 'shapes')?.passed).toBe(false);
    expect(shaped.shapes.find((shape) => shape.shape === 'row-count')?.regressed).toBe(true);
    expect(shaped.shapes.find((shape) => shape.shape === 'values')?.deltaPp).toBe(-5);
  });

  it('returns unreadable for malformed or unpaired artifacts and refuses an unregistered arm', () => {
    const good = pair('tail-user-lead', [], []);
    const unreadable = (candidate: unknown, baseline: unknown = good.baseline): TailVerdict => {
      const verdict = judgeTail(candidate, baseline, { right: 'tail-user-lead' });
      expect(verdict.verdict).toBe('unreadable');
      expect(verdict.action).toBe('fix-artifact');
      return verdict;
    };
    expect(unreadable(null).problems[0]).toContain('challenger artifact must be an object');
    expect(unreadable({ arms: [], cases: [] }).problems[0]).toContain('no arm row');
    expect(unreadable({ arms: [{ arm: 'tail-user-lead' }] }).problems[0]).toContain('no cases array');
    expect(unreadable({ arms: [], cases: [{}] }, good.baseline).problems.join('|')).toContain('no arm row');
    expect(unreadable(artifact('tail-user-lead', [{ id: 'other', passed: true, reason: 'match' }])).problems[0]).toContain(
      'not paired',
    );
    expect(unreadable(good.challenger, null).problems.join('|')).toContain('baseline artifact must be an object');
    expect(() =>
      judgeTail(good.challenger, good.baseline, { right: 'card-lines-160' }),
    ).toThrow(/not a registered tail candidate/);
    expect(() =>
      judgeTail(good.challenger, good.baseline, { right: 'tail-user-lead', left: 'other-arm' }),
    ).not.toThrow();

    const zero = (arm: string) => ({
      arms: [{ arm, tokens: { prompt: 0, completion: 0 }, calls: { mean: 1 } }],
      cases: [{ arm, id: 'q', passed: true, reason: 'match' }],
    });
    const zeroVerdict = judgeTail(zero('tail-closing-first'), zero(TAIL_VERDICT_LEFT), {
      right: 'tail-closing-first',
    });
    expect(zeroVerdict.verdict).toBe('confirm');
    expect(zeroVerdict.budget).toMatchObject({ promptRatio: 0, billBearingRatio: 0, cachedShareDropPp: 0 });
  });

  it('parses flags and writes the verdict through injected and default sinks', () => {
    const directory = scratch();
    const { baseline, challenger } = pair('tail-user-lead', [0], [0]);
    const artifactPath = join(directory, 'tail.json');
    const baselinePath = join(directory, 'baseline.json');
    const out = join(directory, 'nested', 'verdict.json');
    writeFileSync(artifactPath, JSON.stringify(challenger));
    writeFileSync(baselinePath, JSON.stringify(baseline));
    const defaults = parseTailVerdictArgs([
      '--artifact',
      'a.json',
      '--baseline',
      'b.json',
      '--right',
      'tail-user-lead',
    ]);
    expect(defaults).toMatchObject({
      left: TAIL_VERDICT_LEFT,
      right: 'tail-user-lead',
      lever: 'userLeadOnly',
      json: false,
    });
    expect(defaults.out).toMatch(/eval[\\/]out[\\/]bird-tail-verdict\.json$/);
    expect(
      parseTailVerdictArgs([
        '--artifact',
        'a.json',
        '--baseline',
        'b.json',
        '--right',
        'tail-closing-first',
        '--left',
        'l',
        '--lever',
        'v',
        '--out',
        'o',
        '--json',
      ]),
    ).toEqual({
      artifact: 'a.json',
      baseline: 'b.json',
      out: 'o',
      left: 'l',
      right: 'tail-closing-first',
      lever: 'v',
      json: true,
    });
    expect(() => parseTailVerdictArgs([])).toThrow(/--artifact/);
    expect(() => parseTailVerdictArgs(['--artifact', 'a.json'])).toThrow(/--baseline/);
    expect(() => parseTailVerdictArgs(['--artifact', 'a.json', '--baseline', 'b.json'])).toThrow(/--right/);
    expect(() =>
      parseTailVerdictArgs(['--artifact', 'a.json', '--baseline', 'b.json', '--right', 'other']),
    ).toThrow(/not a registered tail candidate/);
    expect(() => parseTailVerdictArgs(['--artifact'])).toThrow(/needs a value/);
    expect(() => parseTailVerdictArgs(['--wat', 'x'])).toThrow(/unrecognized argument/);

    const lines: string[] = [];
    expect(
      main(['--artifact', artifactPath, '--baseline', baselinePath, '--right', 'tail-user-lead', '--out', out], {
        log: (line) => lines.push(line),
      }),
    ).toBe(0);
    expect(lines[0]).toContain('tail verdict: confirm');
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ verdict: 'confirm', examined: 200 });
    const jsonLines: string[] = [];
    expect(
      main(
        ['--artifact', artifactPath, '--baseline', baselinePath, '--right', 'tail-user-lead', '--out', out, '--json'],
        { log: (line) => jsonLines.push(line) },
      ),
    ).toBe(0);
    expect(JSON.parse(jsonLines.join('\n'))).toMatchObject({ verdict: 'confirm' });

    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(
      main([
        '--artifact',
        artifactPath,
        '--baseline',
        baselinePath,
        '--right',
        'tail-user-lead',
        '--out',
        join(directory, 'direct.json'),
      ]),
    ).toBe(0);
    expect(logged).toHaveBeenCalled();
    const writer = vi.fn((...args: Parameters<typeof writeFileSync>) => writeFileSync(...args));
    expect(
      main(['--artifact', artifactPath, '--baseline', baselinePath, '--right', 'tail-user-lead', '--out', out], {
        log: () => undefined,
        write: writer,
      }),
    ).toBe(0);
    expect(writer).toHaveBeenCalledOnce();

    const bad = join(directory, 'bad.json');
    writeFileSync(bad, JSON.stringify({ arms: [], cases: [] }));
    expect(
      main(['--artifact', bad, '--baseline', baselinePath, '--right', 'tail-user-lead', '--out', out], {
        log: () => undefined,
      }),
    ).toBe(1);
  });

  it('registers a slack for every pre-registered candidate and derives the lever from the candidate spec', () => {
    for (const candidate of TAIL_CANDIDATES) {
      expect(promptSlackTokens(candidate)).toBe(TAIL_PROMPT_SLACK_TOKENS[candidate]);
      expect(TAIL_CANDIDATE_SPECS[candidate].lever).toBeDefined();
    }
    expect(promptSlackTokens('tail-user-lead')).toBe(0);
    expect(promptSlackTokens('tail-closing-first')).toBe(1);
    expect(promptSlackTokens('card-lines-160')).toBe(0);
    expect(Object.keys(TAIL_PROMPT_SLACK_TOKENS).sort()).toEqual([...TAIL_CANDIDATES].sort());
  });
});
