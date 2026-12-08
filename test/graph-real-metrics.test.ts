/**
 * The ledger of paid readings on the released corpus.
 *
 * A rate is only a reading if it can be re-found: the commit it ran on, the run that produced it,
 * the arm and model that wrote the queries, the number of passes, and what it cost. This file is
 * where those five live, and the cases below are what keeps a hand-edited number from passing as a
 * measurement.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { BENCHMARKS } from '../eval/benchmarks.js';

interface Entry {
  graph: string;
  arm: string;
  model: string;
  samples: number;
  correct: number;
  total: number;
  ex: number;
  exPercent: number;
  exPerSample: number[];
  spend: { promptTokens: number; completionTokens: number; yuan?: number };
  commit: string;
  run: number;
  note: string;
  why?: string;
}

const ledger = JSON.parse(readFileSync(new URL('../eval/graph/real-metrics.json', import.meta.url), 'utf8')) as {
  readings: Record<string, Entry>;
  superseded: Entry[];
};

const entries: Entry[] = [...Object.values(ledger.readings), ...ledger.superseded];

describe('the real-corpus ledger', () => {
  it('keeps every rate equal to the count it came from', () => {
    for (const entry of entries) {
      expect(entry.total, entry.graph).toBeGreaterThan(0);
      expect(entry.ex, entry.graph).toBeCloseTo(entry.correct / entry.total, 4);
      expect(entry.exPercent, entry.graph).toBeCloseTo((entry.correct / entry.total) * 100, 1);
    }
  });

  it('names the coordinate of every reading, so none can be re-found only by memory', () => {
    for (const entry of entries) {
      expect(entry.commit, entry.graph).toMatch(/^[0-9a-f]{40}$/);
      expect(entry.run, entry.graph).toBeGreaterThan(0);
      expect(entry.samples, entry.graph).toBeGreaterThan(0);
      expect(entry.exPerSample, entry.graph).toHaveLength(entry.samples);
      expect(entry.spend.yuan, entry.graph).toBeGreaterThan(0);
      // A superseded reading carries `why` instead of `note`; both are prose a reader needs.
      const prose = entry.note ?? entry.why ?? '';
      expect(prose.length, entry.graph).toBeGreaterThan(40);
    }
  });

  it('keeps a superseded reading only with the reason it was replaced', () => {
    for (const entry of ledger.superseded) {
      expect(entry.why, entry.graph).toBeDefined();
      expect((entry.why as string).length).toBeGreaterThan(40);
    }
  });

  it('states the denominator the leaderboard row is being compared against', () => {
    const row = BENCHMARKS.find((benchmark) => benchmark.id === 'cypherbench');
    expect(row?.status).toBe('partial');
    expect(row?.narrowed).toMatchObject({ scored: 270, of: 2348 });
    // The row points at the ledger, not at a sentence: a reading whose file moved is a red build.
    expect(row?.reading?.file).toBe('eval/graph/real-metrics.json');
    expect(row?.reading?.path).toEqual(['readings', 'nba', 'exPercent']);
  });
});
