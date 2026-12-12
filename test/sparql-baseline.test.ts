/**
 * The SPARQL arm's baseline file, checked against itself.
 *
 * A baseline is a claim in arithmetic: `correct / scored` has to be the percentage the manifest cites,
 * the execution counts have to add up to the questions asked, the repair's four buckets have to be the
 * answers that did not run, and the p-value has to be the one those discordant pairs produce. None of
 * that is checked by the coverage gate — it only asks whether the number is a number — so it is checked
 * here, from the counts in the file.
 *
 * The file now describes the shipped configuration, which includes the repair, and keeps the arm alone
 * as a nested record. That ordering is deliberate: the row a reader compares against a leaderboard is
 * the one the product runs, and the ablation is the thing that explains it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Paired {
  readonly scored: number;
  readonly bothRight: number;
  readonly beforeOnly?: number;
  readonly afterOnly?: number;
  readonly firstOnly: number;
  readonly secondOnly: number;
  readonly bothWrong: number;
  readonly discordant: number;
  readonly discordantPercent: number;
  readonly mcnemarExactP: number;
  readonly oneSidedByConstruction?: boolean;
  readonly queriesDifferingVerbatim?: number;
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
  readonly repair: {
    readonly executed: number;
    readonly didNotRun: number;
    readonly stopped: number;
    readonly normalised: number;
    readonly repairedByCall: number;
    readonly keptBecauseTheRepairDidNotRun: number;
    readonly graphsUnreadable: readonly string[];
    readonly calls: number;
    readonly promptTokens: number;
    readonly cachedPromptTokens: number;
    readonly completionTokens: number;
    readonly yuan: number;
    readonly paired: Paired;
  };
  readonly armOnly: {
    readonly correct: number;
    readonly accuracyPercent: number;
    readonly readPercent: number;
    readonly correctOverEmpty: number;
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
  };
  readonly reproduction?: {
    readonly run: number;
    readonly correct: number;
    readonly accuracyPercent: number;
    readonly read: number;
    readonly unread: number;
    readonly paired: Paired;
    readonly note: string;
  };
}

const read = (): Baseline =>
  JSON.parse(readFileSync('eval/baseline/spider4sparql-arm.json', 'utf8')) as Baseline;

/** The exact McNemar p-value: a two-sided binomial over the discordant pairs. */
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

/** What one block of tokens costs at deepseek-chat's published rate, in yuan. */
function bill(prompt: number, cached: number, completion: number): number {
  return ((prompt - cached) * 2 + cached * 0.04 + completion * 8) / 1_000_000;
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
    // One question got no plan at all — the model answered the product's request with prose — and it
    // still occupies its place on the board rather than becoming a missing row.
    expect(file.refused).toBe(1);
    expect(file.correct + file.unread).toBeLessThanOrEqual(file.scored);
  });

  it('accounts for every answer the repair pass executed', () => {
    const file = read();
    // The four buckets of a first attempt: it ran, it was stopped by the budget, it was made runnable
    // by the grouping normalisation, or it did not run. Anything left over would be an answer nobody
    // accounted for.
    const ranFirstTime = file.repair.executed - file.repair.stopped - file.repair.normalised - file.repair.didNotRun;
    expect(ranFirstTime).toBeGreaterThan(0);
    expect(
      ranFirstTime + file.repair.stopped + file.repair.normalised + file.repair.didNotRun,
    ).toBe(file.repair.executed);
    // Every answer that did not run was either repaired by a call or kept as it was.
    expect(file.repair.repairedByCall + file.repair.keptBecauseTheRepairDidNotRun).toBe(file.repair.didNotRun);
    // The one graph with no engine keeps its own questions, and they are the difference between the
    // board and what the pass could execute.
    expect(file.repair.graphsUnreadable).toEqual(['wta_1']);
    // 62 questions belong to the graph with no engine, and one is the refusal: neither was executed,
    // and both keep their place in the file.
    expect(file.asked - file.repair.executed).toBe(63);
  });

  it('prices both halves of the run from the tokens they report', () => {
    const file = read();
    const phaseOnePrompt = file.promptTokens - file.repair.promptTokens;
    const phaseOneCached = file.cachedPromptTokens - file.repair.cachedPromptTokens;
    const phaseOneCompletion = file.completionTokens - file.repair.completionTokens;
    expect(phaseOneCached).toBe(998_272);
    expect(phaseOneCompletion).toBe(101_035);
    // The total is the sum of the two bills, rounded once: subtracting the two printed figures would
    // compare a rounded difference against an exact one and fail by the rounding.
    const phaseOne = bill(phaseOnePrompt, phaseOneCached, phaseOneCompletion);
    const phaseTwo = bill(file.repair.promptTokens, file.repair.cachedPromptTokens, file.repair.completionTokens);
    expect(phaseOne + phaseTwo).toBeCloseTo(file.yuan, 2);
    expect(phaseTwo).toBeCloseTo(file.repair.yuan, 2);
    expect(file.yuan).toBeCloseTo(1.36, 2);
    expect(file.calls).toBe(file.asked + file.repair.calls);
  });

  it('keeps the blank-gold count inside the correct count and the scored pool', () => {
    const file = read();
    expect(file.correctOverEmpty).toBeGreaterThan(0);
    expect(file.correctOverEmpty).toBeLessThan(file.correct);
    expect(file.blankGolds).toBeLessThan(file.scored);
  });

  it('adds the repair pair up, and the gain is exactly the answers that never ran', () => {
    const file = read();
    const paired = file.repair.paired;
    const beforeOnly = paired.beforeOnly ?? 0;
    const afterOnly = paired.afterOnly ?? 0;
    expect(paired.bothRight + beforeOnly + afterOnly + paired.bothWrong).toBe(paired.scored);
    expect(beforeOnly).toBe(0);
    expect(paired.discordant).toBe(beforeOnly + afterOnly);
    expect(paired.discordantPercent).toBeCloseTo((100 * paired.discordant) / paired.scored, 2);
    // The invariant, stated as arithmetic: an answer can only be replaced if it did not run, so no
    // correct answer can be lost and the whole gain is the after-only column.
    expect(paired.bothRight + beforeOnly).toBe(513);
    expect(paired.bothRight + afterOnly).toBe(file.correct);
    expect(file.correct - 513).toBe(afterOnly);
    expect(paired.oneSidedByConstruction).toBe(true);
  });

  it('recomputes both p-values from their discordant pairs', () => {
    const file = read();
    expect(file.repair.paired.mcnemarExactP).toBeCloseTo(exact(file.repair.paired.discordant, 0), 20);
    const arm = file.armOnly.redispatch.paired;
    expect(arm.mcnemarExactP).toBeCloseTo(exact(arm.discordant, arm.firstOnly), 3);
  });

  it('records that most textual variation is not a different answer', () => {
    const paired = read().armOnly.redispatch.paired;
    // 265 queries rewritten, 41 verdicts moved: the gap between those two numbers is the reason the
    // board's comparison is on result sets rather than on text.
    expect(paired.queriesDifferingVerbatim ?? 0).toBeGreaterThan(paired.discordant);
    expect(paired.queriesDifferingVerbatim ?? 0).toBeLessThan(read().scored);
  });

  it('describes the arm alone as the two dispatches that measured its flip rate', () => {
    const file = read();
    const arm = file.armOnly;
    expect(arm.accuracyPercent).toBeCloseTo((100 * arm.correct) / file.scored, 2);
    expect(arm.redispatch.accuracyPercent).toBeCloseTo((100 * arm.redispatch.correct) / file.scored, 2);
    expect(arm.redispatch.cachedPromptTokens).not.toBe(arm.cachedPromptTokens);
    const paired = arm.redispatch.paired;
    expect(paired.bothRight + paired.firstOnly).toBe(arm.correct);
    expect(paired.bothRight + paired.secondOnly).toBe(arm.redispatch.correct);
    expect(paired.bothRight + paired.firstOnly + paired.secondOnly + paired.bothWrong).toBe(paired.scored);
    // The ablation's two totals differ by five and the pair says eighteen and twenty-three, which is
    // the only reason the repair's +75 is quoted with a pair rather than as a difference of totals.
    expect(arm.redispatch.correct - arm.correct).toBe(paired.secondOnly - paired.firstOnly);
  });

  it('records the repeat dispatch, and refuses to call its +11 an improvement', () => {
    const file = read();
    const again = file.reproduction;
    expect(again).toBeDefined();
    const repeat = again as NonNullable<typeof again>;
    expect((100 * repeat.correct) / file.scored).toBeCloseTo(repeat.accuracyPercent, 2);
    expect(repeat.read + repeat.unread).toBe(file.scored);
    const paired = repeat.paired;
    expect(paired.bothRight + paired.firstOnly + paired.secondOnly + paired.bothWrong).toBe(paired.scored);
    expect(paired.discordant).toBe(paired.firstOnly + paired.secondOnly);
    // One configuration dispatched twice: each reading's total has to come back out of the other's
    // through the flipped questions alone, or the pair is measuring two different things.
    expect(paired.bothRight + paired.firstOnly).toBe(file.correct);
    expect(paired.bothRight + paired.secondOnly).toBe(repeat.correct);
    expect(repeat.correct - file.correct).toBe(paired.secondOnly - paired.firstOnly);
    expect(paired.mcnemarExactP).toBeCloseTo(exact(paired.discordant, paired.firstOnly), 6);
    // The point of the record. 75 of 965 verdicts flipped between two dispatches of the same code, so a
    // delta smaller than this board's own noise cannot be quoted as an effect of anything.
    expect(paired.mcnemarExactP).toBeGreaterThan(0.05);
    expect(paired.discordantPercent).toBeGreaterThan(4.24);
  });
});
