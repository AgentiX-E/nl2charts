/**
 * The zero-call headroom join: reading shards, schema/corpus alignment and the CLI.
 *
 * The fixture is the same three-label chain as the path-gap tests, with two graphs of different
 * block sizes so the per-cap maximum has both a larger and a smaller graph to compare.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HEADROOM_CAPS,
  analysisOf,
  describeHeadroom,
  main,
  parseHeadroomArgs,
  parseShard,
  readOutcomes,
  runHeadroom,
} from '../eval/graph/path-headroom.js';
import { graphSchemaOfBench } from '../eval/graph/schema.js';
import type { BenchSchema } from '../eval/graph/schema.js';
import type { CypherBenchCase } from '../eval/graph/cypherbench.js';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';

const BENCH: BenchSchema = {
  name: 'nba',
  entities: [
    { label: 'Actor', properties: { name: 'str' } },
    { label: 'Movie', properties: { title: 'str', year: 'int' } },
    { label: 'Studio', properties: { title: 'str' } },
  ],
  relations: [
    { label: 'ACTED_IN', subj_label: 'Actor', obj_label: 'Movie', properties: { role: 'str' } },
    { label: 'PRODUCED_BY', subj_label: 'Movie', obj_label: 'Studio', properties: {} },
    { label: 'DIRECTED', subj_label: 'Actor', obj_label: 'Movie', properties: {} },
  ],
};

const FLAT: BenchSchema = {
  name: 'movie',
  entities: [{ label: 'Movie', properties: { title: 'str' } }],
  relations: [{ label: 'SELF', subj_label: 'Movie', obj_label: 'Movie', properties: {} }],
};

const CASES: readonly CypherBenchCase[] = [
  { qid: 'q0', graph: 'nba', question: 'actors', gold: 'MATCH (n:Actor) RETURN n.name', answer: [] },
  {
    qid: 'q1',
    graph: 'nba',
    question: 'one hop',
    gold: 'MATCH (n:Actor)-[r0:ACTED_IN]->(m0:Movie) RETURN n.name',
    answer: [],
  },
  {
    qid: 'q2',
    graph: 'nba',
    question: 'two hops',
    gold: 'MATCH (n:Actor)-[r0:ACTED_IN]->(m0:Movie)-[r1:PRODUCED_BY]->(s0:Studio) RETURN s0.title',
    answer: [],
  },
  {
    qid: 'q3',
    graph: 'nba',
    question: 'also two hops',
    gold: 'MATCH (n:Actor)-[r0:ACTED_IN]->(m0:Movie)-[r1:PRODUCED_BY]->(s0:Studio) RETURN s0.title',
    answer: [],
  },
  { qid: 'q4', graph: 'movie', question: 'flat', gold: 'MATCH (n:Movie) RETURN n.title', answer: [] },
];

const schema = (): GraphSchema => graphSchemaOfBench(BENCH);
const flat = (): GraphSchema => graphSchemaOfBench(FLAT);

describe('parseShard', () => {
  it('reads the two fields the join needs and ignores the rest', () => {
    const parsed = parseShard(JSON.stringify({ graph: 'nba', cases: [
      { qid: 'a', correct: true, details: { anything: 1 } },
      { qid: 'b', correct: false },
    ] }), 'shard');
    expect(parsed).toEqual([{ qid: 'a', correct: true }, { qid: 'b', correct: false }]);
  });

  it('refuses a non-JSON shard, a non-object, missing cases and malformed cases', () => {
    expect(() => parseShard('not json', 'shard')).toThrow(/not JSON/);
    expect(() => parseShard('[]', 'shard')).toThrow(/expected an object/);
    expect(() => parseShard('null', 'shard')).toThrow(/expected an object/);
    expect(() => parseShard('{}', 'shard')).toThrow(/cases must be a list/);
    for (const bad of [[null], [{}], [{ qid: 'x' }], [{ qid: 1, correct: true }], [{ qid: 'x', correct: 'yes' }]]) {
      expect(() => parseShard(JSON.stringify({ cases: bad }), 'shard')).toThrow(/needs a string qid/);
    }
  });
});

describe('readOutcomes', () => {
  function dir(): string {
    const root = mkdtempSync(join(tmpdir(), 'cypher-headroom-'));
    writeFileSync(join(root, 'real-nba.json'), JSON.stringify({ cases: [
      { qid: 'q0', correct: true },
      { qid: 'q1', correct: true },
    ] }));
    writeFileSync(join(root, 'real-movie.json'), JSON.stringify({ cases: [
      { qid: 'q2', correct: false },
    ] }));
    return root;
  }

  it('joins shards by graph and accepts the same qid repeated with the same verdict', () => {
    const root = dir();
    writeFileSync(join(root, 'real-nba.json'), JSON.stringify({ cases: [
      { qid: 'q0', correct: true },
      { qid: 'q0', correct: true },
    ] }));
    const outcomes = readOutcomes(root, ['nba', 'movie', 'nba']);
    expect(outcomes.get('q0')).toBe(true);
    expect(outcomes.get('q2')).toBe(false);
    expect(outcomes.size).toBe(2);
  });

  it('refuses a missing shard, disagreements and a shard that is unreadable', () => {
    expect(() => readOutcomes(dir(), ['geography'])).toThrow(/no reading for graph 'geography'/);
    const conflict = dir();
    writeFileSync(join(conflict, 'real-nba.json'), JSON.stringify({ cases: [{ qid: 'q2', correct: true }] }));
    expect(() => readOutcomes(conflict, ['nba', 'movie'])).toThrow(/disagrees across shards/);
    const isDir = mkdtempSync(join(tmpdir(), 'cypher-headroom-bad-'));
    mkdirSync(join(isDir, 'real-nba.json'));
    // A directory at the shard path is not ENOENT and must surface rather than be read as empty.
    expect(() => readOutcomes(isDir, ['nba'])).toThrow(/EISDIR|directory/);
  });
});

describe('analysisOf', () => {
  const outcomes = (): Map<string, boolean> => new Map([
    ['q0', true], ['q1', true], ['q2', false], ['q3', true], ['q4', false],
  ]);

  it('splits covered questions into failed headroom and already-correct answers for every cap', () => {
    const report = analysisOf({
      cases: CASES,
      schemas: new Map([['nba', schema()], ['movie', flat()]]),
      outcomes: outcomes(),
      caps: [1, 2, 6],
    });
    expect(report.questions).toBe(5);
    expect(report.correct).toBe(3);
    expect(report.rows).toHaveLength(3);
    for (const row of report.rows) {
      if (row.cap === 1) {
        // ACTED_IN -> PRODUCED_BY is the only two-hop path at cap 1; q2 and q3 are covered.
        expect(row.coveredQuestions).toBe(2);
        expect(row.coveredWrong).toBe(1);
        expect(row.coveredRight).toBe(1);
        expect(row.ceilingNetWins).toBe(1);
      }
      if (row.cap === 2) {
        // DIRECTED -> ? no; ACTED_IN->PRODUCED_BY and DIRECTED->? no second hop; cap 2 same set.
        expect(row.coveredQuestions).toBe(2);
      }
    }
    expect(report.rows[0]?.maxGraphChars).toBeGreaterThan(0);
    expect(report.rows[0]?.meanCharsPerQuestion).toBeGreaterThan(0);
  });

  it('uses the default caps and handles empty cases without dividing by zero', () => {
    const report = analysisOf({
      cases: [],
      schemas: new Map(),
      outcomes: new Map(),
    });
    expect(report.rows).toHaveLength(HEADROOM_CAPS.length);
    expect(report.rows.every((row) => row.meanCharsPerQuestion === 0 && row.maxGraphChars === 0)).toBe(true);
    expect(describeHeadroom(report)[0]).toContain('0 questions');
    expect(describeHeadroom(report)).toHaveLength(1 + HEADROOM_CAPS.length);
  });

  it('refuses a missing schema and a missing outcome instead of undercounting', () => {
    expect(() => analysisOf({
      cases: CASES,
      schemas: new Map([['nba', schema()]]),
      outcomes: outcomes(),
    })).toThrow(/no schema for graph 'movie'/);
    expect(() => analysisOf({
      cases: CASES,
      schemas: new Map([['nba', schema()], ['movie', flat()]]),
      outcomes: new Map([['q0', true]]),
    })).toThrow(/no outcome for qid 'q1'/);
  });

  it('describes a non-empty report with one line per cap', () => {
    const report = analysisOf({
      cases: CASES,
      schemas: new Map([['nba', schema()], ['movie', flat()]]),
      outcomes: outcomes(),
      caps: [6],
    });
    const lines = describeHeadroom(report);
    expect(lines[0]).toContain('5 questions, 3 correct (60.00%)');
    expect(lines[1]).toContain('cap 6: 2 covered, 1 failed, 1 correct, ceiling +1');
  });
});

describe('the CLI', () => {
  function fixture(): { dir: string; corpus: string; schemaDir: string; readings: string } {
    const dir = mkdtempSync(join(tmpdir(), 'cypher-headroom-'));
    const corpus = join(dir, 'test.json');
    writeFileSync(corpus, JSON.stringify(CASES.map((one) => ({
      qid: one.qid,
      graph: one.graph,
      nl_question: one.question,
      gold_cypher: one.gold,
      answer_json: JSON.stringify(one.answer),
    }))));
    const schemaDir = join(dir, 'schemas');
    mkdirSync(schemaDir);
    writeFileSync(join(schemaDir, 'nba_schema.json'), JSON.stringify(BENCH));
    writeFileSync(join(schemaDir, 'movie_schema.json'), JSON.stringify(FLAT));
    const readings = join(dir, 'readings');
    mkdirSync(readings);
    writeFileSync(join(readings, 'real-nba.json'), JSON.stringify({ cases: [
      { qid: 'q1', correct: true },
      { qid: 'q2', correct: false },
      { qid: 'q3', correct: true },
    ] }));
    writeFileSync(join(readings, 'real-movie.json'), JSON.stringify({ cases: [
      { qid: 'q0', correct: true },
      { qid: 'q4', correct: false },
    ] }));
    return { dir, corpus, schemaDir, readings };
  }

  it('parses defaults and overrides and refuses malformed flags', () => {
    expect(parseHeadroomArgs([])).not.toHaveProperty('out');
    expect(parseHeadroomArgs(['--corpus', 'c', '--schema-dir', 's', '--readings', 'r', '--out', 'o'])).toEqual({
      corpus: 'c', schemaDir: 's', readings: 'r', out: 'o',
    });
    expect(() => parseHeadroomArgs(['--bogus', 'x'])).toThrow(/bad argument/);
    expect(() => parseHeadroomArgs(['--out'])).toThrow(/bad argument/);
  });

  it('reads corpus, schemas and shards, writes JSON and logs lines', () => {
    const f = fixture();
    const out = join(f.dir, 'out', 'headroom.json');
    const lines: string[] = [];
    const code = main(
      ['--corpus', f.corpus, '--schema-dir', f.schemaDir, '--readings', f.readings, '--out', out],
      { log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    expect(lines).toHaveLength(1 + HEADROOM_CAPS.length);
    const report = runHeadroom({ corpus: f.corpus, schemaDir: f.schemaDir, readings: f.readings });
    expect(report.questions).toBe(5);
    expect(report.correct).toBe(3);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ questions: 5, correct: 3 });
  });

  it('uses console.log when no logger is supplied', () => {
    const f = fixture();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main(['--corpus', f.corpus, '--schema-dir', f.schemaDir, '--readings', f.readings])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1 + HEADROOM_CAPS.length);
    } finally {
      spy.mockRestore();
    }
  });

  it('surfaces a missing schema and a non-ENOENT schema read error', () => {
    const f = fixture();
    writeFileSync(join(f.schemaDir, 'movie_schema.json'), '{}');
    expect(() => runHeadroom({ corpus: f.corpus, schemaDir: join(f.dir, 'none'), readings: f.readings }))
      .toThrow(/no schema for graph 'nba'/);
    // A directory where a schema file should be is EISDIR, not ENOENT, and must be re-thrown.
    mkdirSync(join(f.dir, 'bad-schemas'));
    mkdirSync(join(f.dir, 'bad-schemas', 'nba_schema.json'));
    expect(() => runHeadroom({ corpus: f.corpus, schemaDir: join(f.dir, 'bad-schemas'), readings: f.readings }))
      .toThrow(/EISDIR|directory|read/);
  });
});
