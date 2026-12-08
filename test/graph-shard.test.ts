/**
 * The merge is where seven shards become one number, and every way that number can lie.
 *
 * A pooled reading is only as good as the set of questions it was pooled from. The four guards
 * here are not input validation for its own sake: each of them corresponds to a way a board has
 * already been wrong, or would be wrong silently.
 */
import { describe, expect, it } from 'vitest';
import { mergeShards, ShardError } from '../eval/graph/shard.js';
import type { ShardReading } from '../eval/graph/shard.js';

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
