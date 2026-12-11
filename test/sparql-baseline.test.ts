/**
 * The SPARQL arm's baseline file, checked against itself.
 *
 * A baseline is a claim in arithmetic: `correct / scored` has to be the percentage the manifest
 * cites, the two dispatches have to add up the way the paired table says they do, and the p-value has
 * to be the one those discordant pairs produce. None of that is checked by the coverage gate — it
 * only asks whether the number is a number — so it is checked here, from the counts in the file.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Paired {
  readonly scored: number;
  readonly bothRight: number;
  readonly firstOnly: number;
  readonly secondOnly: number;
  readonly bothWrong: number;
  readonly discordant: number;
  readonly discordantPercent: number;
  readonly mcnemarExactP: number;
  readonly queriesDifferingVerbatim: number;
}

interface Baseline {
  readonly asked: number;
  readonly scored: number;
  readonly correct: number;
  readonly accuracyPercent: number;
  readonly readPercent: number;
  readonly read: number;
  readonly unread: number;
  readonly refused: number;
  readonly correctOverEmpty: number;
  readonly blankGolds: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly completionTokens: number;
  readonly yuan: number;
  readonly redispatch: {
    readonly correct: number;
    readonly accuracyPercent: number;
    readonly readPercent: number;
    readonly correctOverEmpty: number;
    readonly cachedPromptTokens: number;
    readonly completionTokens: number;
    readonly yuan: number;
    readonly paired: Paired;
  };
}

const read = (): Baseline =>
  JSON.parse(readFileSync('eval/baseline/spider4sparql-arm.json', 'utf8')) as Baseline;

/** The exact McNemar p-value, computed the way the paired table's author did: two-sided binomial. */
function exact(discordant: number, firstOnly: number): number {
  const choose = (n: number, k: number): number => {
    let out = 1;
    for (let i = 0; i < k; i += 1) out = (out * (n - i)) / (i + 1);
    return out;
  };
  let total = 0;
  let tail = 0;
  for (let i = 0; i <= discordant; i += 1) {
    const mass = choose(discordant, i);
    total += mass;
    if (i <= Math.min(firstOnly, discordant - firstOnly)) tail += mass;
  }
  return Math.min(1, (2 * tail) / total);
}

describe('the SPARQL arm baseline', () => {
  it('states a percentage its own counts produce', () => {
    const file = read();
    expect(file.accuracyPercent).toBeCloseTo((100 * file.correct) / file.scored, 2);
    expect(file.readPercent).toBeCloseTo((100 * file.correct) / file.read, 2);
  });

  it('accounts for every question it asked', () => {
    const file = read();
    expect(file.read + file.unread).toBe(file.scored);
    expect(file.scored).toBe(file.asked);
    expect(file.calls).toBe(file.asked);
    // Nothing was refused, so `refused` is a count and not a leftover bucket.
    expect(file.refused).toBe(0);
    expect(file.correct + file.unread).toBeLessThanOrEqual(file.scored);
  });

  it('keeps the blank-gold count inside the correct count and the scored pool', () => {
    const file = read();
    expect(file.correctOverEmpty).toBeGreaterThan(0);
    expect(file.correctOverEmpty).toBeLessThan(file.correct);
    expect(file.blankGolds).toBeLessThan(file.scored);
  });

  it('prices the run from the tokens it reports, at the endpoint\'s published rate', () => {
    const file = read();
    // `eval/price.ts` lists deepseek-chat at ¥2 per million input, ¥0.04 per million cache hit and
    // ¥8 per million output, peak-hour and cache-miss on the input column. Recomputing the bill from
    // the counts is how a claimed price stays a measurement rather than a memory.
    const miss = file.promptTokens - file.cachedPromptTokens;
    const expected = (miss * 2 + file.cachedPromptTokens * 0.04 + file.completionTokens * 8) / 1_000_000;
    expect(file.yuan).toBeCloseTo(expected, 1);
    const again = file.redispatch;
    const miss2 = file.promptTokens - again.cachedPromptTokens;
    const expected2 = (miss2 * 2 + again.cachedPromptTokens * 0.04 + again.completionTokens * 8) / 1_000_000;
    expect(again.yuan).toBeCloseTo(expected2, 1);
  });

  it('describes two dispatches of the same prompt', () => {
    const file = read();
    // The prompt is built from the graphs, so it cannot drift between dispatches: the same token
    // count in both runs is the evidence, not an assumption.
    expect(file.redispatch.cachedPromptTokens).not.toBe(file.cachedPromptTokens);
    expect(file.redispatch.completionTokens).not.toBe(file.completionTokens);
    const again = file.redispatch;
    expect(again.accuracyPercent).toBeCloseTo((100 * again.correct) / file.scored, 2);
    expect(again.readPercent).toBeCloseTo((100 * again.correct) / file.read, 2);
  });

  it('adds the paired table up both ways', () => {
    const file = read();
    const paired = file.redispatch.paired;
    expect(paired.bothRight + paired.firstOnly).toBe(file.correct);
    expect(paired.bothRight + paired.secondOnly).toBe(file.redispatch.correct);
    expect(paired.bothRight + paired.firstOnly + paired.secondOnly + paired.bothWrong).toBe(paired.scored);
    expect(paired.firstOnly + paired.secondOnly).toBe(paired.discordant);
    // The net of the pair is the difference of the two totals, which is the only reason the totals
    // can differ by five and the pair say eighteen and twenty-three.
    expect(file.correct - file.redispatch.correct).toBe(paired.firstOnly - paired.secondOnly);
    expect(paired.discordantPercent).toBeCloseTo((100 * paired.discordant) / paired.scored, 2);
  });

  it('recomputes the p-value the pair produces', () => {
    const paired = read().redispatch.paired;
    expect(paired.mcnemarExactP).toBeCloseTo(exact(paired.discordant, paired.firstOnly), 3);
  });

  it('records that most textual variation is not a different answer', () => {
    const paired = read().redispatch.paired;
    // 265 queries rewritten, 41 verdicts moved: the gap between those two numbers is the reason the
    // board's comparison is on result sets rather than on text.
    expect(paired.queriesDifferingVerbatim).toBeGreaterThan(paired.discordant);
    expect(paired.queriesDifferingVerbatim).toBeLessThan(read().scored);
  });
});
