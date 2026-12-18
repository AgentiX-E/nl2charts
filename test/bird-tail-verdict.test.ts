import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FRESHNESS_LEDGER,
  TAIL_FRESHNESS_BARS,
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
const BASELINE_AT = '2026-12-15T08:00:00.000Z';
const CHALLENGER_AT = '2026-12-17T08:00:00.000Z';
const CANONICAL_AT = '2026-11-22T08:00:00.000Z';

interface ArtifactMeta {
  readonly generatedAt?: string;
  readonly model?: string;
  readonly servedModels?: readonly string[];
  readonly run?: string;
  readonly armServedModels?: readonly string[];
}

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
  meta: ArtifactMeta = {},
): unknown {
  const armRow: Record<string, unknown> = { arm, tokens, calls: { mean: callsMean } };
  if (meta.armServedModels !== undefined) {
    armRow.servedModels = Object.fromEntries(meta.armServedModels.map((model) => [model, cases.length]));
  }
  return {
    model: meta.model ?? 'deepseek-chat',
    generatedAt: meta.generatedAt ?? BASELINE_AT,
    provenance: { run: meta.run ?? null, workflow: 'bird-dev' },
    ...(meta.servedModels === undefined ? {} : { servedModels: meta.servedModels }),
    arms: [armRow],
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
    readonly baselineTokens?: { prompt: number; cached?: number; completion: number };
    readonly rightTokens?: { prompt: number; cached?: number; completion: number };
    readonly rightCallsMean?: number;
    readonly baselineMeta?: ArtifactMeta;
    readonly challengerMeta?: ArtifactMeta;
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
    baseline: artifact(TAIL_VERDICT_LEFT, left, options.baselineTokens ?? BASE_TOKENS, 1, {
      generatedAt: BASELINE_AT,
      ...options.baselineMeta,
    }),
    challenger: artifact(
      right,
      rightCases,
      options.rightTokens ?? { prompt: 3670, cached: 3511, completion: 134 },
      options.rightCallsMean ?? 1,
      { generatedAt: CHALLENGER_AT, ...options.challengerMeta },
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
      model: 'deepseek-chat',
      generatedAt: BASELINE_AT,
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
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineTokens: { prompt: 3694, cached: 3511, completion: 228 },
      baselineMeta: {
        generatedAt: '2026-12-16T08:00:00.000Z',
        run: '49772626932',
        armServedModels: ['deepseek-flash'],
      },
      challengerMeta: { armServedModels: ['deepseek-flash'] },
    });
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
      freshness: DEFAULT_FRESHNESS_LEDGER,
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

describe('baseline freshness gate', () => {
  /** The same-arm ledger recording the canonical run and the two December re-readings. */
  const ledger = {
    arm: TAIL_VERDICT_LEFT,
    readings: [
      { run: '44991167518', date: '2026-11-22', tokens: { prompt: 3694, cached: 3511, completion: 134 } },
      { run: '49462063252', date: '2026-12-15', tokens: { prompt: 3694, cached: 3511, completion: 229 } },
      { run: '49772626932', date: '2026-12-16', tokens: { prompt: 3694, cached: 3511, completion: 228 } },
    ],
  };

  it('refuses a stale canonical baseline outside the same-window limit by name', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: CANONICAL_AT, run: '44991167518' },
    });
    const verdict = judgeTail(challenger, baseline, { right: 'tail-user-lead' });
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.action).toBe('fix-artifact');
    expect(verdict.bars).toEqual([]);
    expect(verdict.shapes).toEqual([]);
    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain('stale-baseline');
    expect(verdict.problems[0]).toContain('25.0 day(s)');
    expect(verdict.problems[0]).toContain(`limit ${String(TAIL_FRESHNESS_BARS.maxBaselineAgeDays)} day(s)`);
    expect(verdict.freshness).toEqual({
      windowDays: TAIL_FRESHNESS_BARS.maxBaselineAgeDays,
      baselineAgeDays: 25,
      completionDriftTokens: null,
    });
    expect(describeTailVerdict(verdict).some((line) => line.includes('freshness: baseline age 25.0 day(s)'))).toBe(true);
  });

  it('refuses a missing or unparseable timestamp on either side of the pair', () => {
    const noBaseline = pair('tail-user-lead', [0], [0]);
    const dropped = { ...(noBaseline.baseline as Record<string, unknown>) };
    delete dropped.generatedAt;
    const missing = judgeTail(noBaseline.challenger, dropped, { right: 'tail-user-lead' });
    expect(missing.verdict).toBe('unreadable');
    expect(missing.problems.join('|')).toContain('baseline artifact has no valid generatedAt timestamp');

    const invalid = judgeTail(
      noBaseline.challenger,
      { ...(noBaseline.baseline as Record<string, unknown>), generatedAt: 'yesterday' },
      { right: 'tail-user-lead' },
    );
    expect(invalid.verdict).toBe('unreadable');
    expect(invalid.problems.join('|')).toContain('baseline artifact has no valid generatedAt timestamp');

    const badChallenger = { ...(noBaseline.challenger as Record<string, unknown>), generatedAt: 42 };
    const right = judgeTail(badChallenger, noBaseline.baseline, { right: 'tail-user-lead' });
    expect(right.verdict).toBe('unreadable');
    expect(right.problems.join('|')).toContain('challenger artifact has no valid generatedAt timestamp');
    expect(right.freshness?.baselineAgeDays).toBeNull();
    const lines = describeTailVerdict(right);
    expect(lines.some((line) => line.includes('baseline age unknown'))).toBe(true);
    expect(lines.some((line) => line.includes('completion drift not checked'))).toBe(true);
  });

  it('refuses a model swap and backend model drift between the two artifacts', () => {
    const swapped = pair('tail-user-lead', [0], [0], {
      challengerMeta: { model: 'deepseek-reasoner' },
    });
    const model = judgeTail(swapped.challenger, swapped.baseline, { right: 'tail-user-lead' });
    expect(model.verdict).toBe('unreadable');
    expect(model.problems.join('|')).toContain("model-mismatch: baseline model 'deepseek-chat' differs from challenger model 'deepseek-reasoner'");

    const drifted = pair('tail-user-lead', [0], [0], {
      baselineMeta: { armServedModels: ['deepseek-flash'] },
      challengerMeta: { armServedModels: ['deepseek-chat-1228'] },
    });
    const served = judgeTail(drifted.challenger, drifted.baseline, { right: 'tail-user-lead' });
    expect(served.verdict).toBe('unreadable');
    expect(served.problems.join('|')).toContain('served-model-drift: baseline served [deepseek-flash] vs challenger served [deepseek-chat-1228]');

    const same = pair('tail-user-lead', [0], [0], {
      baselineMeta: { armServedModels: ['deepseek-flash'] },
      challengerMeta: { armServedModels: ['deepseek-flash'] },
    });
    expect(judgeTail(same.challenger, same.baseline, { right: 'tail-user-lead' }).verdict).toBe('confirm');
  });

  it('refuses a stale completion baseline named by the same-arm ledger', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
      challengerMeta: { generatedAt: CHALLENGER_AT, run: '50316961319' },
    });
    const verdict = judgeTail(challenger, baseline, { right: 'tail-user-lead', freshnessLedger: ledger });
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.action).toBe('fix-artifact');
    expect(verdict.problems.join('|')).toContain('stale-completion-baseline');
    expect(verdict.problems.join('|')).toContain('run 44991167518 records completion 134');
    expect(verdict.problems.join('|')).toContain('newest same-arm reading (run 49772626932, 2026-12-16) records 228');
    expect(verdict.problems.join('|')).toContain('drift 94 > 10 tokens');
    expect(verdict.freshness).toMatchObject({ baselineAgeDays: 2, completionDriftTokens: 94 });
  });

  it('accepts the newest same-window baseline and reports its completion drift', () => {
    const { challenger } = pair('tail-user-lead', [0], [0], {
      challengerMeta: { generatedAt: CHALLENGER_AT, run: '50316961319' },
    });
    const freshBaseline = artifact(
      TAIL_VERDICT_LEFT,
      Array.from({ length: 200 }, (_, index) => ({
        id: `q${String(index)}`,
        passed: index !== 0,
        reason: index === 0 ? 'values' : 'match',
      })),
      { prompt: 3694, cached: 3511, completion: 229 },
      1,
      { generatedAt: CHALLENGER_AT, run: '49462063252' },
    );
    const verdict = judgeTail(challenger, freshBaseline, { right: 'tail-user-lead', freshnessLedger: ledger });
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.freshness).toEqual({ windowDays: 14, baselineAgeDays: 0, completionDriftTokens: 1 });
    expect(describeTailVerdict(verdict).some((line) => line.includes('completion drift 1 token(s)'))).toBe(true);
  });

  it('refuses a ledger whose own row disagrees with the baseline artifact or the arm', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    const wrongCompletion = {
      arm: TAIL_VERDICT_LEFT,
      readings: [{ run: '44991167518', tokens: { prompt: 3694, cached: 3511, completion: 150 } }],
    };
    const mismatch = judgeTail(challenger, baseline, { right: 'tail-user-lead', freshnessLedger: wrongCompletion });
    expect(mismatch.verdict).toBe('unreadable');
    expect(mismatch.problems.join('|')).toContain('completion-ledger-mismatch');

    const wrongArm = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: { ...ledger, arm: 'select-mixed-rule' },
    });
    expect(wrongArm.verdict).toBe('unreadable');
    expect(wrongArm.problems.join('|')).toContain("freshness-ledger-arm-mismatch: ledger tracks 'select-mixed-rule'");

    const malformed = judgeTail(challenger, baseline, { right: 'tail-user-lead', freshnessLedger: { arm: 'x' } });
    expect(malformed.verdict).toBe('unreadable');
    expect(malformed.problems.join('|')).toContain('freshness-ledger-unreadable: ledger must be an object with a readings array');
  });

  it('judges paired artifacts whose baseline is the newest ledger reading without a drift complaint', () => {
    const readings = Array.from({ length: 200 }, (_, index) => ({
      id: `q${String(index)}`,
      passed: index !== 0 && index !== 1,
      reason: index === 0 || index === 1 ? 'values' : 'match',
    }));
    const baseline = artifact(TAIL_VERDICT_LEFT, readings, { prompt: 3694, cached: 3511, completion: 228 }, 1, {
      generatedAt: '2026-12-16T08:00:00.000Z',
      run: '49772626932',
    });
    const challenger = artifact(
      'tail-user-lead',
      readings.map((entry, index) => ({ ...entry, passed: index !== 1 })),
      { prompt: 3670, cached: 3511, completion: 120 },
      1,
      { generatedAt: CHALLENGER_AT },
    );
    const verdict = judgeTail(challenger, baseline, { right: 'tail-user-lead', freshnessLedger: ledger });
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.freshness?.completionDriftTokens).toBe(0);
  });

  it('carries the freshness ledger through the CLI and refuses a stale baseline with exit 1', () => {
    const directory = scratch();
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    const artifactPath = join(directory, 'tail.json');
    const baselinePath = join(directory, 'baseline.json');
    const ledgerPath = join(directory, 'ledger.json');
    const out = join(directory, 'verdict.json');
    writeFileSync(artifactPath, JSON.stringify(challenger));
    writeFileSync(baselinePath, JSON.stringify(baseline));
    writeFileSync(ledgerPath, JSON.stringify(ledger));
    expect(parseTailVerdictArgs([
      '--artifact', 'a.json', '--baseline', 'b.json', '--right', 'tail-user-lead', '--freshness', ledgerPath,
    ]).freshness).toBe(ledgerPath);
    const lines: string[] = [];
    expect(
      main(
        [
          '--artifact', artifactPath, '--baseline', baselinePath, '--right', 'tail-user-lead',
          '--freshness', ledgerPath, '--out', out,
        ],
        { log: (line) => lines.push(line) },
      ),
    ).toBe(1);
    expect(lines.some((line) => line.includes('problem: stale-completion-baseline'))).toBe(true);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ verdict: 'unreadable', action: 'fix-artifact' });
  });

  it('treats an empty served-model map as unreported and names malformed ledger rows', () => {
    const emptyServed = pair('tail-user-lead', [0], [0], {
      baselineMeta: { armServedModels: [] },
      challengerMeta: { armServedModels: [] },
    });
    const verdict = judgeTail(emptyServed.challenger, emptyServed.baseline, { right: 'tail-user-lead' });
    expect(verdict.verdict).toBe('confirm');

    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    for (const readings of [[42], [{ date: '2026-12-15' }]]) {
      const malformed = judgeTail(challenger, baseline, {
        right: 'tail-user-lead',
        freshnessLedger: { arm: TAIL_VERDICT_LEFT, readings },
      });
      expect(malformed.verdict).toBe('unreadable');
      expect(malformed.problems.join('|')).toContain('must name a run');
    }
    const sparse = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: {
        arm: TAIL_VERDICT_LEFT,
        readings: [{ run: 'undated', date: 17 }],
      },
    });
    expect(sparse.verdict).toBe('confirm');
    expect(sparse.freshness).toMatchObject({ completionDriftTokens: null });
  });

  it('orders undated ledger readings by file order and names an undated newest reading', () => {
    const readings = Array.from({ length: 200 }, (_, index) => ({
      id: `q${String(index)}`,
      passed: index !== 0 && index !== 1,
      reason: index === 0 || index === 1 ? 'values' : 'match',
    }));
    const challenger = artifact(
      'tail-user-lead',
      readings.map((entry, index) => ({ ...entry, passed: index !== 1 })),
      { prompt: 3670, cached: 3511, completion: 120 },
      1,
      { generatedAt: CHALLENGER_AT, run: '50316961319' },
    );
    const baseline = artifact(TAIL_VERDICT_LEFT, readings, { prompt: 3694, cached: 3511, completion: 134 }, 1, {
      generatedAt: BASELINE_AT,
      run: '44991167518',
    });
    const near = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: {
        arm: TAIL_VERDICT_LEFT,
        readings: [
          { run: '44991167518', tokens: { prompt: 3694, cached: 3511, completion: 134 } },
          { run: 'second', tokens: { prompt: 3694, cached: 3511, completion: 140 } },
        ],
      },
    });
    expect(near.verdict).toBe('confirm');
    expect(near.freshness?.completionDriftTokens).toBe(6);

    const stale = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: {
        arm: TAIL_VERDICT_LEFT,
        readings: [
          { run: '44991167518', tokens: { prompt: 3694, cached: 3511, completion: 134 } },
          { run: 'second', tokens: { prompt: 3694, cached: 3511, completion: 300 } },
        ],
      },
    });
    expect(stale.verdict).toBe('unreadable');
    expect(stale.problems.join('|')).toContain('(run second, undated) records 300');
  });

  it('refuses a freshness ledger that does not name the arm it tracks', () => {
    // A ledger that tracks no named arm cannot be bound to the baseline's arm: the arm check used to
    // skip a missing or non-string value and accept rows measured on an unknown prompt.
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    for (const arm of [undefined, 42, '']) {
      const verdict = judgeTail(challenger, baseline, {
        right: 'tail-user-lead',
        freshnessLedger: {
          arm,
          readings: [{ run: '44991167518', tokens: { prompt: 3694, cached: 3511, completion: 134 } }],
        } as never,
      });
      expect(verdict.verdict, String(arm)).toBe('unreadable');
      expect(verdict.problems.join('|'), String(arm)).toContain('freshness-ledger-unreadable: ledger must name the arm it tracks');
    }
  });

  it('leaves the completion drift unchecked when no ledger row matches the baseline prompt', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    const verdict = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: {
        arm: TAIL_VERDICT_LEFT,
        readings: [{ run: 'other-prompt', tokens: { prompt: 100, cached: 50, completion: 500 } }],
      },
    });
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.freshness?.completionDriftTokens).toBeNull();
  });

  it('keeps both pairing and freshness problems when a pair is broken and stale', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: CANONICAL_AT, run: '44991167518' },
    });
    const cut = { ...(challenger as Record<string, unknown>) };
    cut.cases = (cut.cases as unknown[]).slice(1);
    const verdict = judgeTail(cut, baseline, { right: 'tail-user-lead' });
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.problems.join('|')).toContain('not paired');
    expect(verdict.problems.join('|')).toContain('stale-baseline');
  });

  it('refuses a freshness ledger that tracks another model or served set', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: {
        generatedAt: BASELINE_AT,
        run: '44991167518',
        armServedModels: ['deepseek-flash'],
      },
      challengerMeta: {
        generatedAt: CHALLENGER_AT,
        run: '50316961319',
        armServedModels: ['deepseek-flash'],
      },
    });
    const pinned = {
      ...ledger,
      model: 'deepseek-chat',
      served: ['deepseek-flash'],
      readings: [ledger.readings[0]!],
    };
    const matching = judgeTail(challenger, baseline, { right: 'tail-user-lead', freshnessLedger: pinned });
    expect(matching.verdict).toBe('confirm');
    expect(matching.problems).toEqual([]);

    const wrongModel = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518', model: 'deepseek-reasoner' },
    });
    const model = judgeTail(wrongModel.challenger, wrongModel.baseline, {
      right: 'tail-user-lead',
      freshnessLedger: pinned,
    });
    expect(model.verdict).toBe('unreadable');
    expect(model.problems.join('|')).toContain(
      "freshness-ledger-model-mismatch: ledger tracks model 'deepseek-chat' but the baseline model is 'deepseek-reasoner'",
    );

    const unverifiedModel = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    const bare = { ...(unverifiedModel.baseline as Record<string, unknown>) };
    delete bare.model;
    const unverified = judgeTail(unverifiedModel.challenger, bare, {
      right: 'tail-user-lead',
      freshnessLedger: pinned,
    });
    expect(unverified.verdict).toBe('unreadable');
    expect(unverified.problems.join('|')).toContain(
      "freshness-ledger-model-unverified: ledger tracks model 'deepseek-chat' but the baseline artifact names no model",
    );

    const servedPair = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518', armServedModels: ['deepseek-chat-1228'] },
      challengerMeta: { generatedAt: CHALLENGER_AT, run: '50316961319', armServedModels: ['deepseek-chat-1228'] },
    });
    const served = judgeTail(servedPair.challenger, servedPair.baseline, {
      right: 'tail-user-lead',
      freshnessLedger: pinned,
    });
    expect(served.verdict).toBe('unreadable');
    expect(served.problems.join('|')).toContain(
      'freshness-ledger-served-mismatch: ledger tracks served [deepseek-flash] but baseline served [deepseek-chat-1228]',
    );
    expect(served.problems.join('|')).toContain(
      'freshness-ledger-served-mismatch: ledger tracks served [deepseek-flash] but challenger served [deepseek-chat-1228]',
    );

    const noServedPair = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    const noServed = judgeTail(noServedPair.challenger, noServedPair.baseline, {
      right: 'tail-user-lead',
      freshnessLedger: pinned,
    });
    expect(noServed.verdict).toBe('unreadable');
    expect(noServed.problems.join('|')).toContain(
      'freshness-ledger-served-unverified: ledger tracks served [deepseek-flash] but the baseline artifact names no served models',
    );

    for (const [malformed, message] of [
      [{ ...pinned, model: 42 }, 'freshness-ledger-unreadable: ledger model must be a string'],
      [{ ...pinned, served: ['deepseek-flash', 7] }, 'freshness-ledger-unreadable: ledger served must be a list of model names'],
      [{ ...pinned, served: 'deepseek-flash' }, 'freshness-ledger-unreadable: ledger served must be a list of model names'],
    ] as const) {
      const broken = judgeTail(challenger, baseline, { right: 'tail-user-lead', freshnessLedger: malformed });
      expect(broken.verdict).toBe('unreadable');
      expect(broken.problems.join('|')).toContain(message);
    }
    const emptyServed = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: { ...pinned, served: [] },
    });
    expect(emptyServed.verdict).toBe('confirm');
  });

  it('refuses a freshness ledger that names one run twice', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT, run: '44991167518' },
    });
    const verdict = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: {
        arm: TAIL_VERDICT_LEFT,
        readings: [
          { run: '44991167518', tokens: { prompt: 3694, cached: 3511, completion: 134 } },
          { run: '44991167518', tokens: { prompt: 3694, cached: 3511, completion: 134 } },
        ],
      },
    });
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.problems.join('|')).toContain("freshness-ledger-duplicate-run: ledger names run '44991167518' more than once");
  });

  it('refuses a ledger check when the baseline artifact names no run', () => {
    const { baseline, challenger } = pair('tail-user-lead', [0], [0], {
      baselineMeta: { generatedAt: BASELINE_AT },
    });
    const verdict = judgeTail(challenger, baseline, {
      right: 'tail-user-lead',
      freshnessLedger: { arm: TAIL_VERDICT_LEFT, readings: [] },
    });
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.action).toBe('fix-artifact');
    expect(verdict.bars).toEqual([]);
    expect(verdict.problems.join('|')).toContain('freshness-baseline-run-unknown');
    expect(verdict.freshness?.completionDriftTokens).toBeNull();
  });
});
