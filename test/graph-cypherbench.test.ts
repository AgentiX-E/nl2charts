/**
 * The released corpus, read as data.
 *
 * Every assertion here is about a failure that would otherwise be a *silent score corruption*
 * rather than an error: a duplicated qid counted twice, a question with no gold scored as wrong,
 * an answer file that is not row-shaped compared against rows and always disagreeing. A parser that
 * refuses them loudly turns three invisible biases into one visible red test.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CYPHERBENCH_GRAPHS,
  CypherBenchParseError,
  casesForGraph,
  parseCypherBench,
  readCypherFixture,
  toCypherFixture,
} from '../eval/graph/cypherbench.js';

function caseJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    qid: 'q-1',
    graph: 'nba',
    nl_question: 'How many players are there?',
    gold_cypher: 'MATCH (p:Player) RETURN count(p)',
    answer_json: '[[42]]',
    from_template: { match_category: 'basic' },
    ...overrides,
  };
}

function corpusJson(cases: Record<string, unknown>[]): string {
  return JSON.stringify(cases);
}

describe('parseCypherBench', () => {
  it('reads the four fields a reading needs and drops the provenance', () => {
    const corpus = parseCypherBench(corpusJson([caseJson()]));
    expect(corpus.cases).toHaveLength(1);
    expect(corpus.cases[0]).toEqual({
      qid: 'q-1',
      graph: 'nba',
      question: 'How many players are there?',
      gold: 'MATCH (p:Player) RETURN count(p)',
      answer: [[42]],
    });
  });

  it('counts cases per graph so a shard can be checked against the counts it claims', () => {
    const corpus = parseCypherBench(corpusJson([
      caseJson({ qid: 'a', graph: 'nba' }),
      caseJson({ qid: 'b', graph: 'nba' }),
      caseJson({ qid: 'c', graph: 'movie' }),
    ]));
    expect([...corpus.byGraph.entries()].sort()).toEqual([['movie', 1], ['nba', 2]]);
  });

  it('refuses a duplicated qid, because a rate that does not deduplicate would count it twice', () => {
    expect(() => parseCypherBench(corpusJson([caseJson({ qid: 'dup' }), caseJson({ qid: 'dup' })])))
      .toThrow(/duplicate: dup/);
  });

  it('refuses a graph outside the seven the released test set covers', () => {
    expect(() => parseCypherBench(corpusJson([caseJson({ graph: 'wikidata' })])))
      .toThrow(/not one of the seven released graphs: wikidata/);
  });

  it('refuses a question with no gold query instead of scoring the scorer', () => {
    expect(() => parseCypherBench(corpusJson([caseJson({ gold_cypher: '   ' })])))
      .toThrow(/gold_cypher must be a non-empty string/);
    expect(() => parseCypherBench(corpusJson([caseJson({ nl_question: '' })])))
      .toThrow(/nl_question must be a non-empty string/);
  });

  it('refuses an answer that is not a list of rows', () => {
    expect(() => parseCypherBench(corpusJson([caseJson({ answer_json: 'not json' })])))
      .toThrow(/answer_json is not JSON/);
    expect(() => parseCypherBench(corpusJson([caseJson({ answer_json: '{"rows":1}' })])))
      .toThrow(/answer_json must be a list of rows/);
    expect(() => parseCypherBench(corpusJson([caseJson({ answer_json: '[1,2]' })])))
      .toThrow(/answer_json\[0\] is not a row/);
    expect(() => parseCypherBench(corpusJson([caseJson({ answer_json: 42 })])))
      .toThrow(/answer_json must be a JSON string/);
  });

  it('refuses a corpus that is not a list, and one that is not JSON', () => {
    expect(() => parseCypherBench('{"cases":[]}')).toThrow(/must be a list of cases/);
    expect(() => parseCypherBench('{')).toThrow(/not JSON/);
    expect(() => parseCypherBench('[1]')).toThrow(CypherBenchParseError);
  });

  it('names the seven released graphs in the order the corpus publishes them', () => {
    expect(CYPHERBENCH_GRAPHS).toEqual([
      'movie', 'politics', 'fictional_character', 'geography', 'company', 'nba', 'flight_accident',
    ]);
  });
});

describe('casesForGraph', () => {
  const corpus = parseCypherBench(corpusJson([
    caseJson({ qid: 'a', graph: 'nba' }),
    caseJson({ qid: 'b', graph: 'movie' }),
    caseJson({ qid: 'c', graph: 'nba' }),
  ]));

  it('keeps corpus order inside a shard', () => {
    expect(casesForGraph(corpus, 'nba').map((item) => item.qid)).toEqual(['a', 'c']);
  });

  it('returns an empty shard for a graph the corpus does not carry', () => {
    expect(casesForGraph(corpus, 'company')).toEqual([]);
  });
});

describe('toCypherFixture', () => {
  const fixture = toCypherFixture({
    entities: [
      {
        eid: 'Team#1',
        label: 'Team',
        name: 'Lakers',
        description: 'a team',
        aliases: ['L.A. Lakers'],
        properties: { inception_year: 1947 },
      },
      { eid: 'Player#1', label: 'Player', name: 'Kareem' },
    ],
    relations: [
      { rid: 'r1', label: 'playsFor', subj_id: 'Player#1', obj_id: 'Team#1', properties: { start_year: 1975 } },
    ],
  });

  it('hoists the three columns a question actually reads', () => {
    expect(fixture.nodes[0]).toEqual({
      id: 'Team#1',
      labels: ['Team'],
      props: {
        id: 'Team#1',
        name: 'Lakers',
        description: 'a team',
        aliases: ['L.A. Lakers'],
        inception_year: 1947,
      },
    });
  });

  it('keeps an absent description and alias list addressable rather than undefined', () => {
    expect(fixture.nodes[1]?.props).toEqual({
      id: 'Player#1', name: 'Kareem', description: null, aliases: [],
    });
  });

  it('carries the relation id so a difference can be explained without the archive', () => {
    expect(fixture.edges).toEqual([
      { from: 'Player#1', to: 'Team#1', type: 'playsFor', props: { rid: 'r1', start_year: 1975 } },
    ]);
  });
});

describe('parseCypherBench — the fields a corpus can be missing', () => {
  it('refuses a case with no qid rather than indexing by undefined', () => {
    expect(() => parseCypherBench(corpusJson([caseJson({ qid: undefined })])))
      .toThrow(/qid must be a non-empty string/);
  });

  it('refuses a case that is not an object', () => {
    expect(() => parseCypherBench(corpusJson([['qid', 'nba'] as unknown as Record<string, unknown>])))
      .toThrow(/must be an object/);
  });
});

describe('readCypherFixture — the archive turned into a fixture as it is parsed', () => {
  it('produces the same fixture as toCypherFixture(readArchive) without an intermediate archive', () => {
    const archive = {
      schema: { name: 'nba' },
      entities: [
        { eid: 'Team#1', label: 'Team', name: 'Lakers', aliases: ['L.A.'], properties: { inception_year: 1947 } },
        { eid: 'Player#1', label: 'Player', name: 'Kareem' },
      ],
      relations: [{ rid: 'r1', label: 'playsFor', subj_id: 'Player#1', obj_id: 'Team#1', properties: { start_year: 1975 } }],
    };
    const dir = mkdtempSync(join(tmpdir(), 'cypher-fixture-'));
    const path = join(dir, 'kg.json');
    writeFileSync(path, JSON.stringify(archive));
    expect(readCypherFixture(path)).toEqual(toCypherFixture(archive));
  });
});
