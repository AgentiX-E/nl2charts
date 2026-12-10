import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildIndex,
  describeIndex,
  loadTrain,
  parseTrain,
  retrieve,
  tokensOf,
} from '../eval/graph/exemplars.js';

/**
 * Retrieval is the one part of the few-shot lever that can be wrong without looking wrong: a
 * retriever that returns the nearest strings returns *something* for every question, and a prompt
 * built from three irrelevant statements costs tokens and teaches nothing. So the tests below are
 * mostly about refusals and about the two ways a retriever lies — a different schema's names, and
 * the question's own answer.
 */

const row = (qid: string, graph: string, question: string, query: string): Record<string, unknown> => ({
  qid,
  graph,
  nl_question: question,
  gold_cypher: query,
});

const NBA = 'MATCH (p:`Player`) WHERE p.`name` = \'x\' RETURN p.`name`';

const train = (): Record<string, unknown>[] => [
  row('a1', 'nba', 'how many players played for the Sacramento Kings', 'MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE t.`name` = \'Sacramento Kings\' RETURN COUNT(DISTINCT p)'),
  row('a2', 'nba', 'which teams did Michael Jordan play for', 'MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE p.`name` = \'Michael Jordan\' RETURN t.`name`'),
  row('a3', 'nba', 'list the coaches of the Chicago Bulls', 'MATCH (c:`Coach`)-[:`coaches`]->(t:`Team`) WHERE t.`name` = \'Chicago Bulls\' RETURN c.`name`'),
  row('b1', 'movie', 'how many films did Tom Hanks act in', 'MATCH (p:`Person`)-[:`actedIn`]->(m:`Movie`) WHERE p.`name` = \'Tom Hanks\' RETURN COUNT(DISTINCT m)'),
  row('b2', 'movie', 'which movies were directed by Steven Spielberg', 'MATCH (p:`Person`)-[:`directed`]->(m:`Movie`) WHERE p.`name` = \'Steven Spielberg\' RETURN m.`title`'),
];

describe('parseTrain — the released training split, read as data', () => {
  it('keeps the four fields the prompt needs and the id that makes a row traceable', () => {
    const parsed = parseTrain(train());
    expect(parsed).toHaveLength(5);
    expect(parsed[0]).toEqual({
      qid: 'a1',
      graph: 'nba',
      question: 'how many players played for the Sacramento Kings',
      query: 'MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE t.`name` = \'Sacramento Kings\' RETURN COUNT(DISTINCT p)',
    });
  });

  it('refuses a file that is not a list, because a silently empty index is a silent no-op', () => {
    expect(() => parseTrain({ questions: [] })).toThrow(/must be a list/);
  });

  it('refuses a row with no query, and says which row', () => {
    const rows = train();
    rows[2] = { ...rows[2], gold_cypher: '  ' };
    expect(() => parseTrain(rows)).toThrow(/\[2\].*gold_cypher/);
  });

  it('refuses a row with no graph, because an example without a schema teaches another schema\'s names', () => {
    const rows = train();
    rows[4] = { ...rows[4], graph: undefined };
    expect(() => parseTrain(rows)).toThrow(/\[4\].*graph/);
  });

  it('refuses a row with an empty question, which retrieves nothing and reads as a heading', () => {
    const rows = train();
    rows[1] = { ...rows[1], nl_question: '' };
    expect(() => parseTrain(rows)).toThrow(/\[1\].*nl_question/);
  });

  it('falls back to the position when the release carries no qid, and never to an empty id', () => {
    const rows = train() as Record<string, unknown>[];
    const first = rows[0] as Record<string, unknown>;
    delete first.qid;
    expect(parseTrain(rows)[0]?.qid).toBe('train-0');
  });
});

describe('retrieve — nearest questions, on the same schema only', () => {
  const index = buildIndex(parseTrain(train()));

  it('never returns an example from another graph', () => {
    const found = retrieve(index, 'nba', 'how many films did Tom Hanks act in', 5);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((example) => example.graph === 'nba')).toBe(true);
  });

  it('crosses the schema boundary only when the caller asked to, which is what masking unlocks', () => {
    const index = buildIndex(parseTrain(train()));
    const asked = 'how many films did an actor appear in';
    expect(retrieve(index, 'soccer', asked, 1)).toEqual([]);
    const crossed = retrieve(index, 'soccer', asked, 1, { crossSchema: true });
    expect(crossed).toHaveLength(1);
    expect(crossed[0]?.graph).toBe('movie');
  });

  it('ranks the rare word above the shared one', () => {
    // "teams" appears in two nba rows; "coaches" in one. A question that says `coaches` must reach
    // the coach row first, or the retriever is counting words rather than weighting them.
    const found = retrieve(index, 'nba', 'which coaches worked for a team', 3);
    expect(found[0]?.qid).toBe('a3');
  });

  it('never returns the question it was asked, because a leaked example is an answer', () => {
    const copied = parseTrain([
      ...train(),
      row('q', 'nba', 'how many players played for the Sacramento Kings', NBA),
    ]);
    const found = retrieve(buildIndex(copied), 'nba', 'how many players played for the Sacramento Kings', 5);
    expect(found.some((example) => example.qid === 'q')).toBe(false);
    expect(found.some((example) => example.query === NBA)).toBe(false);
  });

  it('returns nothing when the question carries no word the index knows', () => {
    // Padding the prompt with the three least-unrelated statements is worse than showing none: the
    // block's heading claims they answer *this* schema, and "the" answers nothing.
    expect(retrieve(index, 'nba', 'the of and a', 3)).toEqual([]);
  });

  it('refuses k below one, and a k that is not a whole number', () => {
    expect(() => retrieve(index, 'nba', 'players', 0)).toThrow(/k must be a positive integer/);
    expect(() => retrieve(index, 'nba', 'players', 1.5)).toThrow(/k must be a positive integer/);
  });

  it('is deterministic: the same index and question give the same rows in the same order', () => {
    const first = retrieve(index, 'nba', 'players teams', 3).map((example) => example.qid);
    const second = retrieve(buildIndex(parseTrain(train())), 'nba', 'players teams', 3).map((example) => example.qid);
    expect(second).toEqual(first);
  });

  it('breaks a tie by id rather than by input order, so a rebuilt index cannot reshuffle a prompt', () => {
    const tied = parseTrain([
      row('z', 'nba', 'teams of players', 'MATCH (t:`Team`) RETURN t.`name`'),
      row('y', 'nba', 'teams of players', 'MATCH (t:`Team`) RETURN t.`name`'),
    ]);
    // The question asked shares both words with both examples and says one more, so the scores are
    // equal and the only thing left to decide the order is the id.
    expect(retrieve(buildIndex(tied), 'nba', 'teams and players list', 1).map((example) => example.qid)).toEqual(['y']);
  });
});

describe('tokensOf — what counts as a word', () => {
  it('lowercases, splits on anything that is not a letter or a digit, and drops stopwords', () => {
    expect(tokensOf('How many Players, in the NBA?')).toEqual(['many', 'players', 'nba']);
  });

  it('keeps a number, because a question about 1996 is not a question about 1997', () => {
    expect(tokensOf('who won in 1996')).toContain('1996');
  });

  it('drops one-letter tokens, which are punctuation with a vowel in them', () => {
    expect(tokensOf('a b c player')).toEqual(['player']);
  });
});

describe('describeIndex — the census a dispatch prints', () => {
  it('counts the examples per graph and the vocabulary it built', () => {
    const lines = describeIndex(buildIndex(parseTrain(train())));
    expect(lines.join('\n')).toContain('5 examples');
    expect(lines.join('\n')).toContain('nba 3');
    expect(lines.join('\n')).toContain('movie 2');
  });
});

describe('the edges a split can actually contain', () => {
  it('refuses a row that is not an object at all', () => {
    expect(() => parseTrain(train().concat([42 as unknown as Record<string, unknown>]))).toThrow(/\[5\] must be an object/);
  });

  it('returns nothing for a graph the index has never seen, rather than a neighbour from elsewhere', () => {
    const index = buildIndex(parseTrain(train()));
    expect(retrieve(index, 'geography', 'how many cities are there', 3)).toEqual([]);
  });

  it('reads the split from disk, which is what a dispatch does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'train-'));
    const path = join(dir, 'train.json');
    writeFileSync(path, JSON.stringify(train()));
    expect(loadTrain(path).examples).toHaveLength(5);
  });

  it('treats an empty question as carrying no words, not as carrying all of them', () => {
    expect(tokensOf('')).toEqual([]);
  });

  it('describes an index with one graph without a trailing separator', () => {
    const lines = describeIndex(buildIndex(parseTrain([row('s1', 'nba', 'players of teams', NBA)])));
    expect(lines[0]).toContain('1 examples over 1 graph(s) (nba 1)');
  });
});
