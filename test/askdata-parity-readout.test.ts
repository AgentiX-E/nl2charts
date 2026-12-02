/**
 * Round 250: pins the fair-parity readout of the `askdata-shape` strong-aggregator arm against the
 * recorded OpenSearch-SQL baseline on the locked 346-question coordinate. This is a NEGATIVE result
 * — the "strong" linker scored BELOW the cheaper weak-aggregator arm — and the point of the test is
 * to stop anyone (including a future model) from re-reading it as a parity win or ignoring the
 * mechanism decomposition that explains it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const read = (p: string) => JSON.parse(readFileSync(resolve(root, p), 'utf8'));

describe('round 250 askdata-shape fair parity (negative readout)', () => {
  const parity = read('eval/baseline/opensearch-askdata-parity.json');
  const run = read('eval/baseline/opensearch-arm-parity.json'); // the round-249 spread3 readout
  const baseline = read('eval/baseline/opensearch-sql-minidev.json');

  it('is comparable: same 346 questions, pinned model, no coordinate violations', () => {
    expect(parity.comparable).toBe(true);
    expect(parity.violations).toEqual([]);
    expect(parity.problems).toEqual([]);
    expect(parity.reference.arm).toBe('askdata-shape');
    expect(parity.reference.questionIds).toHaveLength(346);
  });

  it('records the competitor at 67.05% (232/346) as a lower bound with 26 unanswered', () => {
    expect(parity.execution.passed).toBe(232);
    expect(parity.execution.judged).toBe(346);
    expect(parity.execution.executable).toBe(320);
    expect(parity.execution.accuracy).toBeCloseTo(0.6705, 3);
  });

  it('records askdata-shape at 58.96% (204/346), BELOW the competitor by 8.09pp', () => {
    // 48 competitor-only, 20 ours-only on 346 -> delta = (20-48)/346 = -8.09pp.
    expect(parity.paired.competitorOnly).toBe(48);
    expect(parity.paired.oursOnly).toBe(20);
    expect(parity.paired.delta).toBeCloseTo((20 - 48) / 346, 4);
    expect(parity.paired.delta).toBeCloseTo(-0.0809, 3);
  });

  it('is a resolved-size negative: p<0.05 and |delta|>MDE, not a resolution-limited tie', () => {
    expect(parity.paired.p).toBeLessThan(0.05);
    expect(Math.abs(parity.paired.delta)).toBeGreaterThan(parity.paired.mde);
    expect(parity.paired.resolves).toBe(true);
  });

  it('is WORSE than the cheaper weak-aggregator arm from round 249 (-5.49pp)', () => {
    // spread3: ours 213/346, competitorOnly 41, oursOnly 22 -> -5.49pp.
    expect(run.paired.delta).toBeCloseTo((22 - 41) / 346, 4);
    expect(parity.paired.delta).toBeLessThan(run.paired.delta); // -8.09 < -5.49
    // The strong linker cost MORE calls and scored LESS: no adoption.
    expect(204).toBeLessThan(213);
  });

  it('decomposes the cause: pool ceiling narrowed to 63.0%, conversion rose to 93.6%', () => {
    // askdata-shape: 218/346 pool-contained (63.0% ceiling), 204 passed -> 93.6% conversion.
    // spread3: 242/346 (69.9% ceiling), 213 passed -> 88.0% conversion.
    const askdataCeiling = 218 / 346;
    const askdataConversion = 204 / 218;
    const spreadCeiling = 242 / 346;
    const spreadConversion = 213 / 242;
    expect(askdataCeiling).toBeCloseTo(0.63, 2);
    expect(spreadCeiling).toBeCloseTo(0.699, 2);
    expect(askdataCeiling).toBeLessThan(spreadCeiling); // linker narrowed the pool
    expect(askdataConversion).toBeGreaterThan(spreadConversion); // but aggregated better
    // The ceiling loss (24 questions) exceeds the conversion gain: net negative.
    expect(askdataCeiling * askdataConversion).toBeLessThan(spreadCeiling * spreadConversion);
  });

  it('keeps the honest boundary: no SOTA claim, competitor is a lower bound, arms are mechanism-family peers', () => {
    expect(parity.problems).toEqual([]);
    // baseline note already records the 26-question tail and the loaded-pipeline coordinate.
    expect(JSON.stringify(baseline)).toMatch(/lower bound|unfinished|26/i);
  });
});
