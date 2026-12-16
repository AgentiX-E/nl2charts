/**
 * The four pre-registered bars for `macsql-prompt-reasoning`, decided from an artifact.
 *
 * The tests are the boundary of the registration itself: 16 net cases of 1,532 clears the accuracy
 * bar and 15 does not, a p-value just above alpha closes the lever even when the delta is large, a
 * failure shape may grow by 1.0pp and not by more than that, and an artifact that cannot be read
 * closes nothing. Every fixture is a whole artifact passed to the real `judgePrereg`; nothing is
 * mocked, and the CLI test reads a real file from a temporary directory.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  judgePrereg,
  main,
  preregLines,
  PREREG_BARS,
  PREREG_CHALLENGER,
  PREREG_INCUMBENT,
  PREREG_LEVER,
  PREREG_SHAPES,
  resolvePreregSettings,
  selfTest,
} from '../eval/bird/prereg.js';
import type { PreregArtifact, PreregArm, PreregVerdict } from '../eval/bird/prereg.js';

const MATCH = 'match';
const OTHER = 'error';

/** Cases where each arm's pass/fail status is given by its shape list, aligned by question id. */
function pairOf(leftShapes: readonly string[], rightShapes: readonly string[]): PreregArtifact {
  if (leftShapes.length !== rightShapes.length) throw new Error('a pair needs the same questions on both sides');
  return {
    split: 'dev',
    model: 'deepseek-chat',
    arms: [
      { arm: PREREG_INCUMBENT, calls: { mean: 1 }, tokens: { prompt: 1_000, completion: 20, cached: 800 } },
      { arm: PREREG_CHALLENGER, calls: { mean: 1 }, tokens: { prompt: 1_000, completion: 30, cached: 800 } },
    ],
    cases: [
      ...leftShapes.map((shape, id) => ({ arm: PREREG_INCUMBENT, id, passed: shape === MATCH, reason: shape })),
      ...rightShapes.map((shape, id) => ({ arm: PREREG_CHALLENGER, id, passed: shape === MATCH, reason: shape })),
    ],
  };
}


/** Replace one arm row without mutating the fixture. */
function withArm(artifact: PreregArtifact, index: number, arm: PreregArm): PreregArtifact {
  const arms = artifact.arms ?? [];
  return { ...artifact, arms: arms.map((entry, at) => (at === index ? arm : entry)) };
}

/** A pair whose only difference is `net` cases the challenger wins and nothing it loses. */
function netWins(net: number, examined: number, shape = 'values'): PreregArtifact {
  const left = Array.from({ length: examined }, (_, id) => (id < net ? shape : MATCH));
  const right = Array.from({ length: examined }, () => MATCH);
  return pairOf(left, right);
}

const bar = (verdict: ReturnType<typeof judgePrereg>, name: 'accuracy' | 'budget' | 'shapes') => {
  const found = verdict.bars.find((entry) => entry.bar === name);
  if (found === undefined) throw new Error(`no ${name} bar in a ${verdict.verdict} verdict`);
  return found;
};

describe('the accuracy bar on the registered split', () => {
  it('clears at 16 net cases of 1,532 and asks for a second confirming dispatch', () => {
    const verdict = judgePrereg(netWins(16, 1_532));
    expect(verdict.verdict).toBe('confirm');
    expect(verdict.action).toBe('second-confirming-dispatch');
    expect(verdict.deltaPp).toBeCloseTo((16 / 1_532) * 100, 10);
    expect(bar(verdict, 'accuracy').passed).toBe(true);
    expect(bar(verdict, 'accuracy').detail).toContain('>= 16 net of 1532');
  });

  it('closes at 15 net cases of 1,532 because the delta is under one point', () => {
    const verdict = judgePrereg(netWins(15, 1_532));
    expect(verdict.verdict).toBe('close');
    expect(verdict.action).toBe('close-lever');
    expect(bar(verdict, 'accuracy').passed).toBe(false);
  });

  it('closes when the delta clears a point but the exact test does not clear alpha', () => {
    const verdict = judgePrereg(netWins(4, 100));
    expect(verdict.deltaPp).toBe(4);
    expect(verdict.p).toBeGreaterThanOrEqual(PREREG_BARS.alpha);
    expect(bar(verdict, 'accuracy').passed).toBe(false);
  });

  it('prints a negative delta and net when the incumbent wins', () => {
    const reversed = pairOf(
      Array.from({ length: 100 }, () => MATCH),
      Array.from({ length: 100 }, (_, id) => (id < 5 ? 'values' : MATCH)),
    );
    const closed = judgePrereg(reversed);
    expect(closed.deltaPp).toBeCloseTo(-5, 10);
    const lines = preregLines(closed).join('\n');
    expect(lines).toContain('-5.00pp');
    expect(lines).toContain('net -5');
    expect(lines).toContain(`retire '${PREREG_LEVER}'`);
  });
});

describe('the budget bar', () => {
  it('fails when the challenger spends a second call a case', () => {
    const artifact = withArm(netWins(16, 300), 1, {
      ...netWins(16, 300).arms![1],
      calls: { mean: 2 },
    });
    const verdict = judgePrereg(artifact);
    expect(verdict.verdict).toBe('close');
    expect(bar(verdict, 'budget').passed).toBe(false);
    expect(bar(verdict, 'budget').detail).toContain('calls 1.00 -> 2.00');
  });

  it('fails on prompt growth, cache loss and the bill at once', () => {
    const artifact = withArm(netWins(16, 300), 1, {
      arm: PREREG_CHALLENGER,
      calls: { mean: 1 },
      tokens: { prompt: 1_500, completion: 200, cached: 200 },
    });
    const verdict = judgePrereg(artifact);
    expect(verdict.verdict).toBe('close');
    const detail = bar(verdict, 'budget').detail;
    expect(detail).toContain('prompt tokens rose');
    expect(detail).toContain('cached share fell');
    expect(detail).toContain('list-price bill rose');
    expect(verdict.cost?.ok).toBe(false);
  });

  it('passes when the bill stays inside every ratio even if it grows', () => {
    const artifact = withArm(netWins(16, 300), 1, {
      arm: PREREG_CHALLENGER,
      calls: { mean: 1 },
      tokens: { prompt: 1_000, completion: 40, cached: 800 },
    });
    const verdict = judgePrereg(artifact);
    expect(bar(verdict, 'budget').passed).toBe(true);
    expect(bar(verdict, 'budget').detail).toContain('bill 1.');
  });
});

describe('the shape bar', () => {
  it('fails when one non-error shape grows by more than one point of the split', () => {
    const left = Array.from({ length: 100 }, () => MATCH);
    const right = Array.from({ length: 100 }, (_, id) => (id < 2 ? 'row-count' : MATCH));
    const verdict = judgePrereg(pairOf(left, right));
    expect(verdict.verdict).toBe('close');
    expect(bar(verdict, 'shapes').passed).toBe(false);
    expect(bar(verdict, 'shapes').detail).toContain('regressed: row-count');
    expect(verdict.shapes.find((shape) => shape.shape === 'row-count')?.regressed).toBe(true);
    expect(verdict.shapes.find((shape) => shape.shape === 'values')?.deltaPp).toBe(0);
  });

  it('allows a shape to grow by exactly the registered limit', () => {
    const left = Array.from({ length: 400 }, () => MATCH);
    const right = Array.from({ length: 400 }, (_, id) => (id < 4 ? MATCH : id < 8 ? 'column-count' : MATCH));
    const verdict = judgePrereg(pairOf(left, right));
    const reading = verdict.shapes.find((shape) => shape.shape === 'column-count');
    expect(reading?.deltaPp).toBe(1);
    expect(reading?.regressed).toBe(false);
    expect(bar(verdict, 'shapes').passed).toBe(true);
  });

  it('names the four registered shapes in order', () => {
    const verdict = judgePrereg(netWins(16, 300));
    expect(verdict.shapes.map((shape) => shape.shape)).toEqual([...PREREG_SHAPES]);
  });
});

describe('an artifact that cannot be judged', () => {
  it('refuses an unpaired artifact and scores nothing', () => {
    const base = netWins(16, 100);
    const artifact: PreregArtifact = {
      ...base,
      cases: base.cases!.filter((entry) => !(entry.arm === PREREG_CHALLENGER && entry.id === 7)),
    };
    const verdict = judgePrereg(artifact);
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.action).toBe('fix-artifact');
    expect(verdict.bars).toEqual([]);
    expect(verdict.shapes).toEqual([]);
    expect(verdict.deltaPp).toBe(0);
    expect(verdict.problems[0]).toContain('scored by one arm and not the other');
    expect(preregLines(verdict).join('\n')).toContain('problem:');
  });

  it('refuses an artifact with no arm rows at all', () => {
    const verdict = judgePrereg({ ...netWins(16, 100), arms: undefined });
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.problems).toEqual([
      `the artifact has no arm row for '${PREREG_INCUMBENT}', so its call count cannot be read`,
    ]);
    expect(verdict.bars.map((entry) => entry.bar)).toEqual(['accuracy', 'shapes']);
  });

  it('refuses an arm with no call count or a non-finite one', () => {
    const absent = withArm(netWins(16, 100), 0, { arm: PREREG_INCUMBENT, tokens: { prompt: 1_000, completion: 20 } });
    expect(judgePrereg(absent).problems).toEqual([
      `arm '${PREREG_INCUMBENT}' carries no mean call count, so the one-call bar cannot be read`,
    ]);
    const nanArtifact = withArm(netWins(16, 100), 1, {
      arm: PREREG_CHALLENGER,
      calls: { mean: Number.NaN },
      tokens: { prompt: 1_000, completion: 30, cached: 800 },
    });
    expect(judgePrereg(nanArtifact).problems).toEqual([
      `arm '${PREREG_CHALLENGER}' carries no mean call count, so the one-call bar cannot be read`,
    ]);
  });

  it('refuses an arm with no token columns, on either side or one column short', () => {
    const missing = withArm(netWins(16, 100), 1, { arm: PREREG_CHALLENGER, calls: { mean: 1 } });
    const verdict = judgePrereg(missing);
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.problems).toContain(
      `arm '${PREREG_CHALLENGER}' carries no prompt/completion tokens, so its bill cannot be read`,
    );
    expect(verdict.bars.map((entry) => entry.bar)).toEqual(['accuracy', 'shapes']);
    const absentBaseline = withArm(netWins(16, 100), 0, { arm: PREREG_INCUMBENT, calls: { mean: 1 } });
    expect(judgePrereg(absentBaseline).problems).toEqual([
      `arm '${PREREG_INCUMBENT}' carries no prompt/completion tokens, so its bill cannot be read`,
    ]);
    const short = withArm(netWins(16, 100), 1, {
      arm: PREREG_CHALLENGER,
      calls: { mean: 1 },
      tokens: { prompt: 1_000 },
    });
    expect(judgePrereg(short).problems).toEqual([
      `arm '${PREREG_CHALLENGER}' carries no prompt/completion tokens, so its bill cannot be read`,
    ]);
  });

  it('refuses an artifact with no model or a model with no price row', () => {
    const nameless = netWins(16, 100);
    const withoutModel: PreregArtifact = { ...nameless, model: undefined };
    expect(judgePrereg(withoutModel).problems).toEqual([
      'the artifact names no model, so its bill has no price row to read',
    ]);
    const unpriced: PreregArtifact = { ...nameless, model: 'no-such-model' };
    expect(judgePrereg(unpriced).problems).toEqual([
      "model 'no-such-model' has no price row, so the budget bar cannot be priced",
    ]);
  });

  it('refuses an arm the artifact never scored', () => {
    expect(() => judgePrereg(netWins(16, 100), { right: 'someone-else' })).toThrow(/is not scored in this artifact/);
  });
});

describe('the lines and the command line', () => {
  it('prints every bar and the next step for a confirming verdict', () => {
    const lines = preregLines(judgePrereg(netWins(16, 1_532)));
    expect(lines[0]).toBe(`prereg: confirm (${PREREG_INCUMBENT} -> ${PREREG_CHALLENGER})`);
    expect(lines.join('\n')).toContain('bar accuracy PASS');
    expect(lines.join('\n')).toContain('bar budget   PASS');
    expect(lines.join('\n')).toContain('bar shapes   PASS');
    expect(lines.join('\n')).toContain('second confirming dispatch');
  });

  it('prints the closure instruction for a failed verdict', () => {
    const lines = preregLines(judgePrereg(netWins(15, 1_532)));
    expect(lines[0]).toContain('prereg: close');
    expect(lines.join('\n')).toContain(`retire '${PREREG_LEVER}'`);
  });

  it('retires the lever the caller names when the pair is not the working-note registration', () => {
    const verdict = judgePrereg(netWins(15, 1_532), { lever: 'join-path-hint' });
    expect(verdict.lever).toBe('join-path-hint');
    expect(preregLines(verdict).join('\n')).toContain("retire 'join-path-hint'");
  });

  it('defaults the two arms and requires an artifact path', () => {
    expect(resolvePreregSettings(['--artifact', 'a.json'])).toEqual({
      artifact: 'a.json',
      left: PREREG_INCUMBENT,
      right: PREREG_CHALLENGER,
      lever: PREREG_LEVER,
      json: false,
    });
    expect(resolvePreregSettings(['--artifact', 'a.json', '--left', 'one', '--right', 'two', '--lever', 'x', '--json'])).toEqual({
      artifact: 'a.json',
      left: 'one',
      right: 'two',
      lever: 'x',
      json: true,
    });
    expect(() => resolvePreregSettings([])).toThrow(/--artifact <path> is required/);
    expect(() => resolvePreregSettings(['--artifact', ''])).toThrow(/--artifact <path> is required/);
  });

  it('reads a real artifact from disk and exits zero for a decided verdict', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'prereg-')), 'bird-eval.json');
    writeFileSync(file, JSON.stringify(netWins(16, 1_532)));
    const lines: string[] = [];
    expect(main(['--artifact', file], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('prereg: confirm');
  });

  it('serialises the JSON verdict and exits one on an unreadable artifact', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'prereg-')), 'bird-eval.json');
    writeFileSync(file, JSON.stringify({ ...netWins(16, 100), model: 'no-such-model' }));
    const lines: string[] = [];
    expect(main(['--artifact', file, '--json'], (line) => lines.push(line))).toBe(1);
    const verdict = JSON.parse(lines.join('\n')) as { verdict: string; problems: string[] };
    expect(verdict.verdict).toBe('unreadable');
    expect(verdict.problems.length).toBeGreaterThan(0);
  });

  it('names the missing artifact and exits one without throwing', () => {
    const lines: string[] = [];
    expect(main([], (line) => lines.push(line))).toBe(1);
    expect(lines[0]).toContain('--artifact <path> is required');
    const empty: string[] = [];
    expect(main(['--artifact', ''], (line) => empty.push(line))).toBe(1);
    expect(empty[0]).toContain('--artifact <path> is required');
  });

  it('passes its own self-test', () => {
    const result = selfTest();
    expect(result.problems).toEqual([]);
    expect(result.assertions).toBe(2);
  });

  it('uses the custom arm names it was given', () => {
    const artifact = netWins(16, 100);
    const renamed: PreregArtifact = {
      ...artifact,
      arms: [
        { arm: 'one', calls: { mean: 1 }, tokens: { prompt: 1_000, completion: 20, cached: 800 } },
        { arm: 'two', calls: { mean: 1 }, tokens: { prompt: 1_000, completion: 30, cached: 800 } },
      ],
      cases: artifact.cases!.map((entry) => ({ ...entry, arm: entry.arm === PREREG_INCUMBENT ? 'one' : 'two' })),
    };
    const verdict = judgePrereg(renamed, { left: 'one', right: 'two' });
    expect(verdict.left).toBe('one');
    expect(verdict.right).toBe('two');
    expect(verdict.verdict).toBe('confirm');
  });

  it('counts only the four non-error shapes, so error failures do not move a shape bar', () => {
    const left = Array.from({ length: 100 }, () => MATCH);
    const right = Array.from({ length: 100 }, (_, id) => (id < 20 ? OTHER : MATCH));
    const verdict = judgePrereg(pairOf(left, right));
    expect(verdict.verdict).toBe('close');
    expect(bar(verdict, 'shapes').passed).toBe(true);
    expect(verdict.shapes.map((shape) => shape.deltaPp)).toEqual([0, 0, 0, 0]);
  });
});


interface FrozenArm extends PreregArm {
  readonly passed: number;
  readonly total: number;
}

interface FrozenReading {
  readonly run: string;
  readonly commit: string;
  readonly model: string;
  readonly questions: number;
  readonly arms: readonly FrozenArm[];
  readonly shapes: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly verdict: PreregVerdict;
}

/** Rebuild a paired artifact from the frozen counts, aligned to reproduce the recorded wins and losses. */
function artifactFromFrozen(frozen: FrozenReading): PreregArtifact {
  const left = frozen.arms[0];
  const right = frozen.arms[1];
  if (left === undefined || right === undefined || left.arm === undefined || right.arm === undefined) {
    throw new Error('the frozen reading must carry two named arms');
  }
  const shapesOf = (arm: string) => frozen.shapes[arm] ?? {};
  const failed = (arm: string): number =>
    Object.entries(shapesOf(arm))
      .filter(([shape]) => shape !== 'match')
      .reduce((total, [, count]) => total + count, 0);
  const wins = frozen.verdict.wins;
  const losses = frozen.verdict.losses;
  const both = left.passed - losses;
  const neither = frozen.questions - wins - losses - both;
  const leftFail = failed(left.arm) - wins;
  const rightFail = failed(right.arm) - losses;
  if (wins < 0 || losses < 0 || both < 0 || neither < 0 || leftFail < 0 || rightFail < 0) {
    throw new Error('the frozen counts do not add up to a pair');
  }
  const queue = (arm: string, room: number): string[] => {
    const out: string[] = [];
    for (const [shape, count] of Object.entries(shapesOf(arm))) {
      if (shape === 'match') continue;
      for (let i = 0; i < count && out.length < room; i += 1) out.push(shape);
    }
    return out;
  };
  const leftQueue = queue(left.arm, leftFail);
  const rightQueue = queue(right.arm, rightFail);
  let leftAt = 0;
  let rightAt = 0;
  const cases: { arm: string; id: number; passed: boolean; reason: string }[] = [];
  let id = 0;
  const add = (leftShape: string, rightShape: string): void => {
    cases.push(
      { arm: left.arm as string, id, passed: leftShape === 'match', reason: leftShape },
      { arm: right.arm as string, id, passed: rightShape === 'match', reason: rightShape },
    );
    if (leftShape !== 'match') leftAt += 1;
    if (rightShape !== 'match') rightAt += 1;
    id += 1;
  };
  for (let i = 0; i < both; i += 1) add('match', 'match');
  for (let i = 0; i < wins; i += 1) add(leftQueue[leftAt] ?? 'values', 'match');
  for (let i = 0; i < losses; i += 1) add('match', rightQueue[rightAt] ?? 'values');
  for (let i = 0; i < neither; i += 1) add(leftQueue[leftAt] ?? 'values', rightQueue[rightAt] ?? 'values');
  return {
    split: 'dev',
    model: frozen.model,
    arms: [left, right],
    cases,
  };
}

describe('the frozen reading of the dispatched working-note arm', () => {
  const frozen = JSON.parse(
    readFileSync(new URL('../eval/baseline/bird-reasoning-dev.json', import.meta.url), 'utf8'),
  ) as FrozenReading;

  it('reproduces the recorded verdict from the frozen counts', () => {
    const verdict = judgePrereg(artifactFromFrozen(frozen));
    expect(verdict).toEqual(frozen.verdict);
    expect(verdict.verdict).toBe('close');
    expect(verdict.action).toBe('close-lever');
    expect(verdict.lever).toBe('sql-like-prompt');
    expect(verdict.wins - verdict.losses).toBe(13);
    expect(verdict.bars.find((entry) => entry.bar === 'accuracy')?.passed).toBe(false);
    expect(verdict.bars.find((entry) => entry.bar === 'budget')?.passed).toBe(true);
    expect(verdict.bars.find((entry) => entry.bar === 'shapes')?.passed).toBe(true);
  });

  it('closes the retired lever in the registry with this run as its evidence', () => {
    const registry = JSON.parse(
      readFileSync(new URL('../eval/baseline/closed-levers.json', import.meta.url), 'utf8'),
    ) as { levers: readonly { id: string; verdict: string; evidence: string; domain: string }[] };
    const lever = registry.levers.find((entry) => entry.id === 'sql-like-prompt');
    expect(lever).toBeDefined();
    expect(lever?.verdict).toBe('closed');
    expect(lever?.domain).toBe('text2sql');
    expect(lever?.evidence).toContain(frozen.run);
  });
});

describe('the frozen reading of the dispatched join-path-hint arm', () => {
  const frozen = JSON.parse(
    readFileSync(new URL('../eval/baseline/bird-join-path-dev.json', import.meta.url), 'utf8'),
  ) as FrozenReading;

  it('reproduces the recorded verdict from the frozen counts', () => {
    const verdict = judgePrereg(artifactFromFrozen(frozen), {
      left: 'macsql-prompt',
      right: 'join-path-hint',
      lever: 'join-path-hint',
    });
    expect(verdict).toEqual(frozen.verdict);
    expect(verdict.verdict).toBe('close');
    expect(verdict.action).toBe('close-lever');
    expect(verdict.lever).toBe('join-path-hint');
    expect(verdict.wins).toBe(43);
    expect(verdict.losses).toBe(56);
    expect(verdict.wins - verdict.losses).toBe(-13);
    expect(verdict.bars.find((entry) => entry.bar === 'accuracy')?.passed).toBe(false);
    expect(verdict.bars.find((entry) => entry.bar === 'budget')?.passed).toBe(true);
    expect(verdict.bars.find((entry) => entry.bar === 'shapes')?.passed).toBe(true);
  });

  it('closes the retired lever in the registry with this run as its evidence', () => {
    const registry = JSON.parse(
      readFileSync(new URL('../eval/baseline/closed-levers.json', import.meta.url), 'utf8'),
    ) as { levers: readonly { id: string; verdict: string; evidence: string; domain: string }[] };
    const lever = registry.levers.find((entry) => entry.id === 'join-path-hint');
    expect(lever).toBeDefined();
    expect(lever?.verdict).toBe('closed');
    expect(lever?.domain).toBe('text2sql');
    expect(lever?.evidence).toContain(frozen.run);
  });
});
