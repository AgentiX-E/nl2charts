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
import { BENCH_ARMS, armUsesExemplars } from '../eval/graph/run.js';
import { REAL_ARMS } from '../eval/graph/real.js';
import { GRAPH_LADDER } from '../eval/graph/ladder.js';
import type { GraphBenchArm } from '../eval/graph/run.js';

interface PairedCount {
  against: string;
  won: number;
  lost: number;
}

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
  note?: string;
  why?: string;
  /** How many examples the prompt showed, on the arms that read them: k is part of the coordinate. */
  shots?: number;
  /** Present on the pool: the seven shards it is the sum of, and the rate each one reads. */
  graphs?: { graph: string; correct: number; total: number; ex: number }[];
  meanOfGraphRates?: number;
  /**
   * The paired comparisons the reading was published with, named by the entry each was taken against.
   *
   * Structured rather than left in `note`, because a promotion is a paired test and a table that
   * prints the p must be able to read the counts without parsing a sentence. A list when one reading
   * answers two questions — the step above it, and how far it moved against the reading it replaced.
   */
  paired?: PairedCount | PairedCount[];
  /** A per-question column read from the same dispatch, with the census its rate divides by. */
  psjs?: { rate: number; total: number; census: Record<string, number> };
  executable?: { rate: number; total: number; census: Record<string, number> };
}

const ledger = JSON.parse(readFileSync(new URL('../eval/graph/real-metrics.json', import.meta.url), 'utf8')) as {
  readings: Record<string, Entry>;
  superseded: Entry[];
  /**
   * Arms that have shipped and have not been dispatched yet, with what the dispatch costs.
   *
   * The guard below used to demand a reading for every arm only the released corpus can price, which
   * fires *after* the arm exists but says nothing about the commit that added it: an arm can be
   * pushed, and the guard goes red only in the next commit that notices. A declaration is the state
   * between the two — the arm is named, its price is stated, and the guard refuses a declaration
   * that has since been measured, so the table can only shrink and every shrink is a dispatch.
   */
  declared?: { arm: string; price: string; why: string }[];
  /**
   * Arms the released corpus cannot read at all, with the run that measured the refusal.
   *
   * A hole a purchase would fill and a rung no dispatch can read are different facts, and the ladder
   * prints them differently: "no reading" invites a buyer, `blocked` tells them not to look.
   */
  blocked?: { arm: string; because: string; run?: number; why: string }[];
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
      // A reading costs something; a *void* run may cost nothing, and the one in this ledger that
      // did is the evidence that the provider was unreachable. That entry has to say so.
      if (entry.why === undefined) {
        expect(entry.spend.yuan, entry.graph).toBeGreaterThan(0);
      } else if (entry.spend.yuan === 0) {
        expect(entry.why, `${entry.graph}: an entry that spent nothing must say why`).toMatch(/no tokens|nothing was billed|spent nothing/);
      }
      // A superseded reading carries `why` instead of `note`; both are prose a reader needs.
      const prose = entry.note ?? entry.why ?? '';
      expect(prose.length, entry.graph).toBeGreaterThan(40);
    }
  });

  it('keeps every measured column over the row\'s own denominator', () => {
    // The board prints the three columns on one row, so a column whose denominator is smaller than
    // the row's is a rate over a different population wearing the same label — the error the pool's
    // own guard exists to prevent, checked here on the ledger a reader actually quotes from.
    for (const entry of entries) {
      for (const key of ['psjs', 'executable'] as const) {
        const column = entry[key];
        if (column === undefined) continue;
        expect(column.total, `${entry.graph}:${key} total`).toBe(entry.total);
        expect(column.rate, `${entry.graph}:${key} rate`).toBeGreaterThan(0);
        expect(column.rate, `${entry.graph}:${key} rate`).toBeLessThanOrEqual(1);
        const censused = Object.values(column.census).reduce((sum, one) => sum + one, 0);
        expect(censused, `${entry.graph}:${key} census`).toBe(column.total);
      }
    }
  });

  it('carries all three columns on the pool, because a row is only comparable as a row', () => {
    expect(ledger.readings.pooled?.psjs?.total).toBe(ledger.readings.pooled?.total);
    expect(ledger.readings.pooled?.executable?.total).toBe(ledger.readings.pooled?.total);
  });

  it('keeps a superseded reading only with the reason it was replaced', () => {
    for (const entry of ledger.superseded) {
      expect(entry.why, entry.graph).toBeDefined();
      expect((entry.why as string).length).toBeGreaterThan(40);
    }
  });

  it('states the denominator the leaderboard row is being compared against', () => {
    const row = BENCHMARKS.find((benchmark) => benchmark.id === 'cypherbench');
    // The pool is the leaderboard's own denominator, so the row is no longer narrowed and no longer
    // `partial`: a rate over 2,348 of 2,348 is the claim the leaderboard makes, and `narrowed` is
    // defined as present iff the reading covers fewer questions than that.
    expect(row?.status).toBe('measured');
    expect(row?.narrowed).toBeUndefined();
    expect(ledger.readings['pooled']?.total).toBe(2348);
    // The row points at the ledger, not at a sentence: a reading whose file moved is a red build.
    expect(row?.reading?.file).toBe('eval/graph/real-metrics.json');
    expect(row?.reading?.path).toEqual(['readings', 'pooled-quoting-330', 'exPercent']);
  });

  it('cites the pool of the arm the product runs, on all three of the board\'s columns', () => {
    // Three files agree about one number: the ledger the gate reads (`default-arm.json`), the
    // artifact it reads that ledger against, and the board row a reader quotes. Any two of them
    // agreeing is the state this repository has already shipped twice — the default arm measured
    // better than the row said, and the row was the number people read.
    const defaultArm = JSON.parse(
      readFileSync(new URL('../eval/graph/default-arm.json', import.meta.url), 'utf8'),
    ) as { arm: string };
    const row = BENCHMARKS.find((benchmark) => benchmark.id === 'cypherbench');
    const key = row?.reading?.path?.[1];
    expect(key).toBeDefined();
    const cited = ledger.readings[key as string] as Entry | undefined;
    expect(cited?.arm).toBe(defaultArm.arm);
    expect(cited?.total).toBe(2348);
    // And the two sub-columns come from the same entry, because a row is only comparable as a row.
    for (const column of row?.also ?? []) {
      expect(column.reading.path?.[1], column.metric).toBe(key);
    }
  });

  it('names how many examples a reading showed, when its arm reads them', () => {
    // `llm-link` at k = 1 and at k = 3 are two readings of two prompts. The pooled reading that
    // took the default read three, and the shards that led to it record three — a ledger that keeps
    // the rate and drops the count is quoting a number nobody can dispatch again.
    for (const entry of entries) {
      // An arm the runner cannot dispatch has no prompt to under-specify; the ones it can dispatch
      // are the population this rule is about.
      if (!(REAL_ARMS as readonly string[]).includes(entry.arm)) continue;
      if (!armUsesExemplars(entry.arm as GraphBenchArm) || entry.why !== undefined) continue;
      expect(entry.shots, `${entry.graph}:${entry.arm}`).toBeGreaterThan(0);
    }
  });

  it('holds a reading, or a declaration with a price, for every arm only the released corpus can price', () => {
    // The board grid has a registry that refuses a cell with neither a reading nor a declaration.
    // An arm in `REAL_ARMS` but not in `BENCH_ARMS` is outside that grid by construction — no board
    // can price it — so this is the one place that can say "an arm shipped and nobody measured it".
    const realOnly = REAL_ARMS.filter((arm) => !BENCH_ARMS.includes(arm));
    expect(realOnly.length).toBeGreaterThan(0);
    const measured = new Set(entries.map((entry) => entry.arm));
    const declared = new Set((ledger.declared ?? []).map((item) => item.arm));
    expect(realOnly.filter((arm) => !measured.has(arm) && !declared.has(arm))).toEqual([]);
    // A declaration is a promise with a cost attached, not a shrug: an arm named without a price is
    // an arm nobody intends to dispatch.
    for (const item of ledger.declared ?? []) {
      expect(item.price, item.arm).toMatch(/¥\d/);
      expect(item.why.length, item.arm).toBeGreaterThan(40);
      expect(measured.has(item.arm), `${item.arm} is declared and also measured — drop the declaration`).toBe(false);
    }
  });

  it('holds a paired count as a field, against an entry that exists', () => {
    // A promotion decision is a paired test, and the ledger used to carry that test only as a
    // sentence in `note` — which is why the ladder needed the counts as data to print them. A field
    // that names an entry the file does not contain is a count nobody can check, so the reference is
    // checked here rather than discovered by a reader.
    for (const entry of entries) {
      if (entry.paired === undefined) continue;
      const pairs = Array.isArray(entry.paired) ? entry.paired : [entry.paired];
      // Two counts against the same entry are one comparison stored twice, and the ladder would pick
      // whichever came first: the list is a set, so a duplicate is a file error rather than a detail.
      expect(new Set(pairs.map((pair) => pair.against)).size, `${entry.graph}/${entry.arm}`).toBe(pairs.length);
      for (const pair of pairs) {
        // A superseded entry keeps the name it was filed under, which is what lets a re-read point at
        // the reading it replaced: the reference resolves through history or not at all.
        const retired = (ledger.superseded as { key?: string }[]).find((item) => item.key === pair.against);
        const against = ledger.readings[pair.against] ?? retired;
        expect(against, `${entry.graph}/${entry.arm} pairs against ${pair.against}, which is not in the ledger`).toBeDefined();
        expect(pair.won + pair.lost).toBeGreaterThan(0);
        // And the sentence has to agree with the field, or the two are two facts about one comparison.
        expect(entry.note).toMatch(new RegExp(`${pair.won}(?: questions)? won, ${pair.lost} lost`));
      }
    }
  });

  it('names a rung the corpus cannot read, with the run that measured the refusal', () => {
    // Round 330 dispatched `llm-link-exemplar` to fill the ladder's last hole and every graph refused
    // before the first call: the unmasked block retrieves from the question's own schema, and the
    // released split shares none with the train split. The refusal is worth more than a blank row —
    // it says the rung cannot be bought — but only if it stays a measurement rather than an opinion.
    for (const item of ledger.blocked ?? []) {
      expect(GRAPH_LADDER.map((rung) => rung.arm), `${item.arm} is blocked and not on the ladder`).toContain(item.arm);
      // A rung with a pooled reading is not blocked; the two statements contradict each other.
      const pooled = Object.values(ledger.readings).filter((entry) => entry.arm === item.arm && entry.graph === 'all');
      expect(pooled, `${item.arm} is blocked and also has a pooled reading`).toHaveLength(0);
      expect(item.because.length).toBeGreaterThan(40);
      expect(item.why.length).toBeGreaterThan(200);
      // The run is what makes it a refusal someone can re-read rather than a claim about the corpus.
      expect(item.run, `${item.arm}: a block without a run is an opinion`).toBeTypeOf('number');
    }
  });

  it('names every graph in the pool, so the rate can be taken apart', () => {
    const pooled = ledger.readings['pooled'];
    if (pooled === undefined || pooled.graphs === undefined || pooled.meanOfGraphRates === undefined) {
      throw new Error('the ledger has no pool, so the board row that cites it has nothing to cite');
    }
    // The pool is a sum of seven shards, and the mean of their rates is not the pool: a graph's
    // weight is its question count. Both facts have to survive in the ledger or the number cannot
    // be argued with.
    expect(pooled.graphs).toHaveLength(7);
    expect(new Set(pooled.graphs.map((entry) => entry.graph)).size).toBe(7);
    expect(pooled.graphs.reduce((sum, entry) => sum + entry.correct, 0)).toBe(pooled.correct);
    expect(pooled.graphs.reduce((sum, entry) => sum + entry.total, 0)).toBe(pooled.total);
    expect(pooled.meanOfGraphRates).toBeGreaterThan(pooled.exPercent);
  });
});
