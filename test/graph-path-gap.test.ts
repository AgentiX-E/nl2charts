/**
 * The Text2Cypher path-gap inventory: relationship hops in the released corpus, schema two-hop
 * paths, endpoint audit and the CLI.
 *
 * The fixture schema is a three-label chain (Actor -> Movie -> Studio) plus a branching edge, and
 * the corpus has 0-, 1- and 2-relationship questions so every hop bucket and the same-type path
 * rule are exercised.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PATH_BLOCK_HEADING,
  analysisOf,
  auditEndpoints,
  coveredByTypes,
  describePathGap,
  main,
  parsePathArgs,
  pathText,
  readSchemas,
  relationshipRefs,
  renderPathBlock,
  runPathGap,
  PATH_CAP,
  twoHopPaths,
} from '../eval/graph/path-gap.js';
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

const schema = (): GraphSchema => graphSchemaOfBench(BENCH);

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
    graph: 'movie',
    question: 'no schema',
    gold: 'MATCH (n:X)<-[r0:LEFT]-(m0:Y) RETURN m0.n',
    answer: [],
  },
];

describe('relationshipRefs and path extraction', () => {
  it('reads directed and undirected relationship types in query order', () => {
    expect(relationshipRefs('MATCH (a)-[r0:ACTED_IN]->(b)<-[r1:PRODUCED_BY]-(c)-[r2:KNOWS]-(d)')).toEqual([
      'ACTED_IN', 'PRODUCED_BY', 'KNOWS',
    ]);
    expect(relationshipRefs('MATCH (n:Actor)-[r:ACTS_WITH]->(m)')).toEqual(['ACTS_WITH']);
    expect(relationshipRefs('MATCH (n:Actor) RETURN n.name')).toEqual([]);
  });

  it('derives directed two-hop paths from relationshipEnds and renders them', () => {
    const paths = twoHopPaths(schema());
    expect(paths.map((p) => p.key)).toEqual([
      'Actor|ACTED_IN|Movie|PRODUCED_BY|Studio',
      'Actor|DIRECTED|Movie|PRODUCED_BY|Studio',
    ]);
    expect(pathText(paths[0] as (typeof paths)[number])).toBe('(:Actor)-[:ACTED_IN]->(:Movie)-[:PRODUCED_BY]->(:Studio)');
    expect(renderPathBlock(schema())).toContain(PATH_BLOCK_HEADING);
    expect(renderPathBlock(schema())).toContain('(:Actor)-[:ACTED_IN]->(:Movie)-[:PRODUCED_BY]->(:Studio)');
    expect(twoHopPaths({ name: 'empty', labels: [], relationshipTypes: [], properties: [] })).toEqual([]);
    expect(renderPathBlock({ name: 'empty', labels: [], relationshipTypes: [], properties: [] })).toBe('');
    expect(twoHopPaths(schema(), 1)).toHaveLength(1);
    expect(renderPathBlock(schema(), 1).split('\n')).toHaveLength(2);
    const duplicate: GraphSchema = {
      name: 'dup',
      labels: ['A', 'B', 'C'],
      relationshipTypes: ['R', 'S'],
      properties: [],
      relationshipEnds: [
        { type: 'R', from: 'A', to: 'B' },
        { type: 'R', from: 'A', to: 'B' },
        { type: 'S', from: 'B', to: 'C' },
      ],
    };
    expect(twoHopPaths(duplicate)).toHaveLength(1);
  });

  it('matches a two-hop question only when both types occur at distinct positions', () => {
    const paths = twoHopPaths(schema());
    expect(coveredByTypes(['ACTED_IN', 'PRODUCED_BY'], paths)).toBe(true);
    expect(coveredByTypes(['PRODUCED_BY', 'ACTED_IN'], paths)).toBe(true);
    expect(coveredByTypes(['ACTED_IN'], paths)).toBe(false);
    expect(coveredByTypes(['ACTED_IN', 'DIRECTED'], paths)).toBe(false);
    const loop = { from: 'A', first: 'R', mid: 'B', second: 'R', to: 'C', key: 'k' };
    expect(coveredByTypes(['R'], [loop])).toBe(false);
    expect(coveredByTypes(['R', 'R'], [loop])).toBe(true);
    expect(coveredByTypes(['R', 'S'], [loop])).toBe(false);
  });

  it('audits that every declared relationship endpoint is already in schemaDdl', () => {
    expect(auditEndpoints(schema())).toEqual({ endpoints: 3, inDdl: 3, alreadyRendered: true });
    const bare: GraphSchema = { name: 'bare', labels: ['A'], relationshipTypes: [], properties: [] };
    expect(auditEndpoints(bare)).toEqual({ endpoints: 0, inDdl: 0, alreadyRendered: true });
    const undeclared: GraphSchema = {
      name: 'bad',
      labels: ['A', 'B'],
      relationshipTypes: [],
      properties: [],
      relationshipEnds: [{ type: 'NOPE', from: 'A', to: 'B' }],
    };
    expect(auditEndpoints(undeclared)).toEqual({ endpoints: 1, inDdl: 0, alreadyRendered: false });
  });
});

describe('analysisOf', () => {
  it('counts hops, multi-hop share by graph, schema paths and coverage', () => {
    const report = analysisOf({ cases: CASES, schemas: new Map([['nba', schema()]]) });
    expect(report.questions).toBe(4);
    expect(report.graphs).toEqual({ nba: 3, movie: 1 });
    expect(report.hops).toEqual({ '0': 1, '1': 2, '2': 1, '3+': 0 });
    expect(report.multiHop).toEqual({
      questions: 1,
      sharePct: 25,
      byGraph: { nba: 1 },
    });
    expect(report.distinctRelationTypes).toBe(3);
    expect(report.schemas).toMatchObject({
      graphs: 1,
      graphsWithPaths: 1,
      totalPaths: 2,
      coveredQuestions: 1,
      coveredMultiHopQuestions: 1,
      endpoints: 3,
      endpointsInDdl: 3,
      alreadyRendered: true,
    });
    expect(report.schemas.maxGraphChars).toBeGreaterThan(0);
    expect(report.schemas.maxDdlRatio).toBeGreaterThan(0);
    expect(describePathGap(report)).toHaveLength(3);
  });

  it('counts a three-relationship query and reports missing endpoint lines', () => {
    const undeclared: GraphSchema = {
      name: 'nba',
      labels: ['A', 'B'],
      relationshipTypes: [],
      properties: [],
      relationshipEnds: [{ type: 'NOPE', from: 'A', to: 'B' }],
    };
    const deep: CypherBenchCase = {
      qid: 'q9',
      graph: 'nba',
      question: 'three hops',
      gold: 'MATCH (a)-[r0:R]->(b)-[r1:S]->(c)-[r2:T]->(d) RETURN a',
      answer: [],
    };
    const report = analysisOf({ cases: [...CASES.slice(0, 1), deep], schemas: new Map([['nba', undeclared]]) });
    expect(report.hops['3+']).toBe(1);
    expect(report.schemas.alreadyRendered).toBe(false);
    expect(describePathGap(report).join('\n')).toContain('missing endpoint lines');
  });

  it('caps the described paths of a wide schema while counting every path', () => {
    const wide: GraphSchema = {
      name: 'nba',
      labels: ['A', 'B'],
      relationshipTypes: ['P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W'],
      properties: [],
      relationshipEnds: [
        { type: 'P', from: 'A', to: 'B' },
        { type: 'Q', from: 'A', to: 'B' },
        { type: 'R', from: 'B', to: 'A' },
        { type: 'S', from: 'B', to: 'A' },
        { type: 'T', from: 'A', to: 'B' },
        { type: 'U', from: 'B', to: 'A' },
        { type: 'V', from: 'A', to: 'B' },
        { type: 'W', from: 'B', to: 'A' },
      ],
    };
    const report = analysisOf({ cases: CASES.slice(0, 1), schemas: new Map([['nba', wide]]) });
    expect(report.schemas.totalPaths).toBe(32);
    expect(report.schemas.cappedTotalPaths).toBe(PATH_CAP);
    expect(renderPathBlock(wide).split('\n')).toHaveLength(PATH_CAP + 1);
  });

  it('handles a schema with no path and an empty corpus without dividing by zero', () => {
    const flat: GraphSchema = {
      name: 'nba',
      labels: ['A'],
      relationshipTypes: ['R'],
      properties: [],
      relationshipEnds: [{ type: 'R', from: 'A', to: 'A' }],
    };
    const report = analysisOf({ cases: CASES.slice(0, 2), schemas: new Map([['nba', flat]]) });
    expect(report.schemas.graphsWithPaths).toBe(1);
    expect(report.schemas.coveredQuestions).toBe(0);
    const empty = analysisOf({ cases: [], schemas: new Map() });
    expect(empty.multiHop.sharePct).toBe(0);
    expect(empty.schemas.meanCharsPerQuestion).toBe(0);
    expect(describePathGap(empty)).toHaveLength(3);
  });
});

describe('the CLI', () => {
  function fixture(): { dir: string; corpus: string; schemaDir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'cypher-path-'));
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
    return { dir, corpus, schemaDir };
  }

  it('parses defaults and overrides and refuses malformed flags', () => {
    expect(parsePathArgs([])).not.toHaveProperty('out');
    expect(parsePathArgs(['--corpus', 'c', '--schema-dir', 's', '--out', 'o'])).toEqual({
      corpus: 'c', schemaDir: 's', out: 'o',
    });
    expect(() => parsePathArgs(['nope'])).toThrow(/unexpected argument/);
    expect(() => parsePathArgs(['--bogus', 'x'])).toThrow(/unknown flag/);
    expect(() => parsePathArgs(['--out'])).toThrow(/needs a value/);
    expect(() => parsePathArgs(['--out', '--corpus'])).toThrow(/needs a value/);
  });

  it('reads a corpus and partial schema directory, writes JSON and logs three lines', () => {
    const f = fixture();
    const out = join(f.dir, 'out', 'path.json');
    const lines: string[] = [];
    const code = main(
      ['--corpus', f.corpus, '--schema-dir', f.schemaDir, '--out', out],
      { log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    expect(lines).toHaveLength(3);
    const report = runPathGap({ corpus: f.corpus, schemaDir: f.schemaDir });
    expect(report.questions).toBe(4);
    expect(report.schemas.graphs).toBe(1);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ questions: 4 });
  });

  it('uses console.log when no logger is supplied', () => {
    const f = fixture();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main(['--corpus', f.corpus, '--schema-dir', f.schemaDir])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips a missing schema and surfaces a schema directory that is not a directory', () => {
    const f = fixture();
    expect(readSchemas(f.schemaDir, ['nba', 'missing']).size).toBe(1);
    const file = join(f.dir, 'not-a-dir');
    writeFileSync(file, 'x');
    expect(() => readSchemas(file, ['nba'])).toThrow();
  });
});
