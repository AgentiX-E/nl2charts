/**
 * The frozen reading of the dispatched two-hop path-block arm and its closed-lever record.
 *
 * The artifact, the ledger entry and the closed-levers registry are three files that must agree
 * about one dispatch: the arithmetic is recomputed here from the two arm counts and the paired
 * flips, so a transcript that carries a stale number fails rather than passing as a measurement.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';

interface Arm {
  readonly arm: string;
  readonly passed: number;
  readonly total: number;
  readonly tokens: { readonly prompt: number; readonly completion: number; readonly cached: number };
  readonly billYuan: number;
}

const frozen = JSON.parse(
  readFileSync(new URL('../eval/baseline/cypher-two-hop-paths.json', import.meta.url), 'utf8'),
) as {
  run: string;
  commit: string;
  questions: number;
  arms: [Arm, Arm];
  graphs: { graph: string; baseline: number; candidate: number; total: number }[];
  verdict: {
    verdict: string;
    action: string;
    left: string;
    right: string;
    lever: string;
    examined: number;
    wins: number;
    losses: number;
    p: number;
    deltaPp: number;
    bars: { bar: string; passed: boolean }[];
  };
};

describe('the frozen reading of the dispatched two-hop path-block arm', () => {
  it('recomputes the paired delta and exact p from the arm counts', () => {
    const [baseline, candidate] = frozen.arms;
    expect(baseline.total).toBe(2348);
    expect(candidate.total).toBe(2348);
    expect(frozen.questions).toBe(2348);
    const net = candidate.passed - baseline.passed;
    expect(frozen.verdict.wins - frozen.verdict.losses).toBe(net);
    expect(net).toBe(-31);
    expect(frozen.verdict.deltaPp).toBeCloseTo((net / 2348) * 100, 10);
    expect(frozen.verdict.p).toBeCloseTo(mcnemarExact(frozen.verdict.wins, frozen.verdict.losses), 12);
  });

  it('records the four bars with the accuracy bar failed and the budget bar passed', () => {
    expect(frozen.verdict.verdict).toBe('close');
    expect(frozen.verdict.action).toBe('close-lever');
    expect(frozen.verdict.lever).toBe('two-hop-path-block');
    const accuracy = frozen.verdict.bars.find((bar) => bar.bar === 'accuracy');
    const budget = frozen.verdict.bars.find((bar) => bar.bar === 'budget');
    expect(accuracy?.passed).toBe(false);
    expect(budget?.passed).toBe(true);
    const [baseline, candidate] = frozen.arms;
    expect(candidate.tokens.prompt / baseline.tokens.prompt).toBeLessThan(1.2);
    expect(candidate.billYuan / baseline.billYuan).toBeLessThan(1.5);
  });

  it('agrees with the ledger entry and the closed-levers registry', () => {
    const ledger = JSON.parse(
      readFileSync(new URL('../eval/graph/real-metrics.json', import.meta.url), 'utf8'),
    ) as {
      readings: Record<string, { arm: string; correct: number; total: number; run: number; commit: string; paired?: { against: string; won: number; lost: number } }>;
      declared?: { arm: string }[];
    };
    const entry = ledger.readings['pooled-paths-387'];
    expect(entry?.arm).toBe(frozen.arms[1].arm);
    expect(entry?.correct).toBe(frozen.arms[1].passed);
    expect(entry?.total).toBe(2348);
    expect(entry?.run).toBe(49828321357);
    expect(entry?.commit).toBe(frozen.commit);
    expect(entry?.paired).toEqual({ against: 'pooled-arrow-364', won: 47, lost: 78 });
    expect((ledger.declared ?? []).some((item) => item.arm === frozen.arms[1].arm)).toBe(false);

    const registry = JSON.parse(
      readFileSync(new URL('../eval/baseline/closed-levers.json', import.meta.url), 'utf8'),
    ) as { levers: { id: string; domain: string; evidence: string; reason: string }[] };
    const lever = registry.levers.find((item) => item.id === 'two-hop-path-block');
    expect(lever?.domain).toBe('text2cypher');
    expect(lever?.evidence).toContain(frozen.run);
    expect(lever?.reason).toContain('82.92%');
    expect(lever?.reason).toContain('84.24%');
  });
});
