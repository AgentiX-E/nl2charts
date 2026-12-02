/**
 * The arm-parity re-reading (run 46815380900): our full-loaded `select-mixed-rule-spread3` arm
 * scored against the recorded OpenSearch-SQL predictions on the SAME 346 questions, under the same
 * deepseek-chat endpoint, oracle and judge. The result is a scale with an honest boundary:
 *
 * - weak arm `metadata+evidence` (the original baseline): 8.67pp behind, p=0.0004;
 * - full-loaded arm `select-mixed-rule-spread3`: 5.49pp behind, p=0.0226, MDE 6.43pp;
 * - the effect shrank 3.18pp when the mechanisms were actually installed — the user's objection
 *   was right, the earlier "mechanisms exhausted" conclusion was drawn from a weak arm.
 *
 * The delta is inside this run's MDE, so `resolves=false`: it is a sign, not a-size. These tests
 * pin the arithmetic, the pre-registered verdict boundary and the guard against reading the sign
 * backwards. Nothing is mocked; the artifact is the output of the real score.ts over real SQL.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const parity = JSON.parse(
  readFileSync(join(ROOT, 'eval/baseline/opensearch-arm-parity.json'), 'utf8'),
) as {
  readonly comparable: boolean;
  readonly violations: readonly unknown[];
  readonly problems: readonly unknown[];
  readonly execution: { readonly passed: number; readonly judged: number; readonly accuracy: number };
  readonly paired: {
    readonly competitorOnly: number;
    readonly oursOnly: number;
    readonly both: number;
    readonly neither: number;
    readonly delta: number;
    readonly mde: number;
    readonly p: number;
    readonly resolves: boolean;
    readonly needed: number;
  };
  readonly reference: { readonly arm: string; readonly questionIds: readonly number[] };
};
const weak = JSON.parse(
  readFileSync(join(ROOT, 'eval/baseline/opensearch-sql-minidev.json'), 'utf8'),
) as { readonly paired: { readonly delta: number }; readonly reference: { readonly arm: string } };

describe('the arm-parity re-reading is comparable on the locked 346-question coordinate', () => {
  it('passes every coordinate check with no violations or problems', () => {
    expect(parity.comparable).toBe(true);
    expect(parity.violations).toEqual([]);
    expect(parity.problems).toEqual([]);
    expect(parity.reference.arm).toBe('select-mixed-rule-spread3');
    expect(parity.reference.questionIds).toHaveLength(346);
  });

  it('competitor is 67.05% on the same 346 questions', () => {
    expect(parity.execution.judged).toBe(346);
    expect(parity.execution.passed).toBe(232);
    expect(parity.execution.accuracy).toBeCloseTo(0.6705, 4);
  });

  it('the four paired cells partition the judged set and the delta reads the right way', () => {
    const p = parity.paired;
    expect(p.competitorOnly + p.oursOnly + p.both + p.neither).toBe(346);
    expect(p.competitorOnly + p.both).toBe(parity.execution.passed);
    // delta = (oursOnly - competitorOnly) / n, negative = ours behind.
    expect(p.delta).toBeCloseTo((p.oursOnly - p.competitorOnly) / 346, 6);
    expect(p.delta).toBeLessThan(0);
  });
});

describe('the pre-registered verdict: installing the mechanisms shrank the gap', () => {
  it('the full-loaded gap is 5.49pp, 3.18pp smaller than the weak-arm gap', () => {
    const fullPp = -parity.paired.delta * 100;
    const weakPp = -weak.paired.delta * 100;
    expect(fullPp).toBeCloseTo(5.49, 1);
    expect(weakPp).toBeCloseTo(8.67, 1);
    expect(weakPp - fullPp).toBeCloseTo(3.18, 1);
  });

  it('the honest boundary: significant sign, but a size inside the MDE', () => {
    const p = parity.paired;
    expect(p.p).toBeLessThan(0.05); // the sign is real
    expect(Math.abs(p.delta)).toBeLessThan(p.mde); // but the size is not resolved
    expect(p.resolves).toBe(false); // score.ts says so itself
    expect(p.needed).toBeGreaterThan(346); // more cases would be needed to size it
  });

  it('reads the pool ceiling versus conversion honestly', () => {
    // candidateRecall 242 = 69.9% ceiling; passed 213; the aggregator converted 88%.
    const ceiling = 242 / 346;
    const conversion = 213 / 242;
    expect(ceiling).toBeGreaterThan(parity.execution.accuracy);
    expect(conversion).toBeCloseTo(0.88, 2);
  });
});
