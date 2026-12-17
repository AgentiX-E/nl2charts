/**
 * The ladder: every mechanism priced on the pool, one rung at a time.
 *
 * The white paper has promised "what each stage is worth" for six rounds, and the material for it has
 * been in `real-metrics.json` the whole time — five of the six rungs were measured as they landed, at
 * the commit that introduced them. What was missing was the arithmetic: a reader had to find the
 * entries, subtract them, and decide whether the difference was the mechanism or the noise. Three
 * rounds of prose did that by hand, which is how a 0.30pp sampling difference came to be argued as an
 * effect in public.
 *
 * Two properties make this a measurement rather than a table:
 *
 * 1. **A rung's step is computed from the switches, not described in prose.** `recipeOf` already
 *    answers "which eleven switches does this arm resolve to", and the ladder diffs it. So a step that
 *    changes three switches at once *prints three switches* — the reader cannot attribute it to the
 *    one named in the rung's title. `llm` → `llm-link` is exactly that case: arrows, the identifier
 *    trim and the store's vocabulary, in one step, because no pool reading prices them separately.
 * 2. **The step is stated in standard errors, and the ladder refuses to compare across denominators.**
 *    A rung read on 2,348 questions and one read on 390 are two pieces of evidence about two pools;
 *    subtracting them is how a shard reading becomes a pool claim. The tool stops at the door.
 *
 * It calls no model and re-runs nothing: it reads the artifact, which is why the table can be
 * regenerated after every dispatch for free.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GRAPH_LADDER,
  changesBetween,
  formatLadder,
  ladderRows,
  main,
  pooledFor,
} from '../eval/graph/ladder.js';
import { twoProportionSigma } from '../eval/graph/promote.js';
import { armMasksExamples, armOptionsOf } from '../eval/graph/run.js';
import type { GraphBenchArm } from '../eval/graph/run.js';

const POOL = 2348;

interface Reading {
  graph: string;
  arm: string;
  model: string;
  samples: number;
  shots?: number;
  correct: number;
  total: number;
  ex: number;
  exPercent: number;
  psjs: { rate: number; total: number };
  executable: { rate: number; total: number };
  spend?: { promptTokens: number; completionTokens: number; yuan: number };
  commit: string;
  run: number;
  at: string;
  note: string;
  paired?: { against: string; won: number; lost: number } | { against: string; won: number; lost: number }[];
}

function reading(arm: GraphBenchArm, ex: number, overrides: Partial<Reading> = {}): Reading {
  return {
    graph: 'all',
    arm,
    model: 'deepseek-chat',
    samples: 3,
    shots: 3,
    correct: Math.round(ex * POOL),
    total: POOL,
    ex,
    exPercent: Number((ex * 100).toFixed(2)),
    psjs: { rate: 0.88, total: POOL },
    executable: { rate: 0.99, total: POOL },
    spend: { promptTokens: 6_460_000, completionTokens: 576_000, yuan: 17.5 },
    commit: '1e47ab17c0ffee0000000000000000000000dead',
    run: 1,
    at: '2026-12-11',
    note: '',
    ...overrides,
  };
}

/** A ledger holding the arm under one entry name, as the artifact does. */
function ledger(entries: Record<string, Reading>, superseded: unknown[] = []): Record<string, unknown> {
  return { readings: entries, superseded };
}

describe('the ladder is a sequence of one-step readings', () => {
  it('names seven rungs, each the previous one plus mechanisms', () => {
    expect(GRAPH_LADDER.map((rung) => rung.arm)).toEqual([
      'llm',
      'llm-link',
      'llm-link-exemplar',
      'llm-link-exemplar-mask',
      'llm-link-exemplar-mask-resolve',
      'llm-link-exemplar-mask-resolve-retry',
      'llm-link-exemplar-mask-resolve-retry-arrow',
      'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
    ]);
  });

  it('computes each step from the switch table, so a three-switch step cannot be called one', () => {
    // The first rung has nothing above it, so nothing changed.
    expect(changesBetween(undefined, GRAPH_LADDER[0]!.arm)).toEqual([]);
    // The floor to the shipped rewriter is three switches at once, and the table has to say so:
    // there is no pool reading of the arrow repair alone, and a ladder that printed "link" here
    // would be attributing the trim and the arrows to the vocabulary.
    expect(changesBetween('llm', 'llm-link')).toEqual(['repair', 'trimIdentifiers', 'linkValues']);
    // The four steps above it are one switch each — which is what makes their deltas readable.
    expect(changesBetween('llm-link', 'llm-link-exemplar')).toEqual(['shots']);
    expect(changesBetween('llm-link-exemplar', 'llm-link-exemplar-mask')).toEqual(['maskedExamples']);
    expect(changesBetween('llm-link-exemplar-mask', 'llm-link-exemplar-mask-resolve')).toEqual(['resolveValues']);
    expect(changesBetween('llm-link-exemplar-mask-resolve', 'llm-link-exemplar-mask-resolve-retry')).toEqual(['emptyRetry']);
    expect(changesBetween('llm-link-exemplar-mask-resolve-retry', 'llm-link-exemplar-mask-resolve-retry-arrow')).toEqual(['arrowProbe']);
    expect(changesBetween('llm-link-exemplar-mask-resolve-retry-arrow', 'llm-link-exemplar-mask-resolve-retry-arrow-clauses')).toEqual(['clauseNormaliser']);
  });

  it('reports a switch that is dropped, not only ones that are added', () => {
    // Downward is not a direction the ladder runs, but `changesBetween` is a function of two arms and
    // a walk in the other direction must not report "nothing changed" when the examples go away.
    expect(changesBetween('llm-link-exemplar', 'llm-link')).toEqual(['shots']);
  });

  it('reads the step from the recipe, so it cannot disagree with what an arm resolves to', () => {
    // Same fact, two readers: the ladder and the parity test must see one switch table.
    for (const rung of GRAPH_LADDER) {
      const options = armOptionsOf(rung.arm);
      expect(options.repair === 'arrows').toBe(changesBetween('llm', rung.arm).includes('repair'));
      expect(armMasksExamples(rung.arm)).toBe(changesBetween('llm-link-exemplar', rung.arm).includes('maskedExamples'));
    }
  });
});

describe('picking the pool reading for an arm', () => {
  it('takes the widest denominator, because a shard is not a pool', () => {
    const readings = ledger({
      nba: reading('llm-link', 0.7444, { graph: 'nba', total: 270 }),
      pooled: reading('llm-link', 0.6797),
    });
    expect(pooledFor(readings, 'llm-link')?.total).toBe(POOL);
  });

  it('refuses two readings at the widest denominator that disagree', () => {
    // Two 2,348-question readings of one arm are two pieces of evidence, not one: the ladder cannot
    // pick by key order, because the key is not part of the measurement.
    const readings = ledger({
      a: reading('llm-link', 0.6797, { run: 1 }),
      b: reading('llm-link', 0.6912, { run: 2 }),
    });
    expect(() => pooledFor(readings, 'llm-link')).toThrow(/two readings/);
  });

  it('returns nothing for an arm the artifact does not contain', () => {
    expect(pooledFor(ledger({}), 'llm')).toBeUndefined();
  });

  it('ignores the artifact\'s own prose', () => {
    // The file carries a `$comment` beside the readings; a reader that treated every member as a
    // reading would try to put a sentence on the ladder.
    const readings = { readings: { $comment: 'paid readings on the released corpus', pooled: reading('llm-link', 0.6797) } };
    expect(pooledFor(readings, 'llm-link')?.ex).toBeCloseTo(0.6797, 4);
  });

  it('takes the newer reading when two at the widest denominator agree', () => {
    // Re-reading one arm twice is allowed to reproduce the number; the two entries are then one
    // piece of evidence written twice, and the later one is the one with the run id worth quoting.
    const readings = ledger({
      first: reading('llm-link', 0.6797, { run: 1 }),
      second: reading('llm-link', 0.6797, { run: 2 }),
    });
    expect(pooledFor(readings, 'llm-link')?.run).toBe(2);
  });
});

describe('the table refuses to subtract across a coordinate', () => {
  it('refuses rungs read on different denominators', () => {
    const readings = ledger({
      llm: reading('llm', 0.5),
      'llm-link': reading('llm-link', 0.6797, { total: 390 }),
    });
    expect(() => ladderRows(readings)).toThrow(/denominator/);
  });

  it('refuses rungs read at different sample counts or example counts', () => {
    expect(() => ladderRows(ledger({
      llm: reading('llm', 0.5, { samples: 1 }),
      'llm-link': reading('llm-link', 0.6797),
    }))).toThrow(/samples/);
    expect(() => ladderRows(ledger({
      llm: reading('llm', 0.5, { shots: 0 }),
      'llm-link': reading('llm-link', 0.6797, { shots: 3 }),
    }))).toThrow(/shots/);
  });

  it('refuses rungs read on different models, because the model is the largest single term', () => {
    expect(() => ladderRows(ledger({
      llm: reading('llm', 0.5, { model: 'deepseek-reasoner' }),
      'llm-link': reading('llm-link', 0.6797),
    }))).toThrow(/model/);
  });

  it('reports a rung with no reading instead of skipping it', () => {
    // A ladder with a hole in the middle is the normal state of this file: two rungs have never been
    // read on the pool. Skipping them would silently price a two-switch step as one.
    const readings = ledger({
      'llm-link': reading('llm-link', 0.6797),
      'llm-link-exemplar-mask': reading('llm-link-exemplar-mask', 0.7726),
    });
    const rows = ladderRows(readings);
    expect(rows).toHaveLength(GRAPH_LADDER.length);
    expect(rows[0]!.reading).toBeUndefined();
    expect(rows[1]!.reading?.ex).toBeCloseTo(0.6797, 4);
    expect(rows[2]!.reading).toBeUndefined();
    // The delta of a rung whose predecessor was never read is against the last rung that was.
    const mask = rows.find((row) => row.rung.arm === 'llm-link-exemplar-mask');
    expect(mask?.against?.arm).toBe('llm-link');
    expect(mask?.delta?.points).toBeCloseTo(9.29, 2);
  });
});

describe('the step is stated in points and in noise', () => {
  it('puts the turn at 1.66pp, and says the unpaired column cannot settle it', () => {
    const readings = ledger({
      'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
      'pooled-retry': reading('llm-link-exemplar-mask-resolve-retry', 0.8088),
    });
    const retry = ladderRows(readings).find((row) => row.rung.arm === 'llm-link-exemplar-mask-resolve-retry');
    expect(retry?.delta?.points).toBeCloseTo(1.66, 2);
    // 1.42σ unpaired. The paired test is what resolved this step (60 won, 21 lost, p = 1.7e-05), and a
    // table that printed 1.42 without saying so would be disputing a promotion it cannot see.
    expect(retry?.delta?.sigma).toBeCloseTo(1.42, 2);
    expect(retry?.delta?.paired).toBeUndefined();
  });

  it('prints the paired p as the step it describes, and nowhere else', () => {
    const readings = ledger({
      'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
      'pooled-retry': reading('llm-link-exemplar-mask-resolve-retry', 0.8088, {
        paired: { against: 'pooled-resolve', won: 60, lost: 21 },
      }),
    });
    const rows = ladderRows(readings);
    const retry = rows.find((row) => row.rung.arm === 'llm-link-exemplar-mask-resolve-retry');
    expect(retry?.delta?.paired?.p).toBeCloseTo(1.69e-5, 7);
    expect(formatLadder(rows).join('\n')).toContain('60/21');
  });

  it('moves a count that is not the step above it out of the step column', () => {
    // A count names one comparison. When the entry it names is not the rung above, the count is not
    // this step's test — most often it is the same arm measured twice — so it is printed on its own
    // line instead of being either mistaken for the step or dropped.
    const readings = ledger({
      'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
      'pooled-retry': reading('llm-link-exemplar-mask-resolve-retry', 0.8088, {
        paired: { against: 'pooled-retry-329', won: 38, lost: 38 },
      }),
    });
    const rows = ladderRows(readings);
    const retry = rows.find((row) => row.rung.arm === 'llm-link-exemplar-mask-resolve-retry');
    expect(retry?.delta?.paired).toBeUndefined();
    const text = formatLadder(rows).join('\n');
    expect(text).toContain('re-read: pooled-retry against pooled-retry-329');
    expect(text).toContain('38 won, 38 lost');
  });

  it('marks a step the pool cannot resolve as not separated', () => {
    const readings = ledger({
      'llm-link-exemplar-mask': reading('llm-link-exemplar-mask', 0.7726),
      'llm-link-exemplar-mask-resolve': reading('llm-link-exemplar-mask-resolve', 0.7754),
    });
    const resolve = ladderRows(readings).find((row) => row.rung.arm === 'llm-link-exemplar-mask-resolve');
    expect(resolve?.delta?.sigma).toBeLessThan(0.5);
    // And the number that says so is the shared function, not a second implementation of it.
    expect(resolve?.delta?.sigma).toBeCloseTo(twoProportionSigma(0.7754, 0.7726, POOL), 6);
  });
});

describe('what each rung costs', () => {
  it('prices a rung per question and the step as the difference', () => {
    const readings = ledger({
      llm: reading('llm', 0.5, { spend: { promptTokens: 1, completionTokens: 1, yuan: 10 } }),
      'llm-link': reading('llm-link', 0.6797, { spend: { promptTokens: 1, completionTokens: 1, yuan: 17.5 } }),
    });
    const [floor, link] = ladderRows(readings);
    expect(floor?.yuanPerQuestion).toBeCloseTo(10 / POOL, 6);
    expect(link?.yuanPerQuestion).toBeCloseTo(17.5 / POOL, 6);
    expect(link?.delta?.yuan).toBeCloseTo(7.5, 6);
  });

  it('leaves the step unpriced when either side has no bill', () => {
    const readings = ledger({
      llm: reading('llm', 0.5, { spend: undefined }),
      'llm-link': reading('llm-link', 0.6797),
    });
    const link = ladderRows(readings)[1];
    // A price for the rung, and none for the step: the difference of a known and an unknown is not
    // zero, and a table that printed 0.0000 there would be pricing an unmeasured rung as free.
    expect(link?.yuanPerQuestion).toBeCloseTo(17.5 / POOL, 6);
    expect(link?.delta?.points).toBeCloseTo(17.97, 2);
    expect(link?.delta?.yuan).toBeUndefined();
  });

  it('says nothing rather than zero when a reading carries no bill', () => {
    const readings = ledger({ llm: reading('llm', 0.5, { spend: undefined }) });
    const [floor] = ladderRows(readings);
    expect(floor?.yuanPerQuestion).toBeUndefined();
    // A missing price must not read as a free rung in the table.
    expect(formatLadder(ladderRows(readings)).some((line) => line.includes('| llm |') && line.includes('—'))).toBe(true);
  });
});

describe('the printed table', () => {
  it('keeps both counts when one reading answers two questions', () => {
    // Round 330 is the case: the same entry prices the `emptyRetry` step (60/21 against the rung
    // below) and measures the quoting repair against the reading it replaced (38/38). One field, two
    // questions — and a schema that held one count would have had to drop whichever the author
    // judged less interesting, which is the choice this file exists to refuse.
    const readings = ledger(
      {
        'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
        'pooled-quoting': reading('llm-link-exemplar-mask-resolve-retry', 0.8088, {
          paired: [
            { against: 'pooled-resolve', won: 60, lost: 21 },
            { against: 'pooled-retry', won: 38, lost: 38 },
          ],
        }),
      },
      [{ key: 'pooled-retry', arm: 'llm-link-exemplar-mask-resolve-retry' }],
    );
    const retry = ladderRows(readings).find((row) => row.rung.arm === 'llm-link-exemplar-mask-resolve-retry');
    expect(retry?.delta?.paired).toMatchObject({ won: 60, lost: 21 });
    expect(retry?.comparisons).toEqual([
      expect.objectContaining({ against: 'pooled-retry', won: 38, lost: 38, sameArm: true }),
    ]);
    const text = formatLadder(ladderRows(readings)).join('\n');
    // The step keeps its own column; the other comparison is a line of its own, and the two numbers
    // must not appear in each other's place.
    expect(text).toMatch(/\| 60\/21, p = /);
    expect(text).toContain('re-read: pooled-quoting against pooled-retry — 38 won, 38 lost');
    expect(text).toContain('the same arm, so this is a re-reading rather than a step');
  });

  it('ignores a history that holds something other than a named entry', () => {
    // `superseded` is an array of readings, and a file is not a schema: a null or a stray name must
    // not stop the table from reading the entries that are well formed. The arm lookup is the only
    // consumer, so a bad item costs a name, not the ladder.
    const readings = ledger(
      {
        'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
        'pooled-quoting': reading('llm-link-exemplar-mask-resolve-retry', 0.8088, {
          paired: { against: 'pooled-retry', won: 38, lost: 38 },
        }),
      },
      [null, 'pooled-retry', { key: 'pooled-retry' }],
    );
    // The name is present but its arm is not, so the lookup misses and the count is not called a
    // re-read. What must hold is that the table still builds.
    expect(() => ladderRows(readings)).not.toThrow();
  });

  it('prints the switches the step carries, not the ones on the row above it', () => {
    // When the rung between two measured ones has no reading, the step spans both of its switch sets.
    // Diffing against the adjacent rung would print one switch over a two-switch step, which is the
    // misattribution this whole table is built to avoid.
    const readings = ledger({
      'pooled-link': reading('llm-link', 0.6797),
      'pooled-mask': reading('llm-link-exemplar-mask', 0.7726),
    });
    const mask = ladderRows(readings).find((row) => row.rung.arm === 'llm-link-exemplar-mask');
    expect(mask?.changes).toEqual(['maskedExamples', 'shots']);
  });

  it('prices the same step on the other two columns, because a gain on one can be a loss on another', () => {
    // The gate exists because "EX up, executable down" is the shape of a bad promotion. A table that
    // priced only EX would leave the reader to subtract two columns by hand — the arithmetic this
    // file exists to do.
    const readings = ledger({
      'pooled-link': reading('llm-link', 0.6797, {
        psjs: { rate: 0.8230, total: POOL },
        executable: { rate: 0.9932, total: POOL },
      }),
      'pooled-mask': reading('llm-link-exemplar-mask', 0.7726, {
        psjs: { rate: 0.8403, total: POOL },
        executable: { rate: 0.9928, total: POOL },
      }),
    });
    const text = formatLadder(ladderRows(readings)).join('\n');
    expect(text).toContain('steps by column');
    expect(text).toContain('+1.73pp (1.58σ)');
    expect(text).toContain('-0.04pp (0.16σ)');
    expect(text).toMatch(/\| maskedExamples, shots \| \+9\.29pp/);
  });

  it('writes a dash in the small table for a column one side of the step does not carry', () => {
    const readings = ledger({
      'pooled-link': reading('llm-link', 0.6797, { psjs: { rate: 0.8230, total: POOL }, executable: undefined }),
      'pooled-mask': reading('llm-link-exemplar-mask', 0.7726, { psjs: { rate: 0.8403, total: POOL }, executable: undefined }),
    });
    const text = formatLadder(ladderRows(readings)).join('\n');
    expect(text).toContain('steps by column');
    expect(text).toMatch(/\| maskedExamples, shots \| .* \| \+1\.73pp \(1\.58σ\) \| — \|/);
  });

  it('leaves a column out of the small table when the reading does not carry it', () => {
    const readings = ledger({
      'llm-link': reading('llm-link', 0.6797, { psjs: undefined, executable: undefined }),
      'llm-link-exemplar-mask': reading('llm-link-exemplar-mask', 0.7726, { psjs: undefined, executable: undefined }),
    });
    const text = formatLadder(ladderRows(readings)).join('\n');
    expect(text).not.toContain('steps by column');
  });

  it('says a count against an entry it cannot name is not the step, rather than calling it a re-read', () => {
    // The arm of the entry a count names is looked up, not inferred: a key that resolves to nothing
    // could be a different arm measured on another pool, and calling that a re-read would credit the
    // rung with a comparison nobody made.
    const readings = ledger({
      'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
      'pooled-quoting': reading('llm-link-exemplar-mask-resolve-retry', 0.8088, {
        paired: { against: 'pooled-somewhere-else', won: 4, lost: 9 },
      }),
    });
    const text = formatLadder(ladderRows(readings)).join('\n');
    expect(text).toContain('re-read: pooled-quoting against pooled-somewhere-else — 4 won, 9 lost');
    expect(text).toContain('not the rung above, so this is not the step');
  });

  const readings = ledger({
    'llm-link': reading('llm-link', 0.6797),
    'llm-link-exemplar-mask': reading('llm-link-exemplar-mask', 0.7726),
    'llm-link-exemplar-mask-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
    'llm-link-exemplar-mask-resolve-retry': reading('llm-link-exemplar-mask-resolve-retry', 0.8088),
  });

  it('keeps the ladder order, names the switches a step carries, and sums to the total gain', () => {
    const lines = formatLadder(ladderRows(readings));
    const text = lines.join('\n');
    expect(lines[0]).toContain('| rung |');
    expect(text.indexOf('| llm-link |')).toBeLessThan(text.indexOf('| llm-link-exemplar-mask |'));
    expect(text).toContain('repair, trimIdentifiers, linkValues');
    expect(text).toContain('shots');
    expect(text).toContain('+9.29pp');
  });

  it('prints a re-reading as a re-reading, not as a step', () => {
    // An arm that was measured twice is one rung with two readings. The second one's paired count is
    // against the first — the same arm — so it cannot be the step from the rung above, and a table
    // that dropped it would lose the only number that says the re-read changed nothing.
    const readings = ledger(
      {
        'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
        'pooled-quoting': reading('llm-link-exemplar-mask-resolve-retry', 0.8088, {
          psjs: { rate: 0.8816, total: POOL },
          executable: { rate: 0.994, total: POOL },
          commit: 'bbbb2222',
          paired: { against: 'pooled-retry', won: 38, lost: 38 },
        }),
      },
      // The entry the re-read names is the one it replaced, which is in `superseded` and not on the
      // ladder. Its arm is what makes "the same arm measured twice" sayable rather than guessed.
      [{ key: 'pooled-retry', arm: 'llm-link-exemplar-mask-resolve-retry' }],
    );
    const rows = ladderRows(readings);
    // Two readings of one arm at the widest denominator and they disagree on the columns: refused
    // rather than picked, which is the same rule that keeps a table from quoting a coin flip. Here
    // they agree on EX, so the later one is the arm's standing.
    const text = formatLadder(rows).join('\n');
    expect(text).toContain('38 won, 38 lost');
    expect(text).toContain('re-reading rather than a step');
  });

  it('prints the sum of the steps beside the endpoints, and the two agree', () => {
    const rows = ladderRows(readings);
    const lines = formatLadder(rows);
    const sum = lines.find((line) => line.includes('sum of steps'));
    expect(sum).toBeDefined();
    expect(sum).toContain('12.91');
  });

  it('prints a decline as a decline, with its sign', () => {
    // A ladder is a sequence of code states, not a ranking: a mechanism that cost accuracy stays
    // where it is and the table says so, because a table sorted by EX would hide the only row a
    // reader needs to argue about.
    const readings = ledger({
      'llm-link': reading('llm-link', 0.70),
      'llm-link-exemplar': reading('llm-link-exemplar', 0.68, { shots: 3 }),
    });
    const text = formatLadder(ladderRows(readings)).join('\n');
    expect(text).toContain('-2.00pp');
  });

  it('reads the artifact the repository holds when no path is given', async () => {
    const lines: string[] = [];
    expect(await main([], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('| rung |');
  });

  it('passes --strict on a complete ladder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ladder-full-'));
    const metrics = join(dir, 'real-metrics.json');
    const complete: Record<string, Reading> = {};
    for (const arm of ['llm', 'llm-link', 'llm-link-exemplar', 'llm-link-exemplar-mask',
      'llm-link-exemplar-mask-resolve', 'llm-link-exemplar-mask-resolve-retry',
      'llm-link-exemplar-mask-resolve-retry-arrow', 'llm-link-exemplar-mask-resolve-retry-arrow-clauses'] as GraphBenchArm[]) {
      complete[arm] = reading(arm, 0.6, { shots: arm === 'llm' || arm === 'llm-link' ? undefined : 3 });
    }
    writeFileSync(metrics, JSON.stringify(ledger(complete)));
    const lines: string[] = [];
    expect(await main(['--metrics', metrics, '--strict'], (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).not.toContain('no reading');
  });

  it('exits zero on a ladder with holes, and non-zero only when asked to be strict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ladder-'));
    const metrics = join(dir, 'real-metrics.json');
    writeFileSync(metrics, JSON.stringify(readings));
    const quiet: string[] = [];
    expect(await main(['--metrics', metrics], (line) => quiet.push(line))).toBe(0);
    expect(quiet.join('\n')).toContain('no reading');
    const strict: string[] = [];
    expect(await main(['--metrics', metrics, '--strict'], (line) => strict.push(line))).toBe(1);
  });

  it('tells a rung this corpus cannot read from one nobody has bought', async () => {
    // Round 330 measured the difference by dispatching it: `llm-link-exemplar` reads no question on
    // the released split, because the unmasked block retrieves from the question's own schema and the
    // train and test schemas are disjoint. `real.ts` refuses the arm before the first call, so the
    // rung is not a hole to be filled by a purchase — it is a rung that cannot be read here at all.
    const dir = mkdtempSync(join(tmpdir(), 'ladder-blocked-'));
    const metrics = join(dir, 'real-metrics.json');
    writeFileSync(metrics, JSON.stringify({
      ...ledger({
        'pooled-link': reading('llm-link', 0.6797),
        'pooled-mask': reading('llm-link-exemplar-mask', 0.7726),
        'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
        'pooled-retry': reading('llm-link-exemplar-mask-resolve-retry', 0.8088),
        'pooled-arrow': reading('llm-link-exemplar-mask-resolve-retry-arrow', 0.8424),
        'pooled-clauses': reading('llm-link-exemplar-mask-resolve-retry-arrow-clauses', 0.8590),
      }),
      blocked: [{
        arm: 'llm-link-exemplar',
        because: "the unmasked block needs the question's own schema, and this corpus shares none with the train split",
        run: 48714114402,
      }],
    }));
    const lines: string[] = [];
    expect(await main(['--metrics', metrics, '--strict'], (line) => lines.push(line))).toBe(1);
    const text = lines.join('\n');
    expect(text).toContain('blocked: llm-link-exemplar — the unmasked block needs');
    expect(text).toContain('(run 48714114402)');
    // It is not counted among the holes: a reader told "2 rungs have no reading" would go looking for
    // a price for one of them.
    expect(text).toContain('1 rung(s) no reading: llm');
  });

  it('ignores a block list that holds something other than a named refusal', () => {
    // `blocked` is hand-written data in a JSON file, and a file is not a schema. A null, a stray
    // string, an entry with no arm and one whose arm is not a string all cost a sentence, not the
    // table: the rung is still printed as a hole rather than the ladder refusing to build.
    const readings = ledger(
      { 'pooled-link': reading('llm-link', 0.6797) },
      [],
    );
    readings['blocked'] = [null, 'blocked', { because: 'no arm' }, { arm: 7, because: 'not a name' }, { arm: 'llm-link-exemplar' }];
    const rows = ladderRows(readings);
    expect(rows.find((row) => row.rung.arm === 'llm-link-exemplar')?.blocked).toBeUndefined();
    // And a list that is not a list at all is the same as no list.
    expect(() => ladderRows({ ...readings, blocked: 'none' })).not.toThrow();
  });

  it('prints a block without a run, because the reason can stand on its own', () => {
    const readings = ledger({ 'pooled-link': reading('llm-link', 0.6797) });
    readings['blocked'] = [{ arm: 'llm-link-exemplar', because: 'the corpus shares no schema with the train split' }];
    const row = ladderRows(readings).find((entry) => entry.rung.arm === 'llm-link-exemplar');
    expect(row?.blocked).toEqual({ because: 'the corpus shares no schema with the train split' });
    const text = formatLadder(ladderRows(readings)).join('\n');
    expect(text).toContain('blocked: llm-link-exemplar — the corpus shares no schema');
    expect(text).not.toContain('(run undefined)');
  });

  it('keeps --strict quiet when the only rung without a reading is one that cannot be read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ladder-blocked-only-'));
    const metrics = join(dir, 'real-metrics.json');
    writeFileSync(metrics, JSON.stringify({
      ...ledger({
        'pooled-llm': reading('llm', 0.5, { shots: undefined }),
        'pooled-link': reading('llm-link', 0.6797),
        'pooled-mask': reading('llm-link-exemplar-mask', 0.7726),
        'pooled-resolve': reading('llm-link-exemplar-mask-resolve', 0.7922),
        'pooled-retry': reading('llm-link-exemplar-mask-resolve-retry', 0.8088),
        'pooled-arrow': reading('llm-link-exemplar-mask-resolve-retry-arrow', 0.8424),
        'pooled-clauses': reading('llm-link-exemplar-mask-resolve-retry-arrow-clauses', 0.8590),
      }),
      blocked: [{ arm: 'llm-link-exemplar', because: 'the unmasked block needs the question\'s own schema' }],
    }));
    const lines: string[] = [];
    // Every other rung is read, and the one that is not has a measured refusal — so there is nothing
    // left to buy, which is exactly what --strict is asking.
    expect(await main(['--metrics', metrics, '--strict'], (line) => lines.push(line))).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('blocked: llm-link-exemplar');
    expect(text).not.toContain('rung(s) no reading');
  });

  it('writes to stdout when no logger is injected', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'ladder-log-'));
      const metrics = join(dir, 'real-metrics.json');
      writeFileSync(metrics, JSON.stringify(ledger({ pooled: reading('llm-link', 0.6797) })));
      expect(await main(['--metrics', metrics])).toBe(0);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses --metrics without a path', async () => {
    const lines: string[] = [];
    expect(await main(['--metrics'], (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('needs a path');
  });

  it('names the file it could not read rather than throwing a bare message', async () => {
    const lines: string[] = [];
    expect(await main(['--metrics', '/nonexistent/real-metrics.json'], (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('/nonexistent/real-metrics.json');
  });
});
