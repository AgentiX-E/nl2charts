/**
 * The merge CLI, tested by handing it a directory.
 *
 * `shard.ts` proves the rules; this proves the wiring — that the corpus the merge reads is the one
 * the shards were scored against, that a directory of artifacts is read in full, and that a missing
 * shard is a non-zero exit rather than a smaller pool.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseMergeArgs } from '../eval/graph/merge.js';

const CASES = [
  { qid: 'nba-1', graph: 'nba', nl_question: 'q1', gold_cypher: 'MATCH (n) RETURN n', answer_json: '[]' },
  { qid: 'nba-2', graph: 'nba', nl_question: 'q2', gold_cypher: 'MATCH (n) RETURN n', answer_json: '[]' },
  { qid: 'movie-1', graph: 'movie', nl_question: 'q3', gold_cypher: 'MATCH (n) RETURN n', answer_json: '[]' },
];

function fixture(): { dir: string; shards: string; corpus: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'merge-'));
  const shards = join(dir, 'shards');
  mkdirSync(shards, { recursive: true });
  writeFileSync(join(dir, 'corpus.json'), JSON.stringify(CASES));
  return { dir, shards, corpus: join(dir, 'corpus.json'), out: join(dir, 'pooled.json') };
}

function shard(dir: string, graph: string, correct: number, total: number, commit = 'abc1234'): void {
  writeFileSync(join(dir, `${graph}.json`), JSON.stringify({
    graph,
    commit,
    model: 'deepseek-chat',
    arm: 'llm-link',
    samples: 1,
    cases: Array.from({ length: total }, (_, index) => ({
      qid: graph === 'nba' ? `nba-${index + 1}` : `movie-1`,
      correct: index < correct,
    })),
  }));
}

describe('parseMergeArgs', () => {
  it('defaults to the seven released graphs and requires the two paths', () => {
    expect(parseMergeArgs(['--shards', 's', '--corpus', 'c']).graphs).toHaveLength(7);
    expect(parseMergeArgs(['--shards', 's', '--corpus', 'c', '--graphs', 'nba,movie']).graphs).toEqual(['nba', 'movie']);
    expect(() => parseMergeArgs(['--shards', 's'])).toThrow(/required/);
  });
});

describe('main', () => {
  it('pools two shards and writes the reading beside the artifacts', () => {
    const { shards, corpus, out } = fixture();
    shard(shards, 'nba', 1, 2);
    shard(shards, 'movie', 1, 1);
    const lines: string[] = [];
    expect(main(['--shards', shards, '--corpus', corpus, '--graphs', 'nba,movie', '--out', out], { log: (line) => lines.push(line) })).toBe(0);
    const pooled = JSON.parse(readFileSync(out, 'utf8'));
    expect(pooled).toMatchObject({ correct: 2, total: 3, commit: 'abc1234' });
    expect(pooled.ex).toBeCloseTo(2 / 3, 10);
    expect(lines.join('\n')).toMatch(/pooled\s+2\/3\s+66\.67%/);
    expect(lines.join('\n')).toMatch(/mean of rates/);
  });

  it('refuses a missing graph, however many artifacts arrived', () => {
    const { shards, corpus } = fixture();
    shard(shards, 'nba', 2, 2);
    expect(() => main(['--shards', shards, '--corpus', corpus, '--graphs', 'nba,movie'])).toThrow(/movie/);
  });

  it('refuses artifacts from two commits', () => {
    const { shards, corpus } = fixture();
    shard(shards, 'nba', 2, 2, 'abc1234');
    shard(shards, 'movie', 1, 1, 'def5678');
    expect(() => main(['--shards', shards, '--corpus', corpus, '--graphs', 'nba,movie'])).toThrow(/different commits/);
  });
});

describe('main — the default sink', () => {
  it('writes the table to the console when no log was injected', () => {
    const { shards, corpus } = fixture();
    shard(shards, 'nba', 2, 2);
    shard(shards, 'movie', 1, 1);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(main(['--shards', shards, '--corpus', corpus, '--graphs', 'nba,movie'])).toBe(0);
      expect(spy.mock.calls.length).toBeGreaterThan(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('main — a reading that names no model', () => {
  it('prints n/a for a coordinate the shards did not carry', () => {
    const { shards, corpus } = fixture();
    writeFileSync(join(shards, 'nba.json'), JSON.stringify({
      graph: 'nba', commit: 'abc1234', samples: 1,
      cases: [{ qid: 'nba-1', correct: true }, { qid: 'nba-2', correct: true }],
    }));
    writeFileSync(join(shards, 'movie.json'), JSON.stringify({
      graph: 'movie', commit: 'abc1234', samples: 1, cases: [{ qid: 'movie-1', correct: true }],
    }));
    const lines: string[] = [];
    expect(main(['--shards', shards, '--corpus', corpus, '--graphs', 'nba,movie'], { log: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toMatch(/model n\/a, arm n\/a/);
  });
});
