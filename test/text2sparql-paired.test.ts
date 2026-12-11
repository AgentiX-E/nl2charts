/**
 * The paired comparison: the arithmetic that decides whether a delta on this board is a fact.
 *
 * Round 334 read 478 and 483 off two dispatches of one arm and had to say the difference was noise.
 * This file holds the three things that sentence rests on: which questions the two readings disagree
 * about, how many disagreements a fair coin would produce, and where the boundary between "a delta"
 * and "two draws" sits. The exact p-values below are computed independently (a binomial sum over
 * `C(41, i)`), so the module is checked against arithmetic rather than against itself.
 */
import { describe, expect, it } from 'vitest';
import { describePaired, exactMcNemar, logMcNemar, pairedOf, readVerdicts } from '../eval/text2sparql/paired.js';
import type { PairVerdict, VerdictFile } from '../eval/text2sparql/paired.js';

function file(label: string, verdicts: readonly PairVerdict[]): VerdictFile {
  return { label, pairs: verdicts.length, verdicts };
}

type Kind = 'correct' | 'wrong' | 'unread';

/** `n` questions with one verdict, which is how a 966-question fixture stays readable. */
function repeat(kind: Kind, n: number): Kind[] {
  return Array.from({ length: n }, () => kind);
}

function verdicts(kinds: readonly Kind[]): PairVerdict[] {
  return kinds.map((kind, index) => ({ index, kg: 'singer', kind, ...(kind === 'correct' ? {} : { why: 'x' }) }));
}

describe('exactMcNemar', () => {
  it('reproduces the two-sided exact test on the numbers round 334 measured', () => {
    // 18 against 23 of 41 discordant pairs: the value the CHANGELOG quotes as 0.533.
    expect(exactMcNemar(18, 23)).toBeCloseTo(0.532709, 5);
  });

  it('is symmetric, because the null hypothesis has no direction', () => {
    expect(exactMcNemar(18, 23)).toBeCloseTo(exactMcNemar(23, 18), 12);
    expect(exactMcNemar(2, 8)).toBeCloseTo(0.109375, 6);
  });

  it('gives 2^-n for a total split, which is the smallest p n pairs can produce', () => {
    expect(exactMcNemar(0, 10)).toBeCloseTo(0.001953125, 9);
    expect(exactMcNemar(10, 0)).toBeCloseTo(0.001953125, 9);
  });

  it('is one when nothing disagrees, and one when one pair cannot reach significance', () => {
    expect(exactMcNemar(0, 0)).toBe(1);
    expect(exactMcNemar(5, 5)).toBe(1);
    expect(exactMcNemar(1, 0)).toBe(1);
  });

  it('keeps the magnitude where the double cannot, in the log the caller can read', () => {
    // n = 1,200 is past the point where 2^-n is representable, so the probability is zero as a double
    // — correctly, because it is smaller than any threshold — and the log still says how small.
    expect(exactMcNemar(600, 600)).toBe(1);
    expect(exactMcNemar(0, 1200)).toBe(0);
    expect(logMcNemar(0, 1200)).toBeCloseTo(-1199 * Math.LN2, 6);
    expect(logMcNemar(0, 1200)).toBeLessThan(-700);
  });

  it('logs one for no discordance and for a single pair', () => {
    expect(logMcNemar(0, 0)).toBe(0);
    expect(logMcNemar(5, 5)).toBe(0);
    expect(logMcNemar(1, 0)).toBe(0);
  });
});

describe('pairedOf', () => {
  it('counts the four cells and the two exclusions separately', () => {
    const left = file('left', verdicts(['correct', 'correct', 'wrong', 'wrong', 'unread', 'correct']));
    const right = file('right', verdicts(['correct', 'wrong', 'correct', 'wrong', 'correct', 'unread']));
    const paired = pairedOf(left, right);
    expect(paired.both).toBe(1);
    expect(paired.onlyLeft).toBe(1);
    expect(paired.onlyRight).toBe(1);
    expect(paired.neither).toBe(1);
    expect(paired.unread).toBe(2);
    expect(paired.missing).toBe(0);
    expect(paired.compared).toBe(4);
    expect(paired.discordant).toBe(2);
    expect(paired.share).toBeCloseTo(0.5, 12);
  });

  it('drops an unread question rather than scoring it as two wrong answers', () => {
    // An `unread` verdict is "this question could not be judged", and a comparison that counted it
    // as a disagreement would be attributing a parser failure to whichever side was read second.
    const left = file('left', verdicts(['unread', 'correct']));
    const right = file('right', verdicts(['correct', 'correct']));
    const paired = pairedOf(left, right);
    expect(paired.compared).toBe(1);
    expect(paired.both).toBe(1);
    expect(paired.unread).toBe(1);
    expect(paired.discordant).toBe(0);
  });

  it('counts a question present in one file only as missing, in either direction', () => {
    const left: VerdictFile = {
      label: 'left',
      pairs: 2,
      verdicts: [
        { index: 0, kg: 'a', kind: 'correct' },
        { index: 7, kg: 'a', kind: 'correct' },
      ],
    };
    const right: VerdictFile = {
      label: 'right',
      pairs: 2,
      verdicts: [
        { index: 0, kg: 'a', kind: 'correct' },
        { index: 9, kg: 'a', kind: 'wrong', why: 'x' },
      ],
    };
    const paired = pairedOf(left, right);
    expect(paired.compared).toBe(1);
    expect(paired.missing).toBe(2);
  });

  it('puts one standard error on the discordant pairs, not on the questions', () => {
    // 41 of 966 is the round-334 pair: sqrt(41)/966 = 0.66pp, and twice that is the 1.33pp floor.
    const left = file('left', verdicts([...repeat('correct', 925), ...repeat('wrong', 41)]));
    const right = file('right', verdicts([...repeat('correct', 925), ...repeat('correct', 41)]));
    const paired = pairedOf(left, right);
    expect(paired.compared).toBe(966);
    expect(paired.discordant).toBe(41);
    expect(paired.sigmaPp).toBeCloseTo(0.6628, 3);
    expect(paired.thresholdPp).toBeCloseTo(1.3256, 3);
  });

  it('reports a zero denominator instead of dividing by it', () => {
    const empty = file('empty', []);
    const paired = pairedOf(empty, empty);
    expect(paired.compared).toBe(0);
    expect(paired.sigmaPp).toBe(0);
    expect(paired.share).toBe(0);
    expect(paired.p).toBe(1);
  });
});

describe('readVerdicts', () => {
  const good = { label: 'an arm', pairs: 1, verdicts: [{ index: 0, kg: 'singer', kind: 'correct' }] };

  it('accepts a file with a label, a count and verdicts', () => {
    expect(readVerdicts(good)).toEqual(good);
  });

  it('keeps the comparator sentence for a verdict that has one', () => {
    const withWhy = { label: 'x', pairs: 1, verdicts: [{ index: 2, kg: 'k', kind: 'unread', why: 'the gold did not run' }] };
    expect(readVerdicts(withWhy)?.verdicts[0]?.why).toBe('the gold did not run');
  });

  it.each([
    ['not an object', 'nope'],
    ['null', null],
    ['no label', { pairs: 0, verdicts: [] }],
    ['an empty label', { label: '', pairs: 0, verdicts: [] }],
    ['no count', { label: 'x', verdicts: [] }],
    ['a negative count', { label: 'x', pairs: -1, verdicts: [] }],
    ['a fractional count', { label: 'x', pairs: 1.5, verdicts: [] }],
    ['verdicts that are not a list', { label: 'x', pairs: 0, verdicts: {} }],
    ['a verdict with no index', { label: 'x', pairs: 1, verdicts: [{ kg: 'k', kind: 'correct' }] }],
    ['a negative index', { label: 'x', pairs: 1, verdicts: [{ index: -1, kg: 'k', kind: 'correct' }] }],
    ['a fractional index', { label: 'x', pairs: 1, verdicts: [{ index: 0.5, kg: 'k', kind: 'correct' }] }],
    ['a verdict with no graph', { label: 'x', pairs: 1, verdicts: [{ index: 0, kind: 'correct' }] }],
    ['an unknown kind', { label: 'x', pairs: 1, verdicts: [{ index: 0, kg: 'k', kind: 'right' }] }],
    ['a non-string why', { label: 'x', pairs: 1, verdicts: [{ index: 0, kg: 'k', kind: 'wrong', why: 3 }] }],
  ])('refuses %s', (_name, value) => {
    expect(readVerdicts(value)).toBeUndefined();
  });

  it('refuses two verdicts for one question rather than keeping the first', () => {
    // Two verdicts for one index means the file was concatenated from two runs; keeping either would
    // pair a question against an answer written under a different prompt.
    const doubled = {
      label: 'x',
      pairs: 2,
      verdicts: [
        { index: 3, kg: 'k', kind: 'correct' },
        { index: 3, kg: 'k', kind: 'wrong', why: 'x' },
      ],
    };
    expect(readVerdicts(doubled)).toBeUndefined();
  });
});

describe('describePaired', () => {
  it('says the comparison, the disagreement and the boundary, in that order', () => {
    const left = file('run 1', verdicts([
      ...repeat('correct', 460),
      ...repeat('correct', 18),
      ...repeat('wrong', 23),
      ...repeat('wrong', 465),
    ]));
    const right = file('run 2', verdicts([
      ...repeat('correct', 460),
      ...repeat('wrong', 18),
      ...repeat('correct', 23),
      ...repeat('wrong', 465),
    ]));
    const lines = describePaired(pairedOf(left, right), 'run 1', 'run 2');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('paired: 966 questions both readings scored (0 unread on one side, 0 in one file only)');
    expect(lines[1]).toBe('paired: 460 both, 18 only run 1, 23 only run 2, 465 neither');
    expect(lines[2]).toContain('discordant 41 of 966 = 4.24%, net +5 for run 2');
    expect(lines[2]).toContain('a delta below 1.33pp is two draws of one arm');
    expect(lines[3]).toBe('paired: exact McNemar p = 0.533 over 41 discordant pairs');
  });

  it('prints a negative net without a sign of its own, and a share as a percentage', () => {
    const left = file('a', verdicts(['correct', 'correct', 'wrong']));
    const right = file('b', verdicts(['wrong', 'wrong', 'correct']));
    const lines = describePaired(pairedOf(left, right), 'a', 'b');
    expect(lines[1]).toBe('paired: 0 both, 2 only a, 1 only b, 0 neither');
    expect(lines[2]).toContain('discordant 3 of 3 = 100.00%, net -1 for b');
  });
});
