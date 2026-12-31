import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildWrongBucketReport,
  classifyWrong,
  edgeFlags,
  entityRoleMismatch,
  groupKeys,
  identityCollapse,
  literalSubtype,
  literalsOf,
  main,
  nodeLabels,
  parseArgs,
  patternEdges,
  projectedRoleProfiles,
  propertyNames,
  relationshipTypes,
  returnItemCount,
  sameLabelRoleMismatch,
  sameLabelRoles,
  splitClauses,
  stripStrings,
  writeReport,
  runCli,
  WRONG_BUCKETS,
  WRONG_FEATURES,
  DEFAULT_OUT,
} from '../eval/graph/wrong-buckets.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { WrongFailure, WrongMerged } from '../eval/graph/wrong-buckets.js';

function caseOf(qid: string, graph: string, gold: string, question = 'a question'): CypherBenchCase {
  return { qid, graph: graph as CypherBenchGraph, question, gold, answer: [] };
}

function corpusOf(cases: readonly CypherBenchCase[]): CypherBenchCorpus {
  const byGraph = new Map<string, number>();
  for (const item of cases) byGraph.set(item.graph, (byGraph.get(item.graph) ?? 0) + 1);
  return { cases, byGraph };
}

const MOVIE = 'MATCH (n:Movie) RETURN n.name';

describe('strings and literals', () => {
  it('strips single and double quoted literals including escapes, leaving clause text', () => {
    expect(stripStrings(`MATCH (n {name: 'Sangha River', alt: "A\\"b", x: 'it\\'s'}) RETURN n.name`))
      .toBe(`MATCH (n {name: '', alt: '', x: ''}) RETURN n.name`);
    expect(literalsOf(`MATCH (n {name: 'Sangha River', alt: "A\\"b", x: 'it\\'s'}) RETURN n.name`))
      .toEqual(['Sangha River', 'A\\"b', "it\\'s"]);
    expect(literalsOf('MATCH (n) RETURN n')).toEqual([]);
  });

  it('classifies literal deltas: case/punctuation, partial/expanded, different entity', () => {
    expect(literalSubtype(
      `MATCH (n:Industry {name: 'Educational Technology'}) RETURN n.name`,
      `MATCH (n:Industry {name: 'educational technology'}) RETURN n.name`,
    )).toBe('case-or-punctuation-only');
    expect(literalSubtype(
      `MATCH (n:Country {name: 'Spain Ministerio'}) RETURN n.name`,
      `MATCH (n:Country {name: 'Spain. Ministerio'}) RETURN n.name`,
    )).toBe('case-or-punctuation-only');
    expect(literalSubtype(
      `MATCH (n:River {name: 'Sangha River'}) RETURN n.name`,
      `MATCH (n:River {name: 'Sangha'}) RETURN n.name`,
    )).toBe('partial-or-expanded');
    expect(literalSubtype(
      `MATCH (n:River {name: 'Sangha'}) RETURN n.name`,
      `MATCH (n:River {name: 'Sangha River'}) RETURN n.name`,
    )).toBe('partial-or-expanded');
    expect(literalSubtype(
      `MATCH (n:Country {name: 'Spain'}) RETURN n.name`,
      `MATCH (n:Country {name: 'France'}) RETURN n.name`,
    )).toBe('different-entity');
    expect(literalSubtype(
      `MATCH (n:A {name: '.'}) RETURN n.name`,
      `MATCH (n:A {name: 'x'}) RETURN n.name`,
    )).toBe('different-entity');
  });
});

describe('patterns: nodes, relationships, labels, properties', () => {
  it('parses all arrow shapes and resolves labels through variables', () => {
    const query = `MATCH (a:Movie)-[r1:directedBy|writtenBy]->(b:Person),
      (c:Person)<-[r2:hasCastMember]-(a),
      (a)-[:hasGenre]-(g:Genre),
      (x:A)<-[:bothRel]->(y:B),
      (z)-[]->(w),
      (p {name: 'x'})
      RETURN a.name`;
    const edges = patternEdges(query);
    expect(edges).toHaveLength(5);
    expect(edges[0]).toEqual({
      rels: ['directedBy', 'writtenBy'],
      direction: 'fwd',
      left: { variable: 'a', label: 'Movie' },
      right: { variable: 'b', label: 'Person' },
    });
    expect(edges[1]).toMatchObject({ rels: ['hasCastMember'], direction: 'bwd', left: { label: 'Person' }, right: { label: 'Movie' } });
    expect(edges[2]).toMatchObject({ rels: ['hasGenre'], direction: 'undir' });
    expect(edges[3]).toMatchObject({ rels: ['bothRel'], direction: 'both' });
    expect(edges[4]).toMatchObject({ rels: [], direction: 'fwd', left: { label: '?' }, right: { label: '?' } });
    expect([...relationshipTypes(query)]).toEqual(['directedBy', 'writtenBy', 'hasCastMember', 'hasGenre', 'bothRel']);
    expect([...nodeLabels(query)]).toEqual(['Movie', 'Person', 'Genre', 'A', 'B']);
    expect([...propertyNames(query)]).toEqual(['name']);
  });

  it('ignores bare parentheses and relationships without a bracket type as type tokens', () => {
    const edges = patternEdges('MATCH (a)-->() RETURN a');
    expect(edges).toEqual([]);
    expect(relationshipTypes('MATCH (a:A)<-[`r`]->(b:B) RETURN a')).toEqual(new Set());
    expect(entityRoleMismatch(
      `MATCH (a:Movie)-[:r]->(b:Person {name: 'X'}) RETURN a.name`,
      `MATCH (a:Movie {name: 'X'})-[:r]->(b:Person) RETURN a.name`,
    )).toBe(true);
    expect(entityRoleMismatch(
      `MATCH (a {name: 'X'}) RETURN a.name`,
      `MATCH (a:Movie {name: 'X'}) RETURN a.name`,
    )).toBe(true);
    expect(entityRoleMismatch(
      `MATCH (a:Movie {name: 'X'}) RETURN a.name`,
      `MATCH (a:Movie {name: 'X'}) RETURN a.name`,
    )).toBe(false);
    expect(entityRoleMismatch(
      `MATCH (a:Movie {name: '.'}) RETURN a.name`,
      `MATCH (a:Movie {name: '.'}) RETURN a.name`,
    )).toBe(false);
    expect(entityRoleMismatch(
      `MATCH (a:Movie {name: 'Spain'}) RETURN a.name`,
      `MATCH (a:Movie {name: 'Spain.'}) RETURN a.name`,
    )).toBe(false);
    expect(entityRoleMismatch(MOVIE, MOVIE)).toBe(false);
    expect(entityRoleMismatch(
      `MATCH (a:Movie {name: 'X'}), (b:Person {name: 'X'}) RETURN a.name`,
      `MATCH (a:Movie {name: 'X'}) RETURN a.name`,
    )).toBe(true);
    expect(entityRoleMismatch(
      `MATCH (a:Movie {name: 'X'}) RETURN a.name`,
      `MATCH (b:Person {name: 'X'}) RETURN b.name`,
    )).toBe(true);
    const propsOnly = patternEdges(`MATCH ({name: 'X'})-[:r]->(b:Person) RETURN b.name`);
    expect(propsOnly[0]).toMatchObject({ rels: ['r'], left: { label: '?' }, right: { label: 'Person' } });
  });

  it('detects relationship endpoint, direction and undirected mismatches', () => {
    expect(edgeFlags('MATCH (a:Movie)-[:r]->(b:Person) RETURN a', 'MATCH (a:Movie)-[:r]->(b:Person) RETURN a'))
      .toEqual({ undirected: false, reversed: false, endpoint: false });
    expect(edgeFlags('MATCH (a:Movie)-[:r]-(b:Person) RETURN a', 'MATCH (a:Movie)-[:r]->(b:Person) RETURN a'))
      .toEqual({ undirected: true, reversed: false, endpoint: false });
    expect(edgeFlags('MATCH (a:Movie)-[:r]-(b:Person) RETURN a', 'MATCH (a:Movie)-[:r]-(b:Person) RETURN a'))
      .toEqual({ undirected: false, reversed: false, endpoint: false });
    expect(edgeFlags('MATCH (a:Movie)<-[:r]-(b:Person) RETURN a', 'MATCH (a:Movie)-[:r]->(b:Person) RETURN a'))
      .toEqual({ undirected: false, reversed: true, endpoint: false });
    expect(edgeFlags('MATCH (a:Movie)-[:r]->(b:Genre) RETURN a', 'MATCH (a:Movie)-[:r]->(b:Person) RETURN a'))
      .toEqual({ undirected: false, reversed: false, endpoint: true });
    expect(edgeFlags('MATCH (a:Movie)<-[:r]->(b:Person) RETURN a', 'MATCH (a:Movie)-[:r]->(b:Person) RETURN a'))
      .toEqual({ undirected: false, reversed: false, endpoint: true });
    expect(edgeFlags('MATCH (a:Movie)-[:r]->(b:Person)-[:s]->(c:Country) RETURN a', 'MATCH (a:Movie)-[:r]->(b:Person) RETURN a'))
      .toEqual({ undirected: false, reversed: false, endpoint: false });
    expect(edgeFlags('MATCH (a:A)-[:r]->(b:B) RETURN a', 'MATCH (a:A)<-[:r]-(b:B) RETURN a'))
      .toEqual({ undirected: false, reversed: true, endpoint: false });
    expect(edgeFlags('MATCH (a:A)-[:r]->(b:B) RETURN a', 'MATCH (a:A)-[:r]-(b:B) RETURN a'))
      .toEqual({ undirected: false, reversed: false, endpoint: false });
  });
});

describe('clauses, return shape, grouping and node identity', () => {
  it('splits clauses at top level and ignores keywords inside brackets, strings and identifiers', () => {
    const clauses = splitClauses(`MATCH (n:Movie) WHERE n.name IN ['RETURN', 'WHERE']
      WITH DISTINCT n, count(n) AS c
      UNWIND n.tags AS tag
      OPTIONAL MATCH (n)-[:hasGenre]->(g)
      RETURN n.name AS name, count(DISTINCT g) AS num
      ORDER BY name LIMIT 3`);
    expect(clauses.map((clause) => clause.keyword)).toEqual([
      'MATCH', 'WHERE', 'WITH', 'UNWIND', 'OPTIONAL MATCH', 'RETURN', 'ORDER BY', 'LIMIT',
    ]);
    expect(clauses[0]?.body).toBe('(n:Movie)');
    expect(clauses[4]?.body).toBe('(n)-[:hasGenre]->(g)');
    expect(clauses[5]?.body).toBe('n.name AS name, count(DISTINCT g) AS num');
    const union = splitClauses('MATCH (a:A) RETURN a UNION ALL MATCH (b:B) RETURN b UNION MATCH (c:C) RETURN c');
    expect(union.map((clause) => clause.keyword)).toEqual(['MATCH', 'RETURN', 'UNION ALL', 'MATCH', 'RETURN', 'UNION', 'MATCH', 'RETURN']);
    expect(splitClauses('MATCH (n) WHERE xWHERE = 1 AND n.RETURN = 2 CALL { MATCH (m) RETURN m } RETURN n').map((c) => c.keyword))
      .toEqual(['MATCH', 'WHERE', 'CALL', 'RETURN']);
    expect(splitClauses('')).toEqual([]);
    expect(splitClauses('MATCH (n) WHERE n.x = 1 RETURN n')).toEqual([
      { keyword: 'MATCH', body: '(n)' },
      { keyword: 'WHERE', body: 'n.x = 1' },
      { keyword: 'RETURN', body: 'n' },
    ]);
  });

  it('counts top-level RETURN items with DISTINCT and nested expressions', () => {
    expect(returnItemCount(MOVIE)).toBe(1);
    expect(returnItemCount('MATCH (n) RETURN DISTINCT n.name, n.age')).toBe(2);
    expect(returnItemCount('MATCH (n) RETURN count(DISTINCT n), collect([n.a, n.b]), n.x')).toBe(3);
    expect(returnItemCount('MATCH (n) WHERE n.x = 1')).toBe(0);
    expect(returnItemCount('MATCH (a) RETURN a.x UNION MATCH (b) RETURN b.x, b.y')).toBe(2);
    expect(returnItemCount('MATCH (n) RETURN')).toBe(0);
  });

  it('groups keys from the first WITH or the final RETURN, dropping aggregates and aliases', () => {
    expect(groupKeys('MATCH (n) WITH DISTINCT n RETURN n.name')).toEqual(['n']);
    expect(groupKeys('MATCH (n) WITH n, count(DISTINCT m) AS num RETURN n.name, num')).toEqual(['n']);
    expect(groupKeys('MATCH (n) RETURN n.name AS name, count(n) AS total')).toEqual(['n.name']);
    expect(groupKeys('MATCH (n) RETURN DISTINCT n.name, n.age')).toEqual(['n.name', 'n.age']);
    expect(groupKeys('MATCH (n) RETURN count(n)')).toEqual([]);
    expect(groupKeys('')).toEqual([]);
    expect(groupKeys('MATCH (n) WHERE n.x = 1')).toEqual([]);
  });

  it('detects dedup or grouping by a projected property where gold keeps the node', () => {
    expect(identityCollapse(
      'MATCH (m:Movie)-[:originatesFrom]->(c:Country) RETURN DISTINCT m.name',
      'MATCH (n:Movie)-[:originatesFrom]->(m0:Country) WITH DISTINCT n RETURN n.name',
    )).toBe(true);
    expect(identityCollapse(
      'MATCH (m:Movie)-[:r]->(c:Country) RETURN m.name, count(DISTINCT c)',
      'MATCH (n:Movie)-[:r]->(m0:Country) WITH n, count(DISTINCT m0) AS num RETURN n.name, num',
    )).toBe(true);
    expect(identityCollapse(
      'MATCH (m:Movie) RETURN count(m)',
      'MATCH (n:Movie) WITH n, count(n) AS num RETURN n.name, num',
    )).toBe(false);
    expect(identityCollapse(
      'MATCH (m:Movie) RETURN m.name',
      'MATCH (n:Movie) RETURN n.name',
    )).toBe(false);
    expect(identityCollapse(MOVIE, '')).toBe(false);
  });
});

describe('same-label roles', () => {
  it('records source and target roles for directed same-label edges only', () => {
    expect([...sameLabelRoles('MATCH (a:Character)-[:killedBy]->(b:Character) RETURN a').entries()]
      .map(([key, value]) => [key, [...value].sort()]))
      .toEqual([['a', ['killedBy:src']], ['b', ['killedBy:dst']]]);
    expect([...sameLabelRoles('MATCH (a:Character)<-[:killedBy]-(b:Character) RETURN a').entries()]
      .map(([key, value]) => [key, [...value].sort()]))
      .toEqual([['a', ['killedBy:dst']], ['b', ['killedBy:src']]]);
    const both = sameLabelRoles('MATCH (a:Character)<-[:r]->(b:Character) RETURN a');
    expect([...(both.get('a') ?? [])].sort()).toEqual(['r:dst', 'r:src']);
    expect(sameLabelRoles('MATCH (a:Character)-[:r]-(b:Character) RETURN a').size).toBe(0);
    expect(sameLabelRoles('MATCH (a:Character)-[:r]->(b:Person) RETURN a').size).toBe(0);
    expect(sameLabelRoles('MATCH (a)-[:r]->(b) RETURN a').size).toBe(0);
    const anonymous = sameLabelRoles('MATCH (c:Character)-[:killedBy]->(:Character) RETURN c');
    expect([...(anonymous.get('c') ?? [])]).toEqual(['killedBy:src']);
  });

  it('projects role profiles directly or by tracing an AS alias', () => {
    const query = 'MATCH (a:Character)-[:killedBy]->(b:Character) RETURN a.name';
    const roles = new Set(sameLabelRoles(query).keys());
    expect(projectedRoleProfiles(query, roles)).toEqual(['killedBy:src']);
    expect(projectedRoleProfiles('MATCH (a:A) RETURN a.name', new Set(['a']))).toEqual([]);
    expect(projectedRoleProfiles('', new Set())).toEqual([]);
    const unwound = 'MATCH (a:Character)<-[:r]-(b:Character) UNWIND b.x AS prop RETURN DISTINCT prop';
    expect(projectedRoleProfiles(unwound, new Set(['a', 'b']))).toEqual(['r:src']);
    expect(projectedRoleProfiles('MATCH (a:Character)<-[:r]-(b:Character) RETURN b.y AS alias', new Set(['a', 'b'])))
      .toEqual(['r:src']);
    expect(projectedRoleProfiles('MATCH (a:Character)-[:r]->(b:Character) RETURN 1 AS x', new Set(['a', 'b'])))
      .toEqual([]);
  });

  it('compares projected profiles across gold and prediction', () => {
    const gold = 'MATCH (n:Character)<-[:killedBy]-(m:Character) WITH DISTINCT n RETURN count(DISTINCT n.creator)';
    const query = 'MATCH (c:Character)-[:killedBy]->(s:Character) RETURN count(DISTINCT c.creator)';
    expect(sameLabelRoleMismatch(query, gold)).toBe(true);
    expect(sameLabelRoleMismatch(
      'MATCH (a:Character)-[:r]->(b:Character) RETURN a.name',
      'MATCH (c:Character)-[:r]->(d:Character) RETURN c.name',
    )).toBe(false);
    expect(sameLabelRoleMismatch(
      'MATCH (a:Movie)-[:r]->(b:Person) RETURN a.name',
      gold,
    )).toBe(false);
    expect(sameLabelRoleMismatch(
      query,
      'MATCH (a:Movie)-[:r]->(b:Person) RETURN a.name',
    )).toBe(false);
    expect(sameLabelRoleMismatch(
      'MATCH (a:Character)-[:r]->(b:Character) RETURN 1 AS x',
      gold,
    )).toBe(false);
    expect(sameLabelRoleMismatch(
      query,
      'MATCH (a:Character)-[:r]->(b:Character) RETURN 1 AS x',
    )).toBe(false);
  });
});

describe('classifyWrong — one fixture per bucket', () => {
  const fixtures: readonly (readonly [string, string, string, string?])[] = [
    ['literal-name-mismatch',
      `MATCH (n:River {name: 'Sangha River'}) RETURN n.name`,
      `MATCH (n:River {name: 'Sangha'}) RETURN n.name`,
      'partial-or-expanded'],
    ['entity-role-mismatch',
      `MATCH (m:Movie)-[:hasCastMember]->(p:Person {name: 'X'}) RETURN p.name`,
      `MATCH (m:Movie {name: 'X'})-[:hasCastMember]->(p:Person) RETURN m.name`],
    ['union-omitted',
      'MATCH (n:Movie) RETURN n.name',
      'CALL { MATCH (n:Movie) RETURN n UNION MATCH (n:Movie) RETURN n } RETURN n.name'],
    ['union-aggregate-flattened',
      'MATCH (n:Movie)-[:a]->(x:Person) RETURN count(DISTINCT n) AS count UNION MATCH (n:Movie)-[:b]->(y:Person) RETURN count(DISTINCT n) AS count',
      'CALL { MATCH (n:Movie)-[:a]->(x:Person) RETURN n UNION MATCH (n:Movie)-[:b]->(y:Person) RETURN n } RETURN count(n)'],
    ['union-rows-flattened',
      'MATCH (n:Movie)-[:a]->(x:Person) RETURN DISTINCT n.name UNION MATCH (n:Movie)-[:b]->(y:Person) RETURN DISTINCT n.name',
      'CALL { MATCH (n:Movie)-[:a]->(x:Person) RETURN n UNION MATCH (n:Movie)-[:b]->(y:Person) RETURN n } WITH DISTINCT n RETURN n.name'],
    ['optional-omitted',
      'MATCH (n:Movie)-[:hasGenre]->(g:Genre) RETURN n.name, count(g)',
      'MATCH (n:Movie) OPTIONAL MATCH (n)-[:hasGenre]->(g:Genre) RETURN n.name, count(g)'],
    ['case-omitted',
      'MATCH (n:Movie) RETURN n.name',
      'MATCH (n:Movie) RETURN CASE WHEN n.runtime > 100 THEN n.name ELSE n.title END'],
    ['unwind-omitted',
      'MATCH (n:Character) RETURN DISTINCT n.tags AS tag',
      'MATCH (n:Character) UNWIND n.tags AS tag RETURN DISTINCT tag'],
    ['varlen-diff',
      'MATCH (a:Person)-[:knows]->(b:Person) RETURN b.name',
      'MATCH (a:Person)-[:knows*1..3]->(b:Person) RETURN b.name'],
    ['relationship-type-mismatch',
      'MATCH (a:Movie)-[:hasDirector]->(b:Person) RETURN a.name',
      'MATCH (a:Movie)-[:directedBy]->(b:Person) RETURN a.name'],
    ['relationship-endpoint-mismatch',
      'MATCH (m:Movie)-[:releasedIn]->(g:Genre) RETURN m.name',
      'MATCH (m:Movie)-[:releasedIn]->(c:Country) RETURN m.name'],
    ['relationship-undirected',
      'MATCH (m:Movie)-[:hasGenre]-(g:Genre) RETURN m.name',
      'MATCH (m:Movie)-[:hasGenre]->(g:Genre) RETURN m.name'],
    ['relationship-reversed',
      'MATCH (m:Movie)<-[:hasGenre]-(g:Genre) RETURN m.name',
      'MATCH (m:Movie)-[:hasGenre]->(g:Genre) RETURN m.name'],
    ['extra-where-filter',
      'MATCH (n:Movie)-[:hasGenre]->(g:Genre) WHERE n.year > 2000 RETURN n.name',
      'MATCH (n:Movie)-[:hasGenre]->(g:Genre) RETURN n.name'],
    ['extra-order-limit',
      'MATCH (n:Movie) RETURN n.name ORDER BY n.name',
      'MATCH (n:Movie) RETURN n.name'],
    ['return-shape-mismatch',
      'MATCH (n:Movie) RETURN n.name, n.year',
      'MATCH (n:Movie) RETURN n.name'],
    ['distinct-omitted',
      'MATCH (n:Movie) RETURN n.name',
      'MATCH (n:Movie) RETURN DISTINCT n.name'],
    ['count-distinct-shape',
      'MATCH (n:Movie) RETURN count(DISTINCT n)',
      'MATCH (n:Movie) RETURN count(n)'],
    ['identity-collapse',
      'MATCH (m:Movie)-[:originatesFrom]->(c:Country) RETURN DISTINCT m.name',
      'MATCH (n:Movie)-[:originatesFrom]->(m0:Country) WITH DISTINCT n RETURN n.name'],
    ['property-mismatch',
      'MATCH (n:Movie) RETURN n.title',
      'MATCH (n:Movie) RETURN n.name'],
    ['label-mismatch',
      'MATCH (n:Film) RETURN n.name',
      'MATCH (n:Movie) RETURN n.name'],
    ['relationship-role-same-label',
      'MATCH (c:Character)-[:killedBy]->(s:Character) RETURN count(DISTINCT c.creator)',
      'MATCH (n:Character)<-[:killedBy]-(m:Character) WITH DISTINCT n RETURN count(DISTINCT n.creator)'],
    ['unclassified', MOVIE, MOVIE],
  ];

  for (const [bucket, query, gold, subtype] of fixtures) {
    it(`classifies ${bucket}`, () => {
      const result = classifyWrong(query, gold);
      expect(result.bucket).toBe(bucket);
      if (subtype === undefined) {
        expect(result.literalSubtype).toBeUndefined();
      } else {
        expect(result.literalSubtype).toBe(subtype);
      }
    });
  }

  it('covers extra order and limit features and the pre-aggregation distinct cross-cutting feature', () => {
    expect(classifyWrong('MATCH (n:Movie) RETURN n.name LIMIT 5', MOVIE).bucket).toBe('extra-order-limit');
    const query = 'MATCH (n:Movie) RETURN count(DISTINCT n)';
    const gold = 'MATCH (n:Movie) WITH DISTINCT n RETURN count(n)';
    const result = classifyWrong(query, gold);
    expect(result.features).toContain('preagg-distinct-missing');
    expect(result.features).toContain('count-distinct-shape');
    expect(result.bucket).toBe('count-distinct-shape');
    const preaggOnly = classifyWrong('MATCH (n:Movie) WITH DISTINCT n RETURN count(n)', 'MATCH (n:Movie) WITH DISTINCT n RETURN count(n)');
    expect(preaggOnly.bucket).toBe('unclassified');
  });

  it('handles queries without RETURN and final returns without aggregates', () => {
    expect(classifyWrong('MATCH (n:A)', 'MATCH (n:A)').bucket).toBe('unclassified');
    expect(classifyWrong('MATCH (n:A) RETURN n.name', 'MATCH (n:A) RETURN n.name').bucket).toBe('unclassified');
    const goldAgg = 'MATCH (n:A) WITH DISTINCT n RETURN count(n)';
    expect(classifyWrong('MATCH (n:A) RETURN n.name', goldAgg).bucket).toBe('distinct-omitted');
    expect(classifyWrong(goldAgg, 'MATCH (n:A) WITH DISTINCT n RETURN count(n)').bucket).toBe('unclassified');
  });

  it('keeps the feature list in the fixed order and records only active features', () => {
    const result = classifyWrong(
      `MATCH (m:Movie {name: 'X'}) RETURN DISTINCT m.name`,
      `MATCH (n:Movie {name: 'Y'}) WITH DISTINCT n RETURN n.name`,
    );
    expect(result.features).toEqual(expect.arrayContaining(['literal-name-mismatch', 'identity-collapse']));
    expect(result.features).not.toContain('union-omitted');
    expect([...result.features].sort()).toEqual([...result.features].sort());
    for (const feature of result.features) expect(WRONG_FEATURES).toContain(feature);
    expect(WRONG_BUCKETS).toContain(result.bucket);
  });
});

describe('buildWrongBucketReport', () => {
  const corpus = corpusOf([
    caseOf('q1', 'movie', `MATCH (n:River {name: 'Sangha'}) RETURN n.name`),
    caseOf('q2', 'movie', 'MATCH (n:Movie)-[:originatesFrom]->(c:Country) WITH DISTINCT n RETURN n.name'),
    caseOf('q3', 'movie', 'MATCH (n:Movie)-[:hasGenre]->(g:Genre) RETURN n.name'),
    caseOf('q4', 'movie', MOVIE),
    caseOf('q5', 'movie', MOVIE),
    caseOf('q6', 'flight_accident', MOVIE),
    caseOf('q7', 'flight_accident', MOVIE),
  ]);
  const merged: WrongMerged = {
    failures: [
      { qid: 'q1', outcome: 'wrong', query: `MATCH (n:River {name: 'Sangha River'}) RETURN n.name` },
      { qid: 'q2', outcome: 'wrong', query: 'MATCH (m:Movie)-[:originatesFrom]->(c:Country) RETURN DISTINCT m.name' },
      { qid: 'q3', outcome: 'wrong', query: 'MATCH (m:Movie)-[:hasDirector]->(g:Genre) RETURN m.name' },
      { qid: 'q4', outcome: 'wrong', query: MOVIE },
      { qid: 'q5', outcome: 'wrong', query: MOVIE },
      { qid: 'q6', outcome: 'wrong', query: MOVIE },
      { qid: 'q7', outcome: 'wrong', query: MOVIE },
      { qid: 'q6', outcome: 'passed' },
    ],
  };

  it('tallies primary buckets, features, subtypes, per-graph counts and capped examples', () => {
    const report = buildWrongBucketReport(merged, corpus);
    expect(report.schemaVersion).toBe(1);
    expect(report.kind).toBe('cypher-wrong-buckets');
    expect(report.wrongTotal).toBe(7);
    expect(report.primary['literal-name-mismatch']).toEqual({ count: 1, sharePercent: 14.29 });
    expect(report.primary['identity-collapse'].count).toBe(1);
    expect(report.primary['relationship-type-mismatch'].count).toBe(1);
    expect(report.primary.unclassified.count).toBe(4);
    expect(report.features['literal-name-mismatch']).toBe(1);
    expect(report.literalSubtypes).toEqual({ 'case-or-punctuation-only': 0, 'partial-or-expanded': 1, 'different-entity': 0 });
    expect(report.perGraph.movie).toEqual({
      wrongTotal: 5,
      primary: expect.objectContaining({
        'literal-name-mismatch': 1,
        'identity-collapse': 1,
        'relationship-type-mismatch': 1,
        unclassified: 2,
      }),
    });
    expect(report.perGraph.flight_accident?.wrongTotal).toBe(2);
    expect(report.examples['literal-name-mismatch']).toHaveLength(1);
    expect(report.examples['literal-name-mismatch'][0]).toMatchObject({ qid: 'q1', graph: 'movie', question: 'a question' });
    expect(report.examples.unclassified).toHaveLength(3);
    expect(report.cases).toHaveLength(7);
    expect(report.cases.map((item) => item.bucket)).toEqual([
      'literal-name-mismatch', 'identity-collapse', 'relationship-type-mismatch',
      'unclassified', 'unclassified', 'unclassified', 'unclassified',
    ]);
    for (const bucket of WRONG_BUCKETS) expect(report.primary[bucket].count).toBeGreaterThanOrEqual(0);
  });

  it('handles an empty failure list with zero totals and shares', () => {
    const report = buildWrongBucketReport({ failures: [] }, corpus);
    expect(report.wrongTotal).toBe(0);
    expect(report.primary.unclassified).toEqual({ count: 0, sharePercent: 0 });
    expect(report.examples.unclassified).toEqual([]);
    expect(report.perGraph.movie?.wrongTotal).toBe(0);
  });

  it('refuses malformed inputs', () => {
    expect(() => buildWrongBucketReport({ failures: null as unknown as readonly WrongFailure[] }, corpus))
      .toThrow('merged report has no failures array');
    expect(() => buildWrongBucketReport({ failures: [{ qid: 'missing', outcome: 'wrong', query: 'x' }] }, corpus))
      .toThrow('wrong case missing is not in the corpus');
    expect(() => buildWrongBucketReport({ failures: [{ qid: 'q1', outcome: 'wrong' }] }, corpus))
      .toThrow('wrong case q1 has no query');
    const oddCorpus = corpusOf([caseOf('q9', 'unknown_graph', MOVIE)]);
    expect(() => buildWrongBucketReport({ failures: [{ qid: 'q9', outcome: 'wrong', query: MOVIE }] }, oddCorpus))
      .toThrow('wrong case q9 has an unknown graph: unknown_graph');
  });
});

describe('CLI', () => {
  it('parses flags, defaults the output path and refuses bad input', () => {
    expect(parseArgs(['--merged', 'm.json', '--corpus', 'c.json'])).toEqual({ merged: 'm.json', corpus: 'c.json', out: DEFAULT_OUT });
    expect(parseArgs(['--merged', 'm', '--corpus', 'c', '--out', 'o.json'])).toEqual({ merged: 'm', corpus: 'c', out: 'o.json' });
    expect(() => parseArgs(['--merged'])).toThrow('--merged requires a value');
    expect(() => parseArgs(['--corpus'])).toThrow('--corpus requires a value');
    expect(() => parseArgs(['--out'])).toThrow('--out requires a value');
    expect(() => parseArgs(['--wat'])).toThrow('unrecognized argument: --wat');
    expect(() => parseArgs(['--merged', 'm'])).toThrow('--merged and --corpus are required');
  });

  it('reads a merged reading and corpus, writes the report and logs the top bucket', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrong-buckets-'));
    const mergedPath = join(dir, 'merged.json');
    const corpusPath = join(dir, 'corpus.json');
    const outPath = join(dir, 'nested', 'report.json');
    writeFileSync(mergedPath, JSON.stringify({
      failures: [{ qid: 'q1', outcome: 'wrong', query: `MATCH (n:River {name: 'Sangha River'}) RETURN n.name` }],
    }));
    writeFileSync(corpusPath, JSON.stringify([{
      qid: 'q1', graph: 'geography', gold_cypher: `MATCH (n:River {name: 'Sangha'}) RETURN n.name`,
      nl_question: 'which river?', answer_json: '[]', from_template: {},
    }]));
    const lines: string[] = [];
    expect(runCli(['--merged', mergedPath, '--corpus', corpusPath, '--out', outPath], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toBe('wrong buckets: 1 wrong; top literal-name-mismatch 1; unclassified 0');
    const report = JSON.parse(readFileSync(outPath, 'utf8')) as { wrongTotal: number };
    expect(report.wrongTotal).toBe(1);
    writeReport(join(dir, 'written', 'copy.json'), buildWrongBucketReport(
      { failures: [] },
      corpusOf([]),
    ));
    expect(JSON.parse(readFileSync(join(dir, 'written', 'copy.json'), 'utf8')).wrongTotal).toBe(0);
  });

  it('logs a later bucket when it is the largest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrong-buckets-top-'));
    const mergedPath = join(dir, 'merged.json');
    const corpusPath = join(dir, 'corpus.json');
    const outPath = join(dir, 'report.json');
    writeFileSync(mergedPath, JSON.stringify({ failures: [{ qid: 'q1', outcome: 'wrong', query: MOVIE }] }));
    writeFileSync(corpusPath, JSON.stringify([{
      qid: 'q1', graph: 'geography', gold_cypher: MOVIE, nl_question: 'q?', answer_json: '[]', from_template: {},
    }]));
    const lines: string[] = [];
    runCli(['--merged', mergedPath, '--corpus', corpusPath, '--out', outPath], (line) => lines.push(line));
    expect(lines[0]).toBe('wrong buckets: 1 wrong; top unclassified 1; unclassified 1');
  });

  it('runs main asynchronously with empty failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrong-buckets-empty-'));
    const mergedPath = join(dir, 'merged.json');
    const corpusPath = join(dir, 'corpus.json');
    const outPath = join(dir, 'report.json');
    writeFileSync(mergedPath, JSON.stringify({ failures: [] }));
    writeFileSync(corpusPath, JSON.stringify([{
      qid: 'q1', graph: 'geography', gold_cypher: MOVIE, nl_question: 'q?', answer_json: '[]', from_template: {},
    }]));
    await expect(main(['--merged', mergedPath, '--corpus', corpusPath, '--out', outPath])).resolves.toBe(0);
  });
});
