/**
 * The merge is where seven shards become one number, and every way that number can lie.
 *
 * A pooled reading is only as good as the set of questions it was pooled from. The four guards
 * here are not input validation for its own sake: each of them corresponds to a way a board has
 * already been wrong, or would be wrong silently.
 */
import { describe, expect, it } from 'vitest';
import { mergePsjs, mergeShards, pairReadings, requireAligned, ShardError } from '../eval/graph/shard.js';
import type { PsjsShardReading, ShardReading } from '../eval/graph/shard.js';
import type { PsjsOutcome } from '../eval/graph/psjs.js';

const ALL = ['nba', 'movie', 'politics'];

function shard(graph: string, correct: number, total: number, overrides: Partial<ShardReading> = {}): ShardReading {
  return {
    graph,
    commit: 'aaaa1111',
    model: 'deepseek-chat',
    arm: 'llm-link',
    samples: 3,
    cases: Array.from({ length: total }, (_, index) => ({ qid: `${graph}-${index}`, correct: index < correct })),
    ...overrides,
  };
}

function expected(graphs: readonly string[] = ALL): { graphs: readonly string[]; qids: readonly string[] } {
  const qids: string[] = [];
  for (const graph of graphs) {
    const total = { nba: 3, movie: 2, politics: 4 }[graph] ?? 0;
    for (let index = 0; index < total; index += 1) qids.push(`${graph}-${index}`);
  }
  return { graphs, qids };
}

describe('mergeShards — the number', () => {
  it('pools by question rather than averaging the graphs', () => {
    // nba: 3 questions, 3 right. movie: 2 questions, 0 right. politics: 4 questions, 2 right.
    // Pooled = 5/9 = 0.5556. The mean of the three rates is (1 + 0 + 0.5)/3 = 0.5, and the two
    // numbers differ as soon as the graphs do not carry the same question count — which they never
    // do (189 to 401 in the released corpus).
    const pooled = mergeShards([shard('nba', 3, 3), shard('movie', 0, 2), shard('politics', 2, 4)], expected());
    expect(pooled.correct).toBe(5);
    expect(pooled.total).toBe(9);
    expect(pooled.ex).toBeCloseTo(5 / 9, 10);
    expect(pooled.meanOfGraphRates).toBeCloseTo(0.5, 10);
    expect(pooled.ex).not.toBeCloseTo(pooled.meanOfGraphRates, 3);
  });

  it('keeps the graph dimension, so a weak graph cannot hide inside the pool', () => {
    const pooled = mergeShards([shard('nba', 3, 3), shard('movie', 0, 2), shard('politics', 2, 4)], expected());
    expect(pooled.graphs.map((row) => [row.graph, row.correct, row.total])).toEqual([
      ['nba', 3, 3],
      ['movie', 0, 2],
      ['politics', 2, 4],
    ]);
    expect(pooled.graphs.map((row) => row.graph)).toEqual([...ALL]);
  });

  it('carries the coordinate every shard agreed on, so the number can be re-found', () => {
    const pooled = mergeShards([shard('nba', 3, 3), shard('movie', 0, 2), shard('politics', 2, 4)], expected());
    expect(pooled).toMatchObject({ commit: 'aaaa1111', model: 'deepseek-chat', samples: 3, arm: 'llm-link' });
  });
});

describe('mergeShards — the four guards', () => {
  it('refuses a missing shard instead of scoring the graphs that arrived', () => {
    // The failure this exists for: politics is the weakest graph, so a run that lost its shard
    // would report a *higher* overall number and look like an improvement.
    expect(() => mergeShards([shard('nba', 3, 3), shard('movie', 0, 2)], expected()))
      .toThrow(/politics/);
    try {
      mergeShards([shard('nba', 3, 3), shard('movie', 0, 2)], expected());
    } catch (error) {
      expect(error).toBeInstanceOf(ShardError);
      expect((error as ShardError).guard).toBe('missing-graph');
    }
  });

  it('refuses a graph the run was not asked for', () => {
    expect(() => mergeShards(
      [shard('nba', 3, 3), shard('movie', 2, 2), shard('politics', 4, 4), shard('cinema', 1, 1)],
      expected(),
    )).toThrow(/cinema/);
  });

  it('refuses one graph measured twice', () => {
    expect(() => mergeShards(
      [shard('nba', 3, 3), shard('nba', 3, 3), shard('movie', 2, 2), shard('politics', 4, 4)],
      expected(),
    )).toThrow(/nba/);
  });

  it('refuses a question that appears in two shards', () => {
    const doubled = shard('movie', 2, 2, { cases: [{ qid: 'nba-0', correct: true }, { qid: 'movie-0', correct: true }] });
    try {
      mergeShards([shard('nba', 3, 3), doubled, shard('politics', 4, 4)], expected());
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('duplicate-qid');
      expect((error as ShardError).message).toContain('nba-0');
    }
  });

  it('refuses a question the corpus has and the shard does not', () => {
    const short = shard('politics', 2, 3);
    try {
      mergeShards([shard('nba', 3, 3), shard('movie', 2, 2), short], expected());
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('missing-qid');
      expect((error as ShardError).message).toContain('politics-3');
    }
  });

  it('refuses a question the shard has and the corpus does not', () => {
    const long = shard('politics', 4, 4, {
      cases: [0, 1, 2, 3].map((index) => ({ qid: `politics-${index}`, correct: true }))
        .concat([{ qid: 'politics-invented', correct: true }]),
    });
    try {
      mergeShards([shard('nba', 3, 3), shard('movie', 2, 2), long], expected());
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('unknown-qid');
      expect((error as ShardError).message).toContain('politics-invented');
    }
  });

  it('refuses shards read at different commits, naming both', () => {
    try {
      mergeShards(
        [shard('nba', 3, 3), shard('movie', 2, 2, { commit: 'bbbb2222' }), shard('politics', 4, 4)],
        expected(),
      );
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('cross-commit');
      expect((error as ShardError).message).toContain('aaaa111');
      expect((error as ShardError).message).toContain('bbbb222');
    }
  });

  it('refuses a shard with no commit at all, because a merge names one commit', () => {
    const anonymous = shard('movie', 2, 2);
    delete (anonymous as { commit?: string }).commit;
    try {
      mergeShards([shard('nba', 3, 3), anonymous, shard('politics', 4, 4)], expected());
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('missing-commit');
    }
  });

  it('refuses shards read with different sample counts or models', () => {
    expect(() => mergeShards(
      [shard('nba', 3, 3), shard('movie', 2, 2, { samples: 1 }), shard('politics', 4, 4)],
      expected(),
    )).toThrow(/samples/);
    expect(() => mergeShards(
      [shard('nba', 3, 3), shard('movie', 2, 2, { model: 'deepseek-reasoner' }), shard('politics', 4, 4)],
      expected(),
    )).toThrow(/model/);
  });
});

describe('mergeShards — the readings that name less', () => {
  it('omits a model or an arm the shards did not name, rather than writing undefined', () => {
    const bare: ShardReading = { graph: 'nba', commit: 'abc1234', samples: 1, cases: [{ qid: 'nba-0', correct: true }] };
    const pooled = mergeShards([bare], { graphs: ['nba'], qids: ['nba-0'] });
    expect(pooled.model).toBeUndefined();
    expect(pooled.arm).toBeUndefined();
    expect('model' in pooled).toBe(false);
    expect('arm' in pooled).toBe(false);
  });

  it('truncates a long list of missing graphs instead of printing all seven', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    try {
      mergeShards([{ ...shard('a', 1, 1), cases: [{ qid: 'a-0', correct: true }] }], { graphs: many, qids: ['a-0'] });
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).message).toContain('6 total');
    }
  });

  it('refuses a pool of no questions, rather than dividing by zero', () => {
    expect(() => mergeShards(
      [{ graph: 'nba', commit: 'abc1234', samples: 1, cases: [] }],
      { graphs: ['nba'], qids: [] },
    )).toThrow(/answer no questions/);
  });

  it('refuses an empty list of shards', () => {
    expect(() => mergeShards([], { graphs: [], qids: [] })).toThrow(/no shards/);
  });
});

/**
 * The subgraph column's pool, which is a second number over the same questions.
 *
 * It is a separate function from `mergeShards` because it pools a different quantity (a Jaccard
 * index, not a verdict) and because it has one guard the first has no reason to carry: an artifact
 * that could not score every question it claims would be pooled over a smaller population than the
 * EX column beside it, and the two numbers would then be about different question sets.
 */
function psjsShard(
  graph: string,
  scores: readonly number[],
  overrides: Partial<PsjsShardReading> = {},
): PsjsShardReading {
  return {
    graph,
    commit: 'aaaa1111',
    arm: 'llm-link',
    passes: 1,
    missing: [],
    samples: scores.map((score, index) => ({
      qid: `${graph}-${index}`,
      psjs: score,
      outcome: (score === 1 ? 'identical' : 'scored') as PsjsOutcome,
    })),
    ...overrides,
  };
}

describe('mergePsjs — the number', () => {
  it('pools by question rather than averaging the seven graphs', () => {
    // nba: 3 questions scoring 1 each. movie: 2 questions scoring 0. politics: 4 scoring 1, 0, 0, 0.
    // Pooled = (3 + 0 + 1) / 9 = 0.4444. The mean of the three graph rates is (1 + 0 + 0.25)/3 =
    // 0.4167, and they differ by exactly the amount the graphs differ in size.
    const pooled = mergePsjs(
      [psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0]), psjsShard('politics', [1, 0, 0, 0])],
      expected(),
    );
    expect(pooled.total).toBe(9);
    expect(pooled.rate).toBeCloseTo(4 / 9, 10);
    expect(pooled.meanOfGraphRates).toBeCloseTo(5 / 12, 10);
    expect(pooled.rate).not.toBeCloseTo(pooled.meanOfGraphRates, 3);
  });

  it('keeps every graph\'s own rate, so a graph the rewriter cannot touch is visible', () => {
    const pooled = mergePsjs(
      [psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0.5, 0]), psjsShard('politics', [1, 0, 0, 0])],
      expected(),
    );
    expect(pooled.graphs.map((row) => [row.graph, row.total, Number(row.rate.toFixed(4))])).toEqual([
      ['nba', 3, 1],
      ['movie', 2, 0.25],
      ['politics', 4, 0.25],
    ]);
  });

  it('carries the four outcomes as a census whose parts add up to its denominator', () => {
    const absent = psjsShard('politics', [0, 0, 0, 0], {
      samples: [
        { qid: 'politics-0', psjs: 0, outcome: 'absent' },
        { qid: 'politics-1', psjs: 0, outcome: 'exception' },
        { qid: 'politics-2', psjs: 0.5, outcome: 'scored' },
        { qid: 'politics-3', psjs: 1, outcome: 'identical' },
      ],
    });
    const pooled = mergePsjs([psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0]), absent], expected());
    // nba's three identical plus politics' one, movie's two scored plus politics' one.
    expect(pooled.census).toEqual({ identical: 4, scored: 3, exception: 1, absent: 1 });
    expect(Object.values(pooled.census).reduce((sum, one) => sum + one, 0)).toBe(pooled.total);
  });

  it('names the coordinate it was read at, and omits an axis nobody wrote', () => {
    const bare = mergePsjs([psjsShard('nba', [1], { arm: undefined, passes: undefined })], {
      graphs: ['nba'],
      qids: ['nba-0'],
    });
    expect(bare.commit).toBe('aaaa1111');
    expect('arm' in bare).toBe(false);
    expect('passes' in bare).toBe(false);
  });

  it('scores a graph the release carries no questions for as zero, not NaN', () => {
    // `0/0` is `NaN`, and a `NaN` on a board is a row nobody can read. The EX column already treats
    // an empty graph this way; the subgraph column has to agree or the two disagree about a graph
    // neither of them has questions for.
    const pooled = mergePsjs([psjsShard('nba', []), psjsShard('movie', [0.5])], {
      graphs: ['nba', 'movie'],
      qids: ['movie-0'],
    });
    expect(pooled.graphs[0]).toEqual({ graph: 'nba', rate: 0, total: 0 });
    expect(pooled.rate).toBe(0.5);
  });
});
describe('mergePsjs — the refusals', () => {
  it('refuses a graph with no subgraph reading at all', () => {
    try {
      mergePsjs([psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0])], expected());
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('missing-graph');
      expect((error as ShardError).message).toContain('politics');
    }
  });

  it('refuses an artifact that could not score every question it claims', () => {
    // The reason this guard exists: the missing questions are dropped from `samples`, so pooling the
    // rest would divide by 8 where the EX column beside it divides by 9.
    try {
      mergePsjs(
        [psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0], { missing: ['movie-2'] }), psjsShard('politics', [1, 0, 0, 0])],
        expected(),
      );
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('missing-statement');
      expect((error as ShardError).message).toContain('movie');
    }
  });

  it('refuses a sample whose outcome the metric does not define', () => {
    const odd = psjsShard('nba', [1, 1], {
      samples: [
        { qid: 'nba-0', psjs: 1, outcome: 'identical' },
        { qid: 'nba-1', psjs: 1, outcome: 'identical' },
        { qid: 'nba-2', psjs: 1, outcome: 'similar' as PsjsOutcome },
      ],
    });
    try {
      mergePsjs([odd], { graphs: ['nba'], qids: ['nba-0', 'nba-1', 'nba-2'] });
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('outcome');
      // Naming the question is what makes the refusal actionable: a count would say a file is wrong
      // and leave a reader to diff 2,348 questions to find which one.
      expect((error as ShardError).message).toContain('nba-2');
      expect((error as ShardError).message).toContain('similar');
    }
  });

  it('refuses readings from two commits, naming both', () => {
    try {
      mergePsjs(
        [psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0], { commit: 'bbbb2222' }), psjsShard('politics', [1, 0, 0, 0])],
        expected(),
      );
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('cross-commit');
      expect((error as ShardError).message).toContain('bbbb222');
    }
  });

  it('refuses readings taken with different pass counts or arms', () => {
    expect(() => mergePsjs(
      [psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0], { passes: 3 }), psjsShard('politics', [1, 0, 0, 0])],
      expected(),
    )).toThrow(/passes/);
    expect(() => mergePsjs(
      [psjsShard('nba', [1, 1, 1]), psjsShard('movie', [0, 0], { arm: 'llm-node' }), psjsShard('politics', [1, 0, 0, 0])],
      expected(),
    )).toThrow(/arm/);
  });

  it('refuses a question answered twice, and one the corpus has and the readings do not', () => {
    const doubled = psjsShard('movie', [0], { samples: [{ qid: 'nba-0', psjs: 0, outcome: 'scored' }] });
    expect(() => mergePsjs([psjsShard('nba', [1, 1, 1]), doubled, psjsShard('politics', [1, 0, 0, 0])], expected()))
      .toThrow(/nba-0/);
    expect(() => mergePsjs(
      [psjsShard('nba', [1, 1]), psjsShard('movie', [0, 0]), psjsShard('politics', [1, 0, 0, 0])],
      expected(),
    )).toThrow(/nba-2/);
  });

  it('refuses an empty list of readings', () => {
    expect(() => mergePsjs([], { graphs: [], qids: [] })).toThrow(/no shards/);
  });

  it('refuses a column that answers no questions, rather than dividing by zero', () => {
    expect(() => mergePsjs([psjsShard('nba', [])], { graphs: ['nba'], qids: [] })).toThrow(/answer no questions/);
  });
});

/**
 * Two columns, one run. The board puts EX and PSJS on the same row, so the two rates have to be
 * rates over the same questions answered by the same code — otherwise the row is one column of one
 * reading beside another column of a different one, which is the error this repository has already
 * paid for once.
 */
describe('requireAligned — the two columns are one reading', () => {
  const ex = mergeShards([psjsShard('nba', [1, 1, 1]).samples.map((sample) => ({ qid: sample.qid, correct: sample.psjs === 1 }))].map((cases) => ({
    graph: 'nba',
    commit: 'aaaa1111',
    model: 'deepseek-chat',
    arm: 'llm-link',
    samples: 3,
    cases,
  })), { graphs: ['nba'], qids: ['nba-0', 'nba-1', 'nba-2'] });

  it('accepts two columns read at one commit, one arm and one pass count', () => {
    const psjs = mergePsjs([psjsShard('nba', [1, 1, 1], { passes: 3 })], { graphs: ['nba'], qids: ['nba-0', 'nba-1', 'nba-2'] });
    expect(() => requireAligned(ex, psjs)).not.toThrow();
  });

  it('refuses two columns read at different commits', () => {
    const psjs = mergePsjs([psjsShard('nba', [1, 1, 1], { passes: 3, commit: 'bbbb2222' })], {
      graphs: ['nba'],
      qids: ['nba-0', 'nba-1', 'nba-2'],
    });
    try {
      requireAligned(ex, psjs);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('cross-commit');
    }
  });

  it('refuses two columns over different question counts or pass counts', () => {
    const narrow = mergePsjs([psjsShard('nba', [1, 1], { passes: 3 })], { graphs: ['nba'], qids: ['nba-0', 'nba-1'] });
    expect(() => requireAligned(ex, narrow)).toThrow(/questions/);
    const once = mergePsjs([psjsShard('nba', [1, 1, 1], { passes: 1 })], { graphs: ['nba'], qids: ['nba-0', 'nba-1', 'nba-2'] });
    expect(() => requireAligned(ex, once)).toThrow(/passes/);
    const arm = mergePsjs([psjsShard('nba', [1, 1, 1], { passes: 3, arm: 'llm-node' })], {
      graphs: ['nba'],
      qids: ['nba-0', 'nba-1', 'nba-2'],
    });
    expect(() => requireAligned(ex, arm)).toThrow(/arm/);
  });
});

describe('pairReadings — one dispatch against another, question by question', () => {
  // A promotion is decided by a paired test: the two runs answer the *same* questions, so what
  // carries information is the questions that flipped, not the two rates. This is the arithmetic
  // behind every "68 won, 29 lost, p = 9.3e-05" in this repository, and it used to be done by hand
  // from two directories of artifacts.
  const candidate = [
    shard('nba', 2, 3, { commit: 'bbbb2222', arm: 'llm-link-exemplar' }),
    shard('movie', 1, 2, { commit: 'bbbb2222', arm: 'llm-link-exemplar' }),
  ];
  const incumbent = [
    shard('nba', 1, 3, { commit: 'aaaa1111' }),
    shard('movie', 1, 2, { commit: 'aaaa1111' }),
  ];

  it('counts the questions that flipped, in both directions', () => {
    const paired = pairReadings(candidate, incumbent);
    expect(paired).toEqual({ won: 1, lost: 0, total: 5 });
  });

  it('counts a question lost as well as one won, and they do not cancel', () => {
    // The count is two numbers, not a net: 2 won and 2 lost is p = 1, while a net of zero could be
    // 30 and 30 or 0 and 0, and the exact test needs the discordant total.
    const swapped = [
      { ...shard('nba', 2, 3, { commit: 'bbbb2222' }), cases: [{ qid: 'nba-0', correct: false }, { qid: 'nba-1', correct: true }, { qid: 'nba-2', correct: false }] },
      shard('movie', 1, 2, { commit: 'bbbb2222' }),
    ];
    const paired = pairReadings(swapped, incumbent);
    expect(paired.won).toBe(1);
    expect(paired.lost).toBe(1);
    expect(paired.total).toBe(5);
  });

  it('refuses a pair over different question sets, because that is two samples and not one', () => {
    const narrow = [shard('nba', 2, 3, { commit: 'bbbb2222' }), shard('movie', 1, 1, { commit: 'bbbb2222' })];
    try {
      pairReadings(narrow, incumbent);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ShardError).guard).toBe('pair-denominator');
    }
  });

  it('refuses a question counted twice on either side', () => {
    const doubled = [
      shard('nba', 2, 3, { commit: 'bbbb2222' }),
      shard('nba', 2, 3, { commit: 'bbbb2222' }),
    ];
    expect(() => pairReadings(doubled, incumbent)).toThrow(/twice/);
  });

  it('refuses a pair read at different pass counts, which would be a test of the schedule', () => {
    const once = [
      shard('nba', 2, 3, { commit: 'bbbb2222', samples: 1 }),
      shard('movie', 1, 2, { commit: 'bbbb2222', samples: 1 }),
    ];
    expect(() => pairReadings(once, incumbent)).toThrow(/passes|samples/);
  });

  it('refuses two question sets of one size that are not the same questions', () => {
    // The size check alone would pass this pair and the flip count would then be taken over the
    // intersection: one question silently dropped from each side is a paired test over 4 questions
    // wearing the label of 5.
    const shifted = [
      shard('nba', 2, 3, { commit: 'bbbb2222' }),
      { ...shard('movie', 1, 2, { commit: 'bbbb2222' }), cases: [{ qid: 'movie-9', correct: true }, { qid: 'movie-1', correct: false }] },
    ];
    expect(() => pairReadings(shifted, incumbent)).toThrow(/not the same corpus/);
  });

  it('names a file with no graph of its own rather than printing undefined', () => {
    const anonymous = [{ samples: 3, cases: undefined }] as unknown as ShardReading[];
    expect(() => pairReadings(candidate, anonymous)).toThrow(/a file on the incumbent side carries no cases/);
  });

  it('refuses a file that is not a shard, naming it instead of failing on an iterable', () => {
    // A directory downloaded from a run holds the pooled reading beside the shards; a paired test
    // reads per-question outcomes, and a pooled row is a sum of them rather than a stand-in.
    const pooledRow = [{ graph: 'pooled', samples: 3, cases: undefined }] as unknown as ShardReading[];
    expect(() => pairReadings(candidate, pooledRow)).toThrow(/carries no cases/);
  });

  it('accepts a pair whose arms differ, which is the whole point', () => {
    // The two sides are two arms on two commits; refusing that would refuse every ablation.
    expect(pairReadings(candidate, incumbent).won).toBe(1);
  });
});
