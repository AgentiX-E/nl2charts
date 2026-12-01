/**
 * The first correctness-level reading for standing question 10 (Z.67 P0, r244).
 *
 * r238b measured our default renderer at 1.82 against LIDA's 4.53 on the same 94 rows — a 2.81pp
 * deficit that located the Text2Viz gap on the generation side. But that 1.82 described the DEFAULT
 * rule form; the product's opt-in advisor (a cached deepseek-reasoner mark choice) was never graded
 * at pixel level. Dispatch `46685441214` graded it on the same grader, decode and window. This
 * tool recomputes the three-arm pair from the committed artifact so the conclusion is arithmetic
 * over recorded verdicts, not a number copied out of a log.
 *
 * The claim it pins: the advisor form lifts correctness from 1.82 to 4.04 (+2.22, p<0.01) and is
 * no longer significantly behind LIDA (−0.47, p=0.62), while the rule−LIDA reproduction stays at
 * −2.81/t=−5.41. Sign guards stop a reader from claiming the gap in the wrong direction.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeThreeArmPair, type PairTable } from '../tools/text2vis-advisor-pair.mjs';

const ROOT = process.cwd();
const BASELINE = JSON.parse(
  readFileSync(join(ROOT, 'eval/baseline/text2vis-advisor-pair.json'), 'utf8'),
) as Parameters<typeof computeThreeArmPair>[0];

describe('the three-arm pair is arithmetic over the committed verdicts', () => {
  const table: PairTable = computeThreeArmPair(BASELINE);

  it('records the same instrument and window for all three arms', () => {
    expect(BASELINE.instrument.model).toBe('glm-4.6v');
    expect(BASELINE.instrument.endpoint).toBe('zhipu');
    expect(BASELINE.instrument.thinking).toBeNull();
    expect(BASELINE.instrument.window).toBe('first 100 questions');
  });

  it('reproduces the r238b rule-vs-LIDA deficit from the raw verdicts', () => {
    expect(table.means.rule).toBeCloseTo(1.82, 1);
    expect(table.means.lida).toBeCloseTo(4.53, 1);
    expect(table.ruleVsLida.n).toBe(94);
    expect(table.ruleVsLida.meanDiff).toBeCloseTo(-2.81, 1);
    expect(table.ruleVsLida.t).toBeCloseTo(-5.41, 1);
  });

  it('shows the opt-in advisor closing most of the gap', () => {
    expect(table.means.advisor).toBeCloseTo(4.04, 1);
    expect(table.advisorVsRule.n).toBe(100);
    expect(table.advisorVsRule.meanDiff).toBeCloseTo(2.22, 1);
    expect(table.advisorVsRule.t).toBeGreaterThan(3);
  });

  it('shows the advisor no longer significantly behind LIDA, with the sign intact', () => {
    expect(table.advisorVsLida.n).toBe(94);
    expect(table.advisorVsLida.meanDiff).toBeLessThan(0); // still behind, not ahead
    expect(table.advisorVsLida.meanDiff).toBeCloseTo(-0.47, 1);
    expect(Math.abs(table.advisorVsLida.t)).toBeLessThan(2); // not significant
  });

  it('agrees with the McNemar good-chart reading: advisor beats rule, ties LIDA', () => {
    expect(table.goodChart.advisorVsRule.p).toBeLessThan(0.001);
    expect(table.goodChart.advisorVsRule.onlyFirst).toBeGreaterThan(table.goodChart.advisorVsRule.onlySecond);
    expect(table.goodChart.lidaVsAdvisor.p).toBeGreaterThan(0.05);
  });

  it('records the honest cost: 42 paid calls, 58 cached, ¥0.154', () => {
    expect(BASELINE.arms.advisor.calls).toBe(42);
    expect(BASELINE.arms.advisor.cached).toBe(58);
    expect(BASELINE.arms.advisor.yuan).toBeCloseTo(0.154, 2);
  });
});
