/**
 * The gate on the default arm.
 *
 * `DEFAULT_ARM` was a hand-written constant for three rounds. The readings that justified it lived
 * in an artifact and a table, and the constant lived in a source file, so "which arm does the
 * product run" was a fact two places could disagree about — and the arm that had earned the default
 * by measurement (`llm-list`, 71.42% against 67.97% on the same 2,348 questions) was not the arm
 * that ran. These tests are the agreement: the ledger and the artifact must say the same thing, and
 * no measured arm may deserve the default while the ledger names another.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEDGER_COMMENT,
  decidePromotion,
  main,
  parseLedger,
  pooledReadingOf,
  readingOf,
  recipeOf,
  refreshEvidence,
  standardErrorsApart,
  twoProportionSigma,
  withRecipe,
} from '../eval/graph/promote.js';
import { REAL_ARMS } from '../eval/graph/real.js';

const COMMIT = '1e47ab17c0ffee0000000000000000000000dead';

function pooled(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    graph: 'all',
    arm: 'llm-link',
    model: 'deepseek-chat',
    samples: 3,
    correct: 1596,
    total: 2348,
    ex: 0.6797,
    psjs: { rate: 0.823, total: 2348, census: { identical: 0, scored: 2325, exception: 19, absent: 4 } },
    executable: { rate: 0.9932, total: 2348, census: { ran: 2332, failed: 12, absent: 4 } },
    commit: COMMIT,
    run: 1,
    ...overrides,
  };
}

const flat = (): Record<string, unknown> => readingOf(pooledReadingOf(pooled(), 'x'), 'x') as unknown as Record<string, unknown>;

const here = new URL('..', import.meta.url).pathname;
const METRICS = join(here, 'eval/graph/real-metrics.json');
const LEDGER = join(here, 'eval/graph/default-arm.json');

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'promote-'));
}

/**
 * A metrics file, a ledger and a recipe that agree with each other, in a scratch directory.
 *
 * The recipe is a copy of the shipped file rather than a stub: `--adopt` rewrites its literal in
 * place, so a stub without one would make every adoption test fail on the writer rather than on the
 * decision each of them is about — and a real copy would be *the* file, which no test may write.
 */
const SHIPPED_RECIPE_SOURCE = readFileSync(new URL('../packages/ai/src/graph-recipe.ts', import.meta.url), 'utf8');

function fixture(readings: Record<string, unknown>, superseded?: readonly unknown[]): {
  readonly metrics: string;
  readonly ledger: string;
  readonly recipe: string;
} {
  const dir = scratch();
  const metrics = join(dir, 'metrics.json');
  const ledger = join(dir, 'ledger.json');
  const recipe = join(dir, 'graph-recipe.ts');
  writeFileSync(metrics, JSON.stringify({ readings, ...(superseded === undefined ? {} : { superseded }) }));
  writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: pooledReadingOf(pooled(), 'x') }));
  writeFileSync(recipe, SHIPPED_RECIPE_SOURCE);
  return { metrics, ledger, recipe };
}

describe('pooledReadingOf — a reading that cannot decide is not a reading', () => {
  it('reads the three columns and the denominator they share', () => {
    const reading = pooledReadingOf(pooled(), 'the pooled reading');
    expect(reading).toEqual({
      arm: 'llm-link',
      ex: 0.6797,
      psjs: 0.823,
      executable: 0.9932,
      commit: COMMIT,
      samples: 3,
      total: 2348,
    });
  });

  it('refuses a shard, which names one column', () => {
    const { psjs: _psjs, executable: _executable, ...shard } = pooled();
    expect(() => pooledReadingOf(shard, 'readings.nba')).toThrow(/readings\.nba .*PSJS/);
  });

  it('refuses three columns that do not share one denominator', () => {
    const reading = pooled({ executable: { rate: 0.99, total: 270 } });
    expect(() => pooledReadingOf(reading, 'readings.pooled')).toThrow(/denominator/);
  });

  it('refuses a commit it cannot find the reading at', () => {
    expect(() => pooledReadingOf(pooled({ commit: 'HEAD' }), 'readings.pooled')).toThrow(/commit/);
  });

  it('refuses a rate that is not a rate', () => {
    expect(() => pooledReadingOf(pooled({ ex: 67.97 }), 'readings.pooled')).toThrow(/ex/);
  });

  it('refuses an entry that is not an object', () => {
    expect(() => pooledReadingOf(42, 'readings.pooled')).toThrow(/object/);
  });
});

describe('readingOf — the flat shape the ledger writes', () => {
  it('refuses a required field that is not there', () => {
    const { samples: _samples, ...withoutSamples } = flat();
    expect(() => parseLedger({ arm: 'llm-link', evidence: withoutSamples })).toThrow(/names no samples/);
  });

  it('refuses an arm that is not a name', () => {
    expect(() => readingOf({ ...flat(), arm: 5 }, 'the ledger evidence')).toThrow(/arm must be a name/);
    expect(() => readingOf({ ...flat(), arm: '   ' }, 'the ledger evidence')).toThrow(/arm must be a name/);
  });

  it('refuses a reading that is not an object at all', () => {
    expect(() => readingOf(null, 'the ledger evidence')).toThrow(/must be an object/);
  });

  it('refuses a total that is not a positive whole number of questions', () => {
    for (const total of ['2348', 2348.5, 0]) {
      const reading = pooled({ total, psjs: { rate: 0.8, total }, executable: { rate: 0.9, total } });
      expect(() => pooledReadingOf(reading, 'readings.pooled')).toThrow(/total must be a positive whole number/);
    }
  });

  it('refuses a sample count that is not a positive whole number of passes', () => {
    for (const samples of ['3', 3.5, 0]) {
      expect(() => pooledReadingOf(pooled({ samples }), 'readings.pooled')).toThrow(/samples must be a positive whole number/);
    }
  });

  it('refuses a column that is not an object with a rate', () => {
    expect(() => pooledReadingOf(pooled({ psjs: 0.823 }), 'readings.pooled')).toThrow(/psjs must be an object/);
    expect(() => pooledReadingOf(pooled({ psjs: null }), 'readings.pooled')).toThrow(/psjs must be an object/);
  });

  it('carries how many examples the prompt showed, because k is part of the coordinate', () => {
    // The same arm at k = 1 and k = 3 are two readings, and the artifact already knows which one it
    // is: every exemplar shard records `exemplars.perQuestion`. A ledger that drops it is quoting a
    // rate without the prompt that produced it.
    const withExamples = pooled({
      arm: 'llm-link-exemplar-mask',
      exemplars: { questions: 401, withExamples: 396, perQuestion: 3, crossSchema: true },
    });
    expect(pooledReadingOf(withExamples, 'readings.pooled-mask').shots).toBe(3);
    // A reading that read no examples has no k, and inventing `0` would make it look like an arm
    // that was shown an empty example block.
    expect(readingOf(flat(), 'the ledger evidence').shots).toBeUndefined();
  });

  it('refuses an example count that is not a positive whole number', () => {
    for (const shots of ['3', 3.5, 0]) {
      expect(() => readingOf({ ...flat(), shots }, 'the ledger evidence')).toThrow(/shots must be a positive whole number/);
    }
  });

  it('reads a count the ledger states, and ignores an exemplars field it cannot read', () => {
    expect(pooledReadingOf(pooled({ shots: 3 }), 'readings.pooled')).toMatchObject({ shots: 3 });
    // The count the runner writes and the count a transcriber types are the same coordinate; a
    // field of some other shape is not a count, and reading it as one would be arithmetic on a
    // string.
    expect(pooledReadingOf(pooled({ exemplars: 'three' }), 'readings.pooled').shots).toBeUndefined();
  });
});

describe('decidePromotion — what earns the default', () => {
  const incumbent = pooledReadingOf(pooled(), 'incumbent');

  it('keeps the default when the candidate is the same arm measured again', () => {
    const decision = decidePromotion(incumbent, incumbent);
    expect(decision.adopt).toBe(false);
    expect(decision.because).toContain('same arm');
  });

  it('keeps the default for a gain under a full point', () => {
    const candidate = pooledReadingOf(pooled({ arm: 'llm-node', ex: 0.687 }), 'candidate');
    const decision = decidePromotion(candidate, incumbent);
    expect(decision.adopt).toBe(false);
    expect(decision.deltaEx).toBeCloseTo(0.0073, 4);
    expect(decision.because).toContain('short of');
  });

  it('adopts a candidate that reads a full point better on the same questions', () => {
    const candidate = pooledReadingOf(pooled({ arm: 'llm-list', ex: 0.7142 }), 'candidate');
    expect(decidePromotion(candidate, incumbent).adopt).toBe(true);
  });

  it('measures the boundary as inclusive', () => {
    const candidate = pooledReadingOf(pooled({ arm: 'llm-list', ex: 0.6897 }), 'candidate');
    expect(decidePromotion(candidate, incumbent).adopt).toBe(true);
  });

  it('refuses a gain bought by fetching the wrong subgraph', () => {
    const candidate = pooledReadingOf(pooled({ arm: 'llm-list', ex: 0.7142, psjs: { rate: 0.80, total: 2348 } }), 'candidate');
    const decision = decidePromotion(candidate, incumbent);
    expect(decision.adopt).toBe(false);
    expect(decision.because).toContain('PSJS');
  });

  it('refuses a gain bought by statements that do not run', () => {
    const candidate = pooledReadingOf(pooled({ arm: 'llm-list', ex: 0.7142, executable: { rate: 0.97, total: 2348 } }), 'candidate');
    const decision = decidePromotion(candidate, incumbent);
    expect(decision.adopt).toBe(false);
    expect(decision.because).toContain('executable');
  });

  it('refuses to compare two readings that do not share a denominator', () => {
    const candidate = { ...incumbent, arm: 'llm-list' as const, total: 270 };
    expect(() => decidePromotion(candidate, incumbent)).toThrow(/denominator/);
  });
});

/**
 * The two guards, stated at the resolution of the denominator they run on.
 *
 * A guard that refuses on a point comparison refuses noise. The reading that forced this: the arm
 * that is the shipped one plus the empty-result turn reads +1.66pp of EX and +1.65pp of PSJS, and
 * 0.30pp less executable — and the turn cannot touch the executable column at all, because that
 * column is measured on the *first* pass's statement, which both arms build from the same prompt.
 * The seven questions that moved are the model's own syntax on a first attempt; the gate was
 * comparing a quantity the treatment had no channel to change, and calling the difference a
 * regression. Every number below is the real one, so the rule is tested against the reading that
 * produced it rather than against a convenient one.
 */
describe('twoProportionSigma — one formula, two readings of it', () => {
  it('is zero for two rates that are the same rate', () => {
    expect(twoProportionSigma(0.8, 0.8, 2348)).toBe(0);
    expect(standardErrorsApart(0.8, 0.8, 2348)).toBe(0);
    expect(standardErrorsApart(0.81, 0.8, 2348)).toBe(0);
  });

  it('is symmetric, which the guard is not', () => {
    // The guard is a floor: a candidate above the incumbent needs no test, so it answers zero. The
    // ladder needs the distance, because "the mechanism gained a point" and "it lost one" are the
    // same size of evidence about whether it did anything.
    expect(standardErrorsApart(0.8088, 0.7922, 2348)).toBe(0);
    expect(twoProportionSigma(0.8088, 0.7922, 2348)).toBeCloseTo(twoProportionSigma(0.7922, 0.8088, 2348), 12);
    expect(twoProportionSigma(0.8088, 0.7922, 2348)).toBeCloseTo(1.42, 2);
  });

  it('answers rather than dividing by zero when handed a rate outside the interval', () => {
    // Not a rate the artifact can produce — but a table that printed `NaN` for one bad row would be
    // blamed on the reading rather than on the row, so the degenerate case gets a value.
    expect(twoProportionSigma(1.2, 1.4, 100)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('refreshEvidence — the same arm, re-read', () => {
  const at = (executable: number, psjs = 0.8807): ReturnType<typeof pooledReadingOf> => pooledReadingOf(
    pooled({
      arm: 'llm-link-exemplar-mask-resolve-retry',
      ex: 0.8088,
      psjs: { rate: psjs, total: 2348 },
      executable: { rate: executable, total: 2348 },
    }),
    'the re-reading',
  );

  it('refreshes the evidence when the columns did not fall', () => {
    // Round 330: a quoting repair moved executable from 99.15% to 99.40% and left EX at 80.88% —
    // no gain to require, and the ledger has to be able to say so or its evidence is stuck one
    // commit behind the code it describes.
    const decision = refreshEvidence(at(0.994, 0.8816), at(0.9915));
    expect(decision.adopt).toBe(true);
    expect(decision.deltaEx).toBeCloseTo(0, 10);
    expect(decision.because).toContain('the evidence is refreshed');
  });

  it('refuses a re-reading that loses two standard errors of a guard', () => {
    const decision = refreshEvidence(at(0.97), at(0.9945));
    expect(decision.adopt).toBe(false);
    expect(decision.because).toContain('executable');
    expect(decision.because).toContain('keeps the reading that earned the default');
  });

  it('does not require a gain, which is the whole difference from a promotion', () => {
    // A refresh that also gained is fine, but a refresh that did not gain is not a refusal: this is
    // one arm, and "the same arm measured twice" is a true statement about a promotion, not about a
    // second measurement of the arm that already shipped.
    expect(refreshEvidence(at(0.995, 0.89), at(0.9945)).adopt).toBe(true);
  });

  it('refuses two arms, and two denominators', () => {
    expect(() => refreshEvidence(pooledReadingOf(pooled({ arm: 'llm-list' }), 'other'), at(0.99)))
      .toThrow(/one arm re-read/);
    // The narrowed reading is built by spreading a valid one rather than by asking `pooledReadingOf`
    // for 270 questions: that constructor refuses a rate that is not its own count over its own
    // total, so the refusal being tested here would never be reached.
    expect(() => refreshEvidence({ ...at(0.99), total: 270 }, at(0.99))).toThrow(/denominator/);
  });
});

describe('decidePromotion — a guard answers at the resolution of its denominator', () => {
  const shipped = pooledReadingOf(
    pooled({
      arm: 'llm-link-exemplar-mask-resolve',
      ex: 0.7922,
      psjs: { rate: 0.8642, total: 2348 },
      executable: { rate: 0.9945, total: 2348 },
    }),
    'the shipped reading',
  );
  const turn = (overrides: Record<string, unknown> = {}): ReturnType<typeof pooledReadingOf> => pooledReadingOf(
    pooled({
      arm: 'llm-link-exemplar-mask-resolve-retry',
      ex: 0.8088,
      psjs: { rate: 0.8807, total: 2348 },
      executable: { rate: 0.9915, total: 2348 },
      ...overrides,
    }),
    'the turn reading',
  );

  it('adopts a +1.66pp gain whose only decline is inside the noise, and says how far inside', () => {
    const decision = decidePromotion(turn(), shipped);
    expect(decision.adopt).toBe(true);
    // The sentence a reader needs to re-derive the decision: the size of the decline in the unit
    // the test is stated in, not in points that look comparable and are not.
    expect(decision.because).toContain('standard errors');
    expect(decision.because).toContain('inside the noise');
  });

  it('refuses a decline the pool can resolve, at the same confidence a gain has to clear', () => {
    const decision = decidePromotion(turn({ executable: { rate: 0.985, total: 2348 } }), shipped);
    expect(decision.adopt).toBe(false);
    expect(decision.because).toContain('executable');
    expect(decision.because).toContain('standard errors');
  });

  it('holds the subgraph column to the same resolution', () => {
    // 0.42pp of PSJS over 2,348 questions is four tenths of a standard error: the same reading.
    const inside = decidePromotion(turn({ psjs: { rate: 0.8600, total: 2348 } }), shipped);
    expect(inside.adopt).toBe(true);
    const resolved = decidePromotion(turn({ psjs: { rate: 0.82, total: 2348 } }), shipped);
    expect(resolved.adopt).toBe(false);
    expect(resolved.because).toContain('PSJS');
  });

  it('resolves a one-question decline differently on 270 questions than on 2,348', () => {
    // The rule is stated in standard errors, so the same shape of decline is a different decision on
    // a shard: six questions of 270 is 2.4 standard errors, one question of 270 is 1.0 — and on the
    // pool a full 0.30pp is 1.2. Stating a guard in points would call all three the same size.
    const shard = (arm: string, executable: number): ReturnType<typeof pooledReadingOf> => pooledReadingOf(
      pooled({
        arm,
        ex: arm === 'llm-list' ? 0.72 : 0.68,
        total: 270,
        psjs: { rate: 0.96, total: 270 },
        executable: { rate: executable, total: 270 },
      }),
      'the shard',
    );
    const whole = shard('llm-link', 1);
    expect(decidePromotion(shard('llm-list', 264 / 270), whole).adopt).toBe(false);
    expect(decidePromotion(shard('llm-list', 269 / 270), whole).adopt).toBe(true);
  });

  it('states no decline at all when the candidate is at or above the incumbent', () => {
    const decision = decidePromotion(turn({ executable: { rate: 0.996, total: 2348 } }), shipped);
    expect(decision.adopt).toBe(true);
    expect(decision.because).not.toContain('standard errors');
  });
});

describe('a ledger whose evidence has been superseded', () => {
  // The arm was re-read and the newer reading replaced the one in the ledger. That is not a number no
  // file contains — it is a number the file has stopped standing behind — and the two need different
  // sentences, because only one of them can be fixed by re-adopting.
  const RETIRED = `${'bbbb2222'.repeat(5)}`;
  const CURRENT = `${'cccc3333'.repeat(5)}`;
  const retired = pooled({ arm: 'llm-link-exemplar-mask-resolve-retry', ex: 0.8088, commit: RETIRED });
  const current = pooled({
    arm: 'llm-link-exemplar-mask-resolve-retry',
    ex: 0.8088,
    commit: CURRENT,
    psjs: { rate: 0.8816, total: 2348 },
    executable: { rate: 0.994, total: 2348 },
  });

  it('says so, and names the reading that replaced it', async () => {
    const { metrics, ledger } = fixture(
      { 'pooled-quoting': current },
      [{ key: 'pooled-retry', ...retired, why: 're-read at the commit that carries the quoting repair' }],
    );
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link-exemplar-mask-resolve-retry', evidence: pooledReadingOf(retired, 'x') }));
    const lines: string[] = [];
    expect(await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line))).toBe(1);
    const said = lines.join('\n');
    expect(said).toContain('superseded reading');
    expect(said).toContain('pooled-retry');
    expect(said).toContain('cccc3333');
    expect(said).toContain('--adopt');
  });

  it('says the arm is missing when the artifact does not read it at all', async () => {
    // A superseded entry can outlive the arm it belongs to: the arm was renamed, or its last reading
    // was retired with the branch that carried it. The sentence still has to name what the artifact
    // holds — and "missing" is the honest answer, not a rate borrowed from another arm.
    const { metrics, ledger } = fixture(
      { 'pooled-link': pooled({ arm: 'llm-link', ex: 0.6797 }) },
      [{ key: 'pooled-retry', ...retired, why: 're-read at the commit that carries the quoting repair' }],
    );
    writeFileSync(
      ledger,
      JSON.stringify({ arm: 'llm-link-exemplar-mask-resolve-retry', evidence: pooledReadingOf(retired, 'x') }),
    );
    const lines: string[] = [];
    expect(await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('the artifact\'s current reading of that arm is missing');
  });

  it('lets --adopt move the evidence with the arm, which is the only way out of that state', async () => {
    const { metrics, ledger, recipe } = fixture(
      { 'pooled-quoting': current },
      [{ key: 'pooled-retry', ...retired, why: 're-read at the commit that carries the quoting repair' }],
    );
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link-exemplar-mask-resolve-retry', evidence: pooledReadingOf(retired, 'x') }));
    const lines: string[] = [];
    expect(await main(
      ['--adopt', 'llm-link-exemplar-mask-resolve-retry', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe],
      (line) => lines.push(line),
    )).toBe(0);
    const written = JSON.parse(readFileSync(ledger, 'utf8')) as { evidence: { commit: string } };
    expect(written.evidence.commit).toBe(CURRENT);
    expect(lines.join('\n')).toContain('the evidence is refreshed');
  });

  it('still refuses a number no file contains at all', async () => {
    const { metrics, ledger } = fixture({ 'pooled-quoting': current });
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link-exemplar-mask-resolve-retry', evidence: pooledReadingOf(retired, 'x') }));
    const lines: string[] = [];
    expect(await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('no file contains');
  });
});

describe('parseLedger — the default arm and the reading that justified it', () => {
  it('reads the committed ledger', () => {
    const ledger = parseLedger(JSON.parse(readFileSync(LEDGER, 'utf8')) as unknown);
    // The arm is asserted to be *a* real arm rather than a name: a test that spells the default
    // twice is the split this gate exists to close, and it goes red on the commit that promotes
    // something instead of on the commit that should have.
    expect(REAL_ARMS as readonly string[]).toContain(ledger.arm);
    expect(ledger.evidence.total).toBe(2348);
    expect(ledger.evidence.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('carries the terms it was written under, so the file and the gate agree about what it is for', () => {
    // The comment is a constant rather than a copy so that a hand edit and a written file cannot
    // disagree about what the ledger means. This is the test that makes the constant binding.
    const raw = JSON.parse(readFileSync(LEDGER, 'utf8')) as { $comment?: string };
    expect(raw.$comment).toBe(LEDGER_COMMENT);
  });

  it('refuses a ledger that quotes another arm reading', () => {
    expect(() => parseLedger({ arm: 'llm-list', evidence: readingOf(flat(), 'x') })).toThrow(/llm-list/);
  });

  it('refuses a ledger with no arm', () => {
    expect(() => parseLedger({ evidence: readingOf(flat(), 'x') })).toThrow(/arm/);
  });
});

describe('the gate — check and adopt', () => {
  it('passes on the repository as committed', async () => {
    const committed = parseLedger(JSON.parse(readFileSync(LEDGER, 'utf8')) as unknown);
    const lines: string[] = [];
    const code = await main(['--check'], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain(`default arm: ${committed.arm}`);
  });

  it('fails when a three-column reading has earned the default and the ledger has not', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const artifact = JSON.parse(readFileSync(METRICS, 'utf8')) as { readings: Record<string, unknown> };
    const committed = parseLedger(JSON.parse(readFileSync(LEDGER, 'utf8')) as unknown);
    // Two points ahead of whatever the default reads today, so the case survives a promotion rather
    // than having to be re-tuned by the commit that changes the default.
    artifact.readings['pooled-list'] = pooled({
      arm: 'llm-list',
      ex: committed.evidence.ex + 0.02,
      psjs: { rate: committed.evidence.psjs + 0.01, total: 2348 },
      executable: { rate: committed.evidence.executable, total: 2348 },
    });
    writeFileSync(metrics, JSON.stringify(artifact));
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('llm-list has earned the default');
  });

  it('fails when the ledger quotes a reading the artifact does not contain', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    writeFileSync(metrics, JSON.stringify({ readings: {} }));
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: pooledReadingOf(pooled(), 'x') }));
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('no reading of llm-link');
  });

  it('fails when the artifact has moved under a ledger that still quotes the old number', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    writeFileSync(metrics, JSON.stringify({ readings: { pooled: pooled({ ex: 0.7 }) } }));
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: pooledReadingOf(pooled(), 'x') }));
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('has moved');
  });

  it('reads the only entry at the ledger\'s commit when none of them is on its denominator', async () => {
    // A shard-only artifact is a legitimate state — a dispatch of one graph writes one — and the
    // gate's job is then to say the denominators differ, not to report that the arm has no reading
    // at all. The fallback exists so the message a reader gets is the true one.
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    writeFileSync(metrics, JSON.stringify({
      readings: { nba: pooled({ ex: 0.7444, total: 270, psjs: { rate: 0.93, total: 270 }, executable: { rate: 1, total: 270 } }) },
    }));
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: pooledReadingOf(pooled(), 'x') }));
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('has moved');
  });

  it('skips an entry that is not a reading, and reports the shards it could not use', async () => {
    const { metrics, ledger } = fixture({
      pooled: pooled(), 'pooled-list': { arm: 'llm-list', total: 2348, samples: 3, ex: 0.5 }, junk: null,
    });
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('readings that name one column: 1');
  });

  it('names a one-column reading that is ahead, and says what would decide it', async () => {
    const { metrics, ledger } = fixture({
      pooled: pooled(),
      'pooled-list': { arm: 'llm-list', graph: 'all', total: 2348, samples: 3, ex: 0.7142 },
    });
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(0);
    const said = lines.join('\n');
    expect(said).toContain('pooled-list reads 71.42% (+3.45pp)');
    expect(said).toContain('has to be re-measured before it can take the default');
  });

  it('does not pretend an entry with unreadable coordinates is a blocked reading', async () => {
    const { metrics, ledger } = fixture({
      pooled: pooled(),
      a: { arm: 5, ex: 0.7, total: 2348, samples: 3 },
      b: { arm: 'x', ex: '0.7', total: 2348, samples: 3 },
      c: { arm: 'x', ex: 0.7, total: '2348', samples: 3 },
      d: { arm: 'x', ex: 0.7, total: 2348, samples: '3' },
    });
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('readings that name one column: 0');
  });

  it('lets a three-column reading over another denominator stand aside instead of failing', async () => {
    const shard = pooled({
      arm: 'llm-list',
      ex: 0.8037,
      total: 270,
      psjs: { rate: 0.9, total: 270 },
      executable: { rate: 1, total: 270 },
    });
    const { metrics, ledger } = fixture({ pooled: pooled(), 'nba-list': shard });
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('cannot be compared with a pool of 2348');
  });

  it('adopts an arm that has earned it, and the check then agrees', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    const recipe = join(dir, 'graph-recipe.ts');
    writeFileSync(metrics, JSON.stringify({
      readings: {
        pooled: pooled({ arm: 'llm-link' }),
        'pooled-list': pooled({ arm: 'llm-list', ex: 0.7142 }),
      },
    }));
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: pooledReadingOf(pooled(), 'x') }));
    writeFileSync(recipe, SHIPPED_RECIPE_SOURCE);
    const lines: string[] = [];
    const adopted = await main(['--adopt', 'llm-list', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe], (line) => lines.push(line));
    expect(adopted).toBe(0);
    const written = JSON.parse(readFileSync(ledger, 'utf8')) as { arm: string; evidence: { ex: number } };
    expect(written.arm).toBe('llm-list');
    expect(written.evidence.ex).toBeCloseTo(0.7142, 4);
    const checked = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(checked).toBe(0);
  });

  it('moves the shipped recipe with the ledger, so a promotion is one edit and not two', async () => {
    // The gate decides which arm the benchmark runs; `graph-recipe.ts` decides what a caller runs.
    // A promotion that wrote only the ledger would leave the product on the library's defaults, which
    // are not the arm that was measured — the split `test/graph-recipe-parity.test.ts` refuses on
    // every push. This case pins the write, so that refusal is a mistake rather than a workflow.
    const { metrics, ledger, recipe } = fixture({
      pooled: pooled(),
      'pooled-mask': pooled({
        arm: 'llm-link-exemplar-mask',
        ex: 0.7704,
        psjs: { rate: 0.834, total: 2348 },
        executable: { rate: 0.994, total: 2348 },
        exemplars: { questions: 401, withExamples: 396, perQuestion: 3 },
      }),
    });
    const lines: string[] = [];
    expect(
      await main(['--adopt', 'llm-link-exemplar-mask', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe], (line) => lines.push(line)),
    ).toBe(0);
    const written = readFileSync(recipe, 'utf8');
    expect(written).toContain('"arm": "llm-link-exemplar-mask"');
    expect(written).toContain('"maskedExamples": true');
    expect(written).toContain('"shots": 3');
    // The switches come from the arm resolver, so the recipe a caller reads is the arm that ran.
    expect(written).toContain('"resolveValues": false');
    // And the comments above the literal survive: a writer that replaced the whole file would leave
    // the next reader with a table of numbers and no statement of what they are for.
    expect(written).toContain('What the recipe deliberately does not carry');
    expect(lines.join('\n')).toContain('the shipped recipe is now llm-link-exemplar-mask');
  });

  it('re-asserts a default that is already in place, so a re-run converges instead of failing', async () => {
    // `--adopt` is a writer, and a writer that failed on "already done" would make the ledger's
    // comment unforgeable: the comment is a constant, so the only way to move it is to run the
    // command — and the command would refuse to run on the arm it had just promoted.
    const { metrics, ledger, recipe } = fixture({
      pooled: pooled(),
      'pooled-mask': pooled({
        arm: 'llm-link-exemplar-mask',
        ex: 0.7704,
        psjs: { rate: 0.834, total: 2348 },
        executable: { rate: 0.994, total: 2348 },
      }),
    });
    const lines: string[] = [];
    const run = async (): Promise<number> => main(
      ['--adopt', 'llm-link-exemplar-mask', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe],
      (line) => lines.push(line),
    );
    expect(await run()).toBe(0);
    // A ledger whose comment drifted from the constant, on the arm the artifact promoted.
    const written = JSON.parse(readFileSync(ledger, 'utf8')) as Record<string, unknown>;
    writeFileSync(ledger, JSON.stringify({ ...written, $comment: 'a sentence nobody re-derived' }));
    expect(await run()).toBe(0);
    expect((JSON.parse(readFileSync(ledger, 'utf8')) as { $comment: string }).$comment).toBe(LEDGER_COMMENT);
    expect(lines.join('\n')).toContain('the evidence is refreshed');
  });

  it('refuses a recipe file it cannot find the literal in, rather than appending a second one', async () => {
    const { metrics, ledger } = fixture({
      pooled: pooled(),
      'pooled-mask': pooled({
        arm: 'llm-link-exemplar-mask',
        ex: 0.7704,
        psjs: { rate: 0.834, total: 2348 },
        executable: { rate: 0.994, total: 2348 },
      }),
    });
    const dir = scratch();
    const recipe = join(dir, 'graph-recipe.ts');
    writeFileSync(recipe, '// a file that no longer states its literal\n');
    await expect(
      main(['--adopt', 'llm-link-exemplar-mask', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe]),
    ).rejects.toThrow(/no longer states its literal/);
  });

  it('names the guard that refused a reading which did clear the EX bar', async () => {
    // The generic sentence ("no arm has earned the default") is true and useless when an arm gained
    // 1.66pp and lost a point and a half of executability: the reader has to reconstruct which guard
    // fired. The gate's own `because` already says it, so a passing check prints it — a refusal
    // recorded is a decision, a refusal swallowed looks like nobody tried.
    const { metrics, ledger } = fixture({
      pooled: pooled(),
      'pooled-retry': pooled({
        arm: 'llm-link-exemplar-mask-resolve-retry',
        ex: 0.8088,
        psjs: { rate: 0.8807, total: 2348 },
        executable: { rate: 0.985, total: 2348 },
      }),
    });
    const lines: string[] = [];
    expect(await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line))).toBe(0);
    const said = lines.join('\n');
    expect(said).toContain('llm-link-exemplar-mask-resolve-retry does not take the default');
    expect(said).toContain('does not run is not an improvement');
    // And the sentence about the pool is still there, because the two answer different questions:
    // "nothing was promoted" and "this was considered and refused".
    expect(said).toContain('no arm has earned the default');
  });

  it('prints the standard errors when a decline is inside the noise, so the adoption explains itself', async () => {
    const { metrics, ledger } = fixture({
      pooled: pooled(),
      'pooled-retry': pooled({
        arm: 'llm-link-exemplar-mask-resolve-retry',
        ex: 0.8088,
        psjs: { rate: 0.8807, total: 2348 },
        executable: { rate: 0.9915, total: 2348 },
      }),
    });
    const lines: string[] = [];
    // Exit 1 because an arm has now earned the default — the gate's job is to say which, and the
    // adoption is what the next command does.
    expect(await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line))).toBe(1);
    const said = lines.join('\n');
    expect(said).toContain('llm-link-exemplar-mask-resolve-retry has earned the default');
    expect(said).toContain('inside the noise');
    expect(said).toContain('--adopt llm-link-exemplar-mask-resolve-retry');
  });

  it('refuses to adopt an arm that has not earned it, and leaves the ledger alone', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    writeFileSync(metrics, JSON.stringify({
      readings: { pooled: pooled(), 'pooled-node': pooled({ arm: 'llm-node', ex: 0.687 }) },
    }));
    const before = JSON.stringify({ arm: 'llm-link', evidence: pooledReadingOf(pooled(), 'x') });
    writeFileSync(ledger, before);
    const lines: string[] = [];
    const code = await main(['--adopt', 'llm-node', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('short of');
    expect(readFileSync(ledger, 'utf8')).toBe(before);
  });

  it('refuses an arm the artifact has no three-column reading for', async () => {
    const { metrics, ledger, recipe } = fixture({ pooled: pooled(), 'pooled-list': { arm: 'llm-list', total: 2348, ex: 0.7142 } });
    const lines: string[] = [];
    const code = await main(['--adopt', 'llm-list', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('no three-column reading of llm-list');
  });

  it('refuses an artifact that names no readings at all', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    writeFileSync(metrics, JSON.stringify({}));
    const lines: string[] = [];
    await expect(main(['--check', '--metrics', metrics], (line) => lines.push(line))).rejects.toThrow(/must name its readings/);
  });

  it('writes to the console when no logger is given, because a gate that says nothing is a gate nobody runs', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(['--check'])).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a ledger that is not an object', () => {
    expect(() => parseLedger(null)).toThrow(/ledger must be an object/);
  });

  it('prefers the pool reading of an arm over its shard', async () => {
    const { metrics, ledger, recipe } = fixture({
      pooled: pooled(),
      'nba-mask': pooled({ arm: 'llm-link-exemplar-mask', ex: 0.9519, total: 270, psjs: { rate: 0.9668, total: 270 }, executable: { rate: 0.9963, total: 270 } }),
      'pooled-mask': pooled({ arm: 'llm-link-exemplar-mask', ex: 0.74 }),
    });
    const lines: string[] = [];
    const code = await main(['--adopt', 'llm-link-exemplar-mask', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe], (line) => lines.push(line));
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(ledger, 'utf8')) as { arm: string; evidence: { total: number; ex: number } };
    expect(written.evidence.total).toBe(2348);
    expect(written.evidence.ex).toBeCloseTo(0.74, 4);
  });

  it('falls back to the only reading an arm has, and lets the comparison refuse it', async () => {
    const { metrics, ledger, recipe } = fixture({
      pooled: pooled(),
      'nba-mask': pooled({ arm: 'llm-link-exemplar-mask', ex: 0.9519, total: 270, psjs: { rate: 0.9668, total: 270 }, executable: { rate: 0.9963, total: 270 } }),
    });
    await expect(main(['--adopt', 'llm-link-exemplar-mask', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe]))
      .rejects.toThrow(/cannot compare/);
  });

  it('checks a promoted arm against its pool, not against a shard of it at the same commit', async () => {
    // The shard that earned a promotion stays in the artifact beside the pool that justified it, and
    // the two share an arm name and a commit. Reading the first match makes `--check` call its own
    // ledger stale — a red build whose stated reason (the number moved) is not the reason.
    const { metrics, ledger, recipe } = fixture({
      pooled: pooled(),
      'nba-mask-fixed': pooled({ arm: 'llm-link-exemplar-mask', ex: 0.9519, total: 270, psjs: { rate: 0.9668, total: 270 }, executable: { rate: 0.9963, total: 270 } }),
      'pooled-mask': pooled({
        arm: 'llm-link-exemplar-mask',
        ex: 0.7704,
        psjs: { rate: 0.834, total: 2348 },
        executable: { rate: 0.994, total: 2348 },
      }),
    });
    expect(await main(['--adopt', 'llm-link-exemplar-mask', '--metrics', metrics, '--ledger', ledger, '--recipe', recipe], () => undefined)).toBe(0);
    const lines: string[] = [];
    expect(await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('3 samples over 2348 questions');
  });

  it('fails when the artifact read a different number of examples than the ledger quotes', async () => {
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    const examples = (perQuestion: number): Record<string, unknown> => ({ questions: 401, withExamples: 396, perQuestion });
    writeFileSync(metrics, JSON.stringify({
      readings: { pooled: pooled({ exemplars: examples(5) }) },
    }));
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: readingOf(flat(), 'x') }));
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('names 5 examples against none');
  });

  it('names the examples the artifact never recorded, against the count the ledger holds', async () => {
    // The other direction of the same comparison, and the more dangerous one: a reading that has
    // lost its count looks exactly like a reading of an arm that shows no examples.
    const dir = scratch();
    const metrics = join(dir, 'metrics.json');
    const ledger = join(dir, 'ledger.json');
    writeFileSync(metrics, JSON.stringify({ readings: { pooled: pooled() } }));
    writeFileSync(ledger, JSON.stringify({ arm: 'llm-link', evidence: readingOf({ ...flat(), shots: 3 }, 'x') }));
    const lines: string[] = [];
    const code = await main(['--check', '--metrics', metrics, '--ledger', ledger], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('names none examples against 3');
  });

  it('refuses a flag it does not know', async () => {
    await expect(main(['--check', '--wat'], () => undefined)).rejects.toThrow(/--wat/);
  });
});

describe('recipeOf — an arm as the switches a caller sets', () => {
  it('carries the answer the arm resolver gives, and no example count on an arm that shows none', () => {
    // The count is absent rather than zero: `llm-link` and `llm-link` at k = 0 are the same arm, so a
    // zero here would be a coordinate nobody measured. `maskedExamples` is false because the arm's
    // examples never cross a schema boundary.
    const recipe = recipeOf('llm-link', undefined);
    expect(recipe).toEqual({
      arm: 'llm-link',
      maskedExamples: false,
      relationshipDirection: 'unstated',
      projection: 'unstated',
      repair: 'arrows',
      trimIdentifiers: true,
      linkValues: true,
      groupByNode: false,
      listColumns: false,
      listTypes: false,
      emptyRetry: 'off',
      resolveValues: false,
      arrowProbe: false,
      pathBlock: false,
      clauseNormaliser: false,
    });
    expect('shots' in recipe).toBe(false);
  });

  it('marks both masked arms, because the mask is one policy under two names', () => {
    // The resolve arm is the mask arm plus the fit; if the mask were dropped from it, the examples
    // would come from another database under a name that says they were renamed.
    expect(recipeOf('llm-link-exemplar-mask', 3).maskedExamples).toBe(true);
    expect(recipeOf('llm-link-exemplar-mask-resolve', 3).maskedExamples).toBe(true);
    expect(recipeOf('llm-link-exemplar', 3).maskedExamples).toBe(false);
  });
});

describe('withRecipe — one statement rewritten, the comments kept', () => {
  it('refuses a literal it cannot find the end of', () => {
    // A truncated file is the shape a bad merge leaves behind. Appending to it would produce a
    // second `GRAPH_RECIPE`, which is a build error rather than a wrong default — but a build error
    // in the middle of a promotion is a promotion nobody finished, so the writer refuses first.
    expect(() => withRecipe('export const GRAPH_RECIPE: GraphRecipe = {\n  "arm": "x"\n', recipeOf('llm-link', undefined)))
      .toThrow(/cannot find the end/);
  });
});
