/**
 * The graph board's reading: what an interval is about, and what a census may not silently change.
 *
 * The numbers this tool prints decide whether "20/20" is a claim about twenty questions or about
 * sixty model calls, so the parts that decide it are tested here: the interval is computed over
 * *questions* rather than over samples, a category's denominator counts questions once however many
 * times they were read, and a second sample with a different case list is refused rather than
 * averaged — because averaging it would change the denominator under a number that still looks
 * comparable.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cli,
  formatArm,
  formatOutcomes,
  formatPair,
  messageOf,
  pairOf,
  toMetrics,
  main,
  parseBoardArgs,
  readArm,
  wilson,
} from '../eval/graph/board.js';

const ROOT = mkdtempSync(join(tmpdir(), 'graph-board-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** A case list: `pass` decides the outcome, and every case carries a category. */
function cases(spec: readonly (readonly [string, string, boolean])[]) {
  return spec.map(([id, category, pass]) => ({
    id,
    category,
    outcome: pass ? 'passed' : 'failed',
    ...(pass ? {} : { query: 'MATCH (n) RETURN n' }),
  }));
}

/** The multi-sample shape `graph-bench.yml` uploads. */
function multi(
  arm: string,
  samples: readonly (readonly (readonly [string, string, boolean])[])[],
  extra: Readonly<Record<string, unknown>> = {},
): unknown {
  return {
    arm,
    suite: 'cypher',
    model: 'deepseek-chat',
    readings: samples.map((spec) => ({
      arm,
      suite: 'cypher',
      model: 'deepseek-chat',
      cases: cases(spec),
      promptTokens: 1000,
      completionTokens: 100,
      yuan: 0.01,
    })),
    ...extra,
  };
}

const FOUR = [
  ['a', 'exact', true],
  ['b', 'exact', false],
  ['c', 'boolean', true],
  ['d', 'multi-hop', true],
] as const;

const dir = (): string => {
  const made = mkdtempSync(join(ROOT, 'art-'));
  return made;
};

function artifact(name: string, payload: unknown): string {
  const where = dir();
  const path = join(where, name);
  writeFileSync(path, JSON.stringify(payload));
  return path;
}

describe('an interval over questions, not over samples', () => {
  it('bounds a perfect board away from one, because twenty questions is twenty questions', () => {
    const [low, high] = wilson(20, 20);
    expect(low).toBeCloseTo(0.8389, 4);
    expect(high).toBe(1);
  });

  it('bounds a board that answered nothing away from zero', () => {
    const [low, high] = wilson(0, 20);
    expect(low).toBe(0);
    expect(high).toBeCloseTo(0.1611, 4);
  });

  it('never leaves the range a rate can occupy, even by a floating-point epsilon', () => {
    // The unclamped bound for `0 of 20` is −1e-17 and prints as "−0.0%": an interval that reads as
    // a number outside its own definition, on the line a report quotes.
    for (const [passed, of] of [[0, 20], [20, 20], [0, 5], [3, 4]] as const) {
      const [low, high] = wilson(passed, of);
      expect(low).toBeGreaterThanOrEqual(0);
      expect(high).toBeLessThanOrEqual(1);
    }
    expect(formatArm(readArm(artifact('floor.json', multi('llm', [FOUR.map(([id, category]) => [id, category, false] as const)])))))
      .toContain('95% CI 0.0%');
  });

  it('says nothing about a board with no denominator', () => {
    expect(wilson(0, 0)).toEqual([0, 1]);
  });

  it('narrows as the same rate is measured on more questions', () => {
    const small = wilson(17, 20);
    const large = wilson(170, 200);
    expect(large[0] - small[0]).toBeGreaterThan(0.05);
    expect(large[1]).toBeLessThan(small[1]);
  });
});

describe('reading an artifact', () => {
  it('reads the multi-sample shape and keeps every sample', () => {
    const path = artifact('multi.json', multi('llm', [FOUR, FOUR, FOUR]));
    const board = readArm(path);
    expect(board.arm).toBe('llm');
    expect(board.samples).toBe(3);
    expect(board.questions).toBe(4);
    expect(board.passes).toEqual([3, 3, 3]);
    expect(board.mean).toBe(3);
  });

  it('reads the single-sample shape the older runs wrote', () => {
    const path = artifact('single.json', {
      arm: 'llm',
      suite: 'sparql',
      model: 'deepseek-chat',
      cases: cases(FOUR),
      passed: 3,
      total: 4,
    });
    const board = readArm(path);
    expect(board.samples).toBe(1);
    expect(board.questions).toBe(4);
    expect(board.passes).toEqual([3]);
    expect(board.suite).toBe('sparql');
  });

  it('computes the interval on the mean as if it were one reading of the questions', () => {
    // 3 of 4 in every sample. Three samples do not make the interval narrower than the questions
    // it is about: a repeat of the same corpus narrows nothing, it only shows the arm is stable.
    const path = artifact('stable.json', multi('llm', [FOUR, FOUR, FOUR]));
    const board = readArm(path);
    expect(board.interval).toEqual(wilson(3, 4));
  });

  it('counts a category once per sample, not once per call', () => {
    const path = artifact('cat.json', multi('llm', [FOUR, FOUR]));
    const board = readArm(path);
    // `exact` is two questions; it passed once in each of two samples, so its mean is a half.
    expect(board.byCategory.exact).toEqual({ mean: 0.5, total: 2 });
    expect(board.byCategory.boolean).toEqual({ mean: 1, total: 1 });
  });

  it('sums tokens across samples and prices each one from its own reading', () => {
    const path = artifact('cost.json', multi('llm', [FOUR, FOUR]));
    const board = readArm(path);
    expect(board.promptTokens).toBe(2000);
    expect(board.completionTokens).toBe(200);
    expect(board.cost?.total).toBeCloseTo(0.02, 6);
    // Two samples of four questions: ¥0.02 buys eight answers, and one answer is what a reader
    // compares across systems.
    expect(board.cost?.perQuestion).toBeCloseTo(0.0025, 6);
  });

  it('prices from the price list when an artifact carries tokens but no bill', () => {
    const payload = {
      arm: 'llm',
      suite: 'cypher',
      model: 'deepseek-chat',
      cases: cases(FOUR),
      passed: 3,
      total: 4,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    };
    const board = readArm(artifact('tokens.json', payload));
    // One million of each, at the table's deepseek-chat row rather than a number typed here.
    expect(board.cost?.total).toBeGreaterThan(1);
    expect(board.cost?.total).toBeLessThan(100);
  });

  it('leaves a model with no price on file unpriced rather than free', () => {
    const payload = {
      arm: 'llm',
      suite: 'cypher',
      model: 'a-model-nobody-priced',
      cases: cases(FOUR),
      passed: 3,
      total: 4,
      promptTokens: 10,
      completionTokens: 10,
    };
    const board = readArm(artifact('unpriced.json', payload));
    expect(board.cost).toBeUndefined();
    expect(formatArm(board)).toContain('unpriced');
  });

  it('refuses a sample whose case list is not the first one', () => {
    const first = four(FOUR);
    const second = four(FOUR.filter((row) => row[0] !== 'd'));
    const path = artifact(
      'drift.json',
      multi('llm', [FOUR, FOUR.filter((row) => row[0] !== 'd')]),
    );
    expect(() => readArm(path)).toThrow(/sample 1 .*4 question/);
    expect(first).toHaveLength(4);
    expect(second).toHaveLength(3);
  });

  it('refuses a reading that carries no case list', () => {
    const path = artifact('nulls.json', { arm: 'llm', suite: 'cypher', readings: [null] });
    expect(() => readArm(path)).toThrow(/no cases/);
  });

  it('refuses a document with no suite, because a rate belongs to one language', () => {
    const path = artifact('nosuite.json', { arm: 'llm', cases: cases(FOUR) });
    expect(() => readArm(path)).toThrow(/no suite/);
  });

  it('refuses a document that is neither shape', () => {
    expect(() => readArm(artifact('empty.json', { arm: 'llm', suite: 'cypher' }))).toThrow(/no readings/);
    expect(() => readArm(artifact('noarm.json', { suite: 'cypher', cases: [] }))).toThrow(/no arm/);
  });
});

describe('a census and a bill that are not whole numbers', () => {
  it('keeps a mean over samples readable instead of rounding it to look whole', () => {
    // One sample answered `b`, the other did not: the mean is 2.5 of 4, and printing "3" would be
    // the report inventing half a question.
    const second = [
      ['a', 'exact', true],
      ['b', 'exact', false],
      ['c', 'boolean', true],
      ['d', 'multi-hop', false],
    ] as const;
    const board = readArm(artifact('fraction.json', multi('llm', [FOUR, second])));
    expect(board.mean).toBe(2.5);
    expect(formatArm(board)).toContain('2.5/4');
  });

  it('falls back to the price list when only some samples carry a bill', () => {
    const payload = {
      arm: 'llm',
      suite: 'cypher',
      model: 'deepseek-chat',
      readings: [
        { cases: cases(FOUR), promptTokens: 1_000_000, completionTokens: 0, yuan: 0.01 },
        { cases: cases(FOUR), promptTokens: 1_000_000, completionTokens: 0 },
      ],
    };
    const board = readArm(artifact('mixed.json', payload));
    // Two million prompt tokens at the table's row, not the one bill the artifact happened to carry.
    expect(board.cost?.total).toBeGreaterThan(0.01);
  });
});

describe('what a line says', () => {
  it('carries the percent, the interval, the categories and the price of one question', () => {
    const board = readArm(artifact('line.json', multi('llm', [FOUR, FOUR, FOUR])));
    const line = formatArm(board);
    expect(line).toContain('llm');
    expect(line).toContain('3 samples');
    expect(line).toContain('3/4 (75.0%)');
    expect(line).toContain('[95% CI');
    expect(line).toContain('exact 1/2');
    expect(line).toContain('/sample');
    expect(line).toContain('/question');
  });

  it('prints a single sample without claiming a spread', () => {
    const board = readArm(
      artifact('one.json', { arm: 'rules', suite: 'cypher', cases: cases(FOUR), passed: 1, total: 4 }),
    );
    const line = formatArm(board);
    expect(line).toContain('1 sample ');
    expect(line).toContain('unpriced');
  });
});

describe('the misses a reader has to separate', () => {
  it('splits the ones every sample missed from the ones only some did', () => {
    const second = [
      ['a', 'exact', true],
      ['b', 'exact', false],
      ['c', 'boolean', true],
      ['d', 'multi-hop', false],
    ] as const;
    const lines = formatOutcomes(readArm(artifact('misses.json', multi('llm', [FOUR, second]))));
    // `b` was missed in both samples and `d` in one: the first is a defect in a rule, the second is
    // an endpoint's coin flip, and a report that pools them is quoting a rate it cannot act on.
    expect(lines.some((line) => line.endsWith('every sample missed b'))).toBe(true);
    expect(lines.some((line) => line.includes('d (1/2)'))).toBe(true);
  });

  it('separates a miss that is only sometimes from one that is never not', () => {
    const second = [
      ['a', 'exact', false],
      ['b', 'exact', false],
      ['c', 'boolean', true],
      ['d', 'multi-hop', true],
    ] as const;
    // `a` is missed once and `b` twice: the first line has to say "nothing" was missed every time,
    // which is the sentence a report needs before it calls either of them a defect.
    const lines = formatOutcomes(readArm(artifact('mixed-misses.json', multi('llm', [FOUR, second]))));
    expect(lines[0]).toContain('every sample missed b');
    expect(lines[1]).toContain('a (1/2)');
  });

  it('says nothing was missed every time when every miss is a coin flip', () => {
    const other = [
      ['a', 'exact', false],
      ['b', 'exact', true],
      ['c', 'boolean', true],
      ['d', 'multi-hop', true],
    ] as const;
    // The first sample misses `b` and the second misses `a`: neither is missed twice, so the line
    // has to say "nothing" rather than name one of them as the every-time error.
    const lines = formatOutcomes(readArm(artifact('coins.json', multi('llm', [FOUR, other]))));
    expect(lines[0]).toContain('every sample missed nothing');
    // The order is the order the cases were first missed in, which is the corpus's own order.
    expect(lines[1]).toContain('b (1/2), a (1/2)');
  });

  it('counts a category nobody answered without dividing by zero or by a guess', () => {
    const none = [
      ['a', 'exact', false],
      ['b', 'exact', false],
      ['c', 'boolean', true],
      ['d', 'multi-hop', true],
    ] as const;
    const board = readArm(artifact('none.json', multi('llm', [none, none])));
    expect(board.byCategory.exact).toEqual({ mean: 0, total: 2 });
    expect(formatArm(board)).toContain('exact 0/2');
  });

  it('prints one line when every miss is a consistent one', () => {
    const missed = [
      ['a', 'exact', true],
      ['b', 'exact', false],
      ['c', 'boolean', true],
      ['d', 'multi-hop', true],
    ] as const;
    const lines = formatOutcomes(readArm(artifact('always.json', multi('llm', [missed, missed]))));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('every sample missed b');
  });

  it('says so when there is nothing to split', () => {
    const clean = FOUR.map(([id, category]) => [id, category, true] as const);
    const lines = formatOutcomes(readArm(artifact('clean.json', multi('llm', [clean]))));
    expect(lines).toEqual(['  llm: no misses in any sample']);
  });
});

describe('two arms on the same questions', () => {
  const trim = [
    ['a', 'exact', true],
    ['b', 'exact', true],
    ['c', 'boolean', true],
    ['d', 'multi-hop', true],
  ] as const;

  it('pairs question by question, so a wide marginal interval does not decide it', () => {
    const left = readArm(artifact('p-llm.json', multi('llm', [FOUR, FOUR])));
    const right = readArm(artifact('p-trim.json', multi('llm-trim', [trim, trim])));
    const reading = pairOf(left, right);
    // `b` is the only question that moved, in both samples: the marginal intervals on four questions
    // overlap completely, and the paired count is what says the rewrite fixed it.
    expect(reading.perSample.map((one) => [one.onlySecond, one.onlyFirst])).toEqual([[1, 0], [1, 0]]);
    expect(reading.onlySecond).toBe(2);
    // Two discordant pairs, both one way: the exact test needs five before it clears 0.05.
    expect(reading.pooledP).toBe(0.5);
    expect(formatPair(reading)).toContain('+1/−0');
    expect(formatPair(reading)).toContain('correlated');
  });

  it('writes a p below a thousandth in exponential form, because 0.001 would be a lie', () => {
    const wide = Array.from({ length: 11 }, (_, index) => [`c${String(index)}`, 'exact', true] as const);
    const none = wide.map(([id]) => [id, 'exact', false] as const);
    const left = readArm(artifact('e-a.json', multi('llm', [none])));
    const right = readArm(artifact('e-b.json', multi('llm-trim', [wide])));
    expect(formatPair(pairOf(left, right))).toContain('9.77e-4');
  });

  it('refuses a pair whose corpora or read counts differ', () => {
    const left = readArm(artifact('q-llm.json', multi('llm', [FOUR])));
    const shorter = readArm(artifact('q-short.json', multi('llm', [FOUR.slice(0, 3)])));
    expect(() => pairOf(left, shorter)).toThrow(/paired comparison needs the same corpus/);
    const twice = readArm(artifact('q-twice.json', multi('llm', [FOUR, FOUR])));
    expect(() => pairOf(twice, left)).toThrow(/pair them sample by sample or not at all/);
    const sparql = readArm(artifact('q-sparql.json', { ...(multi('llm', [FOUR]) as Record<string, unknown>), suite: 'sparql' }));
    expect(() => pairOf(left, sparql)).toThrow(/is cypher and llm is sparql/);
  });

  it('records the pair in the metrics file, because a claim needs its test beside it', () => {
    const left = readArm(artifact('m-llm.json', multi('llm', [FOUR])));
    const right = readArm(artifact('m-trim.json', multi('llm-trim', [trim])));
    const written = toMetrics([left, right], [], [pairOf(left, right)]) as {
      pairs: { first: string; second: string; pooled: { onlySecond: number } }[];
    };
    expect(written.pairs[0]?.first).toBe('llm');
    expect(written.pairs[0]?.second).toBe('llm-trim');
    expect(written.pairs[0]?.pooled.onlySecond).toBe(1);
  });
});

describe('two rows that came from different code', () => {
  // A pair is a claim that two arms differ by exactly one thing. Two *commits* differ by everything
  // in between, and the registry held one pair made of a pre-fix row and a post-fix row for two
  // rounds: it read +7/−0 on the second graph and was explained as the trim transferring, when half
  // of it was a prompt that had been repaired in between. The artifact had no commit, so no tool
  // could have said so. Now it does, and the pairing refuses.

  it('records the commit an artifact names', () => {
    const board = readArm(artifact('tagged.json', multi('llm', [FOUR], { commit: 'abc123' })));
    expect(board.provenance.commit).toBe('abc123');
  });

  it('records no commit for an artifact that never said', () => {
    const board = readArm(artifact('untagged.json', multi('llm', [FOUR])));
    expect(board.provenance).not.toHaveProperty('commit');
  });

  it('refuses a pair whose two rows name different commits', () => {
    const left = readArm(artifact('p-old.json', multi('llm', [FOUR], { commit: 'aaa111' })));
    const right = readArm(artifact('p-new.json', multi('llm-trim', [FOUR], { commit: 'bbb222' })));
    // The message names both commits: a reader who has to re-dispatch needs to know which two.
    expect(() => pairOf(left, right)).toThrow(/read at aaa111 and llm-trim at bbb222/);
  });

  it('pairs two rows from one commit, and two rows that did not say', () => {
    const one = readArm(artifact('same-a.json', multi('llm', [FOUR], { commit: 'aaa111' })));
    const two = readArm(artifact('same-b.json', multi('llm-trim', [FOUR], { commit: 'aaa111' })));
    expect(pairOf(one, two).onlySecond + pairOf(one, two).onlyFirst).toBeGreaterThanOrEqual(0);
    // An artifact from before the field existed is not a contradiction: refusing it would throw away
    // every reading the registry already holds, and the honest statement about such a pair is that
    // its code identity is asserted rather than proven.
    const silent = readArm(artifact('silent.json', multi('llm-trim', [FOUR])));
    expect(() => pairOf(one, silent)).not.toThrow();
  });
});

describe('the dispatch an arm came from', () => {
  // A registry row whose provenance is `graph-cinema-llm-retry.json` names a file that thirty
  // dispatches uploaded under the same name. The file-level `runs` list says which dispatches the
  // *document* was built from and cannot say which one bought this row, which is exactly the question
  // a reader asks when a number moves: was it the corpus, the code, or a second reading of the same
  // thing. Spelling the run beside the artifact is the cheapest way to make the row answer it.

  it('reads the run an artifact is spelled with', () => {
    expect(parseBoardArgs(['--artifact', 'a.json@48038118437']).artifacts).toEqual([
      { path: 'a.json', run: '48038118437' },
    ]);
  });

  it('leaves the run off a row whose artifact was not spelled with one', () => {
    // Every registry written before this flag exists reads back the same, and a row that cannot name
    // its dispatch says so by saying nothing rather than by carrying a guess.
    expect(parseBoardArgs(['--artifact', 'a.json']).artifacts).toEqual([{ path: 'a.json' }]);
  });

  it('refuses an `@` with no id behind it, because half a provenance is not one', () => {
    expect(() => parseBoardArgs(['--artifact', 'a.json@'])).toThrow(/run id/);
  });

  it('writes the run into the arm row, so the number can be traced to what bought it', async () => {
    const path = artifact('traced.json', multi('llm', [FOUR]));
    const out = join(dir(), 'traced-metrics.json');
    const code = await main(['--artifact', `${path}@48038118437`, '--write', out], () => {});
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      boards: { arms: { name: string; provenance: { artifact: string; run?: string } }[] }[];
    };
    const row = written.boards[0]?.arms[0];
    expect(row?.provenance.run).toBe('48038118437');
    // The artifact's own name stays what the workflow uploaded, not the path on this machine: a
    // reader has to be able to find the file in the run, and a temp directory cannot be found.
    expect(row?.provenance.artifact).toBe('traced.json');
  });

  it('writes no run into a row that was given none', async () => {
    const path = artifact('untraced.json', multi('llm', [FOUR]));
    const out = join(dir(), 'untraced-metrics.json');
    expect(await main(['--artifact', path, '--write', out], () => {})).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      boards: { arms: { provenance: Record<string, string> }[] }[];
    };
    expect(written.boards[0]?.arms[0]?.provenance).not.toHaveProperty('run');
  });
});

describe('the command line', () => {
  it('reads every flag it documents and refuses one it does not', () => {
    const parsed = parseBoardArgs(['--artifact', 'a.json', '--artifact', 'b.json', '--run', '42', '--write', 'out.json', '--cases']);
    expect(parsed.artifacts).toEqual([{ path: 'a.json' }, { path: 'b.json' }]);
    expect(parsed.runs).toEqual(['42']);
    expect(parsed.write).toBe('out.json');
    expect(parsed.cases).toBe(true);
    expect(parseBoardArgs(['--pair', 'llm,llm-trim']).pairs).toEqual([['llm', 'llm-trim']]);
    expect(() => parseBoardArgs(['--pair'])).toThrow(/two arm names/);
    expect(() => parseBoardArgs(['--pair', 'llm'])).toThrow(/two arm names/);
    expect(() => parseBoardArgs(['--pair', 'llm,'])).toThrow(/two arm names/);
    expect(() => parseBoardArgs(['--nope'])).toThrow(/--nope/);
    expect(() => parseBoardArgs(['--artifact'])).toThrow(/--artifact takes a path/);
    expect(() => parseBoardArgs(['--run'])).toThrow(/--run takes an id/);
    expect(() => parseBoardArgs(['--write'])).toThrow(/--write takes a path/);
  });

  it('writes a metrics file a registry row can read', async () => {
    const first = artifact('a.json', multi('llm', [FOUR, FOUR]));
    const second = artifact('b.json', {
      arm: 'rules',
      suite: 'cypher',
      cases: cases(FOUR),
      passed: 3,
      total: 4,
    });
    const out = join(dir(), 'metrics.json');
    const lines: string[] = [];
    const code = await main(['--artifact', first, '--artifact', second, '--run', '9', '--write', out], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines).toHaveLength(2);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      runs?: string[];
      boards: { name: string; questions: number; arms: { name: string; pass: { mean: number; percent: number } }[] }[];
    };
    expect(written.runs).toEqual(['9']);
    expect(written.boards).toHaveLength(1);
    expect(written.boards[0]?.questions).toBe(4);
    expect(written.boards[0]?.arms.map((arm) => arm.name)).toEqual(['llm', 'rules']);
    expect(written.boards[0]?.arms[0]?.pass.mean).toBe(3);
    expect(written.boards[0]?.arms[0]?.pass.percent).toBe(75);
    // The rules arm carries no bill and no model: a metrics file that priced it at zero would be
    // claiming a free run rather than recording that the artifact never said.
    const rules = (written.boards[0]?.arms[1] ?? {}) as { yuan?: unknown };
    expect(rules.yuan).toBeUndefined();
  });

  it('keeps the two languages apart, because a Cypher rate is not a SPARQL one', async () => {
    const cypher = artifact('c.json', multi('llm', [FOUR]));
    const sparql = artifact('s.json', { ...(multi('llm', [FOUR]) as Record<string, unknown>), suite: 'sparql' });
    const out = join(dir(), 'grouped.json');
    await main(['--artifact', cypher, '--artifact', sparql, '--write', out], () => {});
    const written = JSON.parse(readFileSync(out, 'utf8')) as { boards: { name: string; arms: unknown[] }[] };
    expect(written.boards.map((board) => board.name)).toEqual(['cypher', 'sparql']);
    expect(written.boards[0]?.arms).toHaveLength(1);
  });

  it('prints the misses when asked, and stays quiet about them when not', async () => {
    const path = artifact('cases.json', multi('llm', [FOUR]));
    const withCases: string[] = [];
    await main(['--artifact', path, '--cases'], (line) => withCases.push(line));
    expect(withCases).toHaveLength(2);
    expect(withCases[1]).toContain('b');
    const without: string[] = [];
    await main(['--artifact', path], (line) => without.push(line));
    expect(without).toHaveLength(1);
  });

  it('prints the pair it was asked for, and refuses an arm no artifact carries', async () => {
    const first = artifact('c-llm.json', multi('llm', [FOUR]));
    const second = artifact('c-trim.json', multi('llm-trim', [FOUR.map(([id, category]) => [id, category, true] as const)]));
    const lines: string[] = [];
    expect(await main(['--artifact', first, '--artifact', second, '--pair', 'llm,llm-trim'], (line) => lines.push(line))).toBe(0);
    expect(lines.at(-1)).toContain('pair cypher:llm → llm-trim');
    const refused: string[] = [];
    expect(await main(['--artifact', first, '--pair', 'llm,nope'], (line) => refused.push(line))).toBe(1);
    expect(refused.at(-1)).toContain('no artifact in this run carries');
  });

  it('refuses a bare arm name that two suites share, because the first match is a guess', async () => {
    const cypher = artifact('x-c.json', multi('llm', [FOUR]));
    const sparql = artifact('x-s.json', { ...(multi('llm', [FOUR]) as Record<string, unknown>), suite: 'sparql' });
    const lines: string[] = [];
    expect(await main(['--artifact', cypher, '--artifact', sparql, '--pair', 'llm,llm'], (line) => lines.push(line))).toBe(1);
    expect(lines.at(-1)).toContain('is ambiguous');
    expect(lines.at(-1)).toContain('cypher:llm or sparql:llm');
  });

  it('reads suite:arm when the name is shared, and pairs the two languages apart', async () => {
    const cypher = artifact('y-c.json', multi('llm', [FOUR]));
    const sparql = artifact('y-s.json', {
      ...(multi('llm-trim', [FOUR.map(([id, category]) => [id, category, true] as const)]) as Record<string, unknown>),
      suite: 'sparql',
    });
    const lines: string[] = [];
    expect(await main(['--artifact', cypher, '--artifact', sparql, '--pair', 'cypher:llm,sparql:llm-trim'], (line) => lines.push(line))).toBe(1);
    expect(lines.at(-1)).toContain('is cypher and');
  });

  it('reports a pair it cannot make rather than printing half of one', async () => {
    const first = artifact('u-llm.json', multi('llm', [FOUR]));
    const second = artifact('u-short.json', multi('llm-trim', [FOUR.slice(0, 3)]));
    const lines: string[] = [];
    expect(await main(['--artifact', first, '--artifact', second, '--pair', 'llm,llm-trim'], (line) => lines.push(line))).toBe(1);
    expect(lines.at(-1)).toContain('same corpus');
  });

  it('turns a thrown value into one line, whatever was thrown', () => {
    expect(messageOf(new Error('bad artifact'))).toBe('bad artifact');
    expect(messageOf('bad artifact')).toBe('bad artifact');
  });

  it('runs as the entry point, with the default logger, when it is the entry point', async () => {
    const path = artifact('entry.json', multi('llm', [FOUR]));
    const code = await cli(fileURLToPath(import.meta.url), import.meta.url, ['--artifact', path]);
    expect(code).toBe(0);
  });

  it('runs from the command line and reports a bad artifact as a failure, not a crash', async () => {
    const bad = artifact('bad.json', { arm: 'llm', suite: 'cypher' });
    const lines: string[] = [];
    const code = await main(['--artifact', bad], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.at(-1)).toMatch(/no readings/);
  });

  it('is not started by importing the module', async () => {
    const before = process.argv[1];
    const code = await cli(pathToFileURL(fileURLToPath(import.meta.url)).href, import.meta.url);
    expect(code).toBeUndefined();
    expect(process.argv[1]).toBe(before);
  });
});

/** The cases of one sample, spelled the way `multi` spells them. */
function four(spec: readonly (readonly [string, string, boolean])[]) {
  return cases(spec);
}
