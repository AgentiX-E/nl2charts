import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BASELINE_PASSED,
  DEFAULT_OUT,
  KIND,
  MECHANISM_ID,
  MERGED_KIND,
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  SHAPE_RULES,
  TARGET_BY_GRAPH,
  TOTAL,
  ShapeRepairError,
  collectShapeCandidates,
  collectShapeRewrites,
  COMPOSED_STAGES,
  rewriteUnwindListProjection,
  main,
  mergeShapeReports,
  parseArgs,
  returnProjection,
  rewriteCountNode,
  rewriteDistinctNodeWrap,
  rewriteOptionalMatch,
  rewritePredicateRelaxation,
  rewriteReturnCaseTrim,
  rewriteReturnFirstColumnTrim,
  ruleStatsOf,
  runCli,
  runShapeRepairGraph,
  selectShapeTargets,
  splitConjuncts,
} from '../eval/graph/shape-repair.js';
import type {
  ShapeGraphReport,
  ShapeRepairCase,
  ShapeSources,
} from '../eval/graph/shape-repair.js';
import type { ProtocolMerged } from '../eval/graph/union-repair.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { EngineRows, Runner } from '../eval/graph/fidelity.js';

const CYPHER_GRAPHS: readonly CypherBenchGraph[] = [
  'movie',
  'politics',
  'fictional_character',
  'geography',
  'company',
  'nba',
  'flight_accident',
];

function caseOf(
  qid: string,
  graph: CypherBenchGraph,
  gold: string,
  answer: readonly (readonly unknown[])[] = [],
): CypherBenchCase {
  return { qid, graph, question: 'q', gold, answer };
}

function corpusOf(cases: readonly CypherBenchCase[]): CypherBenchCorpus {
  const byGraph = new Map<string, number>();
  for (const item of cases) byGraph.set(item.graph, (byGraph.get(item.graph) ?? 0) + 1);
  return { cases, byGraph };
}

const FILLER = "MATCH (x:Zed) WHERE x.name = 'keep' RETURN 1";

const Q_COUNT = 'MATCH (a:Alpha) RETURN count(DISTINCT a.name)';
const R_COUNT = 'MATCH (a:Alpha) WITH DISTINCT a RETURN count(DISTINCT a)';
const Q_PRED = "MATCH (a:Beta)-[:R]->(b:Beta) WHERE a <> b AND b.name <> 'x' RETURN a.name, b.name";
const R_PRED = 'MATCH (a:Beta)-[:R]->(b:Beta) RETURN a.name, b.name';
const Q_OPT = 'MATCH (a:Gamma)-[:R]->(b:Gamma) MATCH (a)-[:S]->(c:Gamma) RETURN a.name, count(DISTINCT c)';
const Q_DISTINCT = 'MATCH (d:Delta)-[:R]->(e:Delta) RETURN DISTINCT d.name, d.value';
const Q_CASE = "MATCH (p:Person {name: 'A'}), (q:Person {name: 'B'}) RETURN p.name, p.age, q.name, q.age, CASE WHEN p.age > q.age THEN p.name ELSE q.name END AS older";
const Q_FIRST = 'MATCH (f:First)-[:R]->(g:Other) RETURN f.name, g.name';
const Q_STILL = 'MATCH (s:Still) RETURN count(DISTINCT s.name)';
const Q_ENGINE = 'MATCH (e:Engine) RETURN count(DISTINCT e.name)';
const Q_ENGINE_STR = 'MATCH (u:Upper) RETURN count(DISTINCT u.name)';
const Q_RETRY = 'MATCH (r:Retry) WHERE r.x IS NOT NULL RETURN DISTINCT r.name';
const Q_UNCHANGED = 'MATCH (x:Zed) RETURN 1';
const Q_UNWIND = 'MATCH (u:Unw)-[:R]->(v:Unw) RETURN DISTINCT u.tags AS tags';
const Q_LITERAL = "MATCH (a:Lit {name: 'Novel'})-[:R]->(b:Other) RETURN DISTINCT a.name, a.value";
const Q_IDENTITY = 'MATCH (a:Id)-[:R]->(b:Id) RETURN a.name, count(DISTINCT b.name)';
const Q_DIRECTION = 'MATCH (a:Dir)-[:R]-(b:Movie) RETURN DISTINCT a.name';

interface SpecialCase {
  readonly qid: string;
  readonly outcome: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
}

const SPECIAL: readonly SpecialCase[] = [
  { qid: 'q-count', outcome: 'wrong', query: Q_COUNT, gold: R_COUNT, answer: [[2]] },
  { qid: 'q-pred', outcome: 'wrong', query: Q_PRED, gold: R_PRED, answer: [['A', 'B']] },
  { qid: 'q-opt', outcome: 'wrong', query: Q_OPT, gold: Q_OPT, answer: [[1, 0]] },
  { qid: 'q-distinct', outcome: 'wrong', query: Q_DISTINCT, gold: Q_DISTINCT, answer: [['X', 5]] },
  { qid: 'q-case', outcome: 'wrong', query: Q_CASE, gold: Q_CASE, answer: [['P']] },
  { qid: 'q-first', outcome: 'wrong', query: Q_FIRST, gold: Q_FIRST, answer: [['F']] },
  { qid: 'q-still', outcome: 'wrong', query: Q_STILL, gold: Q_STILL, answer: [['Z']] },
  { qid: 'q-engine', outcome: 'engine-error', query: Q_ENGINE, gold: Q_ENGINE, answer: [[1]] },
  { qid: 'q-engine-str', outcome: 'engine-error', query: Q_ENGINE_STR, gold: Q_ENGINE_STR, answer: [[1]] },
  { qid: 'q-retry', outcome: 'wrong', query: Q_RETRY, gold: Q_RETRY, answer: [['R']] },
  { qid: 'q-unchanged', outcome: 'wrong', query: Q_UNCHANGED, gold: Q_UNCHANGED, answer: [[1]] },
  { qid: 'q-unwind', outcome: 'wrong', query: Q_UNWIND, gold: Q_UNWIND, answer: [['a'], ['b']] },
  { qid: 'q-literal', outcome: 'wrong', query: Q_LITERAL, gold: Q_LITERAL, answer: [['novel', 1]] },
  { qid: 'q-identity', outcome: 'wrong', query: Q_IDENTITY, gold: Q_IDENTITY, answer: [['A', 2]] },
  { qid: 'q-direction', outcome: 'wrong', query: Q_DIRECTION, gold: Q_DIRECTION, answer: [['A']] },
];

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Lit|name': ['novel'],
};

const FILLER_COUNT = TARGET_BY_GRAPH.movie - SPECIAL.length;

function fillerQids(): readonly string[] {
  return Array.from({ length: FILLER_COUNT }, (_, index) => `f-${String(index).padStart(3, '0')}`);
}

function movieCorpusAll(): CypherBenchCorpus {
  return corpusOf([
    ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
    caseOf('q-prior-1', 'movie', FILLER, [['X']]),
    caseOf('q-prior-2', 'movie', FILLER, [['X']]),
    caseOf('q-pass', 'movie', FILLER, [['X']]),
    caseOf('q-elsewhere', 'politics', FILLER, [['X']]),
    ...fillerQids().map((qid) => caseOf(qid, 'movie', FILLER, [['X']])),
  ]);
}

const movieCorpus = movieCorpusAll();

function movieMerged(): ProtocolMerged {
  const failures = [
    ...SPECIAL.map((item) => ({
      qid: item.qid,
      graph: 'movie',
      outcome: item.outcome,
      query: item.query,
    })),
    { qid: 'q-prior-1', graph: 'movie', outcome: 'wrong', query: FILLER },
    { qid: 'q-prior-2', graph: 'movie', outcome: 'wrong', query: FILLER },
    { qid: 'q-pass', graph: 'movie', outcome: 'passed', query: FILLER },
    { qid: 'q-elsewhere', graph: 'politics', outcome: 'wrong', query: FILLER },
    ...fillerQids().map((qid) => ({ qid, graph: 'movie', outcome: 'wrong', query: FILLER })),
  ];
  return { total: TOTAL, passed: BASELINE_PASSED, failures };
}

const PRIOR_FIXED: ReadonlySet<string> = new Set(['q-prior-1', 'q-prior-2']);

function stackRunner(): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    const lookup = /^MATCH \(n:`([^`]+)`\) WHERE n\.`([^`]+)` IS NOT NULL RETURN DISTINCT n\.`([^`]+)` AS value$/.exec(statement);
    if (lookup !== null) {
      const list = VALUES[`${lookup[1]}|${lookup[2]}`] ?? [];
      return { columns: ['value'], rows: list.map((value) => ({ value })) };
    }
    if (/^RETURN EXISTS \{[\s\S]*\} AS ok$/.test(statement)) {
      return { columns: ['ok'], rows: [{ ok: false }] };
    }
    if (statement.includes('UNWIND u.tags')) {
      return { columns: ['prop'], rows: [{ prop: 'a' }, { prop: 'b' }] };
    }
    if (statement.includes("name: 'novel'") && statement.includes('WITH DISTINCT a RETURN a.name, a.value')) {
      return { columns: ['a.name', 'a.value'], rows: [{ 'a.name': 'novel', 'a.value': 1 }] };
    }
    if (statement.includes('WITH a, count(DISTINCT b) AS _agg0')) {
      return { columns: ['a.name', '_agg0'], rows: [{ 'a.name': 'A', _agg0: 2 }] };
    }
    if (statement.includes('<-[:R]-(b:Movie)')) {
      return { columns: ['a.name'], rows: [{ 'a.name': 'A' }] };
    }
    if (statement === R_COUNT) return { columns: ['count(DISTINCT a)'], rows: [{ 'count(DISTINCT a)': 2 }] };
    if (statement === R_PRED) return { columns: ['a.name', 'b.name'], rows: [{ 'a.name': 'A', 'b.name': 'B' }] };
    if (statement.includes('a:Gamma') && statement.includes('OPTIONAL MATCH')) {
      return {
        columns: ['a.name', 'count(DISTINCT c)'],
        rows: [{ 'a.name': 1, 'count(DISTINCT c)': 0 }],
      };
    }
    if (statement.includes('WITH DISTINCT d RETURN d.name, d.value')) {
      return { columns: ['d.name', 'd.value'], rows: [{ 'd.name': 'X', 'd.value': 5 }] };
    }
    if (statement.includes('p:Person') && statement.includes('RETURN CASE WHEN')) {
      return { columns: ['answer'], rows: [{ answer: 'P' }] };
    }
    if (statement === 'MATCH (f:First)-[:R]->(g:Other) RETURN f.name') {
      return { columns: ['f.name'], rows: [{ 'f.name': 'F' }] };
    }
    if (statement.includes('r:Retry') && statement.includes('RETURN DISTINCT r.name')) throw new Error('first');
    if (statement.includes('WITH DISTINCT r RETURN r.name')) {
      return { columns: ['r.name'], rows: [{ 'r.name': 'R' }] };
    }
    if (statement.includes('e:Engine')) throw new Error('boom');
    if (statement.includes('u:Upper')) throw 'exploded';
    if (statement.includes('s:Still')) return { columns: ['x'], rows: [{ x: 'Y' }] };
    return { columns: ['name'], rows: [{ name: 'WRONG' }] };
  };
  run.calls = calls;
  return run;
}

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<ShapeGraphReport> = {},
): ShapeGraphReport {
  const cases: ShapeRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    bucket: 'unclassified',
    features: [],
    rules: index < fixed ? (['count-node-projection'] as const) : [],
    stage: 'shape-rule',
    fixed: index < fixed,
    reason: index < fixed ? ('fixed' as const) : ('unchanged' as const),
  }));
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected: TARGET_BY_GRAPH[graph],
    changed: fixed,
    fixed,
    costCny: 0,
    cases,
    ...overrides,
  };
}

function sevenReports(
  fixedByGraph: Readonly<Partial<Record<CypherBenchGraph, number>>> = {},
): ShapeGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('splitConjuncts', () => {
  it('splits only top-level AND keywords outside quotes and brackets', () => {
    expect(splitConjuncts('a <> b AND b.name <> \'x\'')).toEqual(['a <> b', "b.name <> 'x'"]);
    expect(splitConjuncts('x.p IS NOT NULL AND y.p IS NOT NULL')).toEqual(['x.p IS NOT NULL', 'y.p IS NOT NULL']);
    expect(splitConjuncts("(a = 'AND' OR b = 'x AND y') AND c")).toEqual([
      "(a = 'AND' OR b = 'x AND y')",
      'c',
    ]);
    expect(splitConjuncts("a = 'it\\'s AND ok' AND b")).toEqual(["a = 'it\\'s AND ok'", 'b']);
    expect(splitConjuncts('a = "AND" AND b = `AND` AND c')).toEqual(['a = "AND"', 'b = `AND`', 'c']);
    expect(splitConjuncts('a AND b AND candies')).toEqual(['a', 'b', 'candies']);
    expect(splitConjuncts('(x[1] AND y)')).toEqual(['(x[1] AND y)']);
    expect(splitConjuncts('a xAND b')).toEqual(['a xAND b']);
    expect(splitConjuncts('a = {x} AND b')).toEqual(['a = {x}', 'b']);
    expect(splitConjuncts('AND b')).toEqual(['b']);
    expect(splitConjuncts('')).toEqual([]);
  });
});

describe('rewriteUnwindListProjection', () => {
  it('unwinds a single node-list projection with a fresh alias', () => {
    expect(rewriteUnwindListProjection(Q_UNWIND)).toBe(
      'MATCH (u:Unw)-[:R]->(v:Unw) UNWIND u.tags AS prop RETURN DISTINCT prop',
    );
    const bare = rewriteUnwindListProjection('MATCH (u:Unw) WITH DISTINCT u RETURN u.tags');
    expect(bare).toBe('MATCH (u:Unw) WITH DISTINCT u UNWIND u.tags AS prop RETURN DISTINCT prop');
    const collided = rewriteUnwindListProjection('MATCH (u:Unw) WITH DISTINCT u, u.prop AS prop RETURN u.tags');
    expect(collided).toBe(
      'MATCH (u:Unw) WITH DISTINCT u, u.prop AS prop UNWIND u.tags AS prop_value RETURN DISTINCT prop_value',
    );
  });

  it('refuses non-single, aggregated, ordered or non-node projections', () => {
    expect(rewriteUnwindListProjection('MATCH (u:Unw) RETURN u.tags, u.name')).toBeUndefined();
    expect(rewriteUnwindListProjection('MATCH (u:Unw) RETURN count(DISTINCT u.tags)')).toBeUndefined();
    expect(rewriteUnwindListProjection('MATCH (u:Unw) RETURN u.tags ORDER BY u.name')).toBeUndefined();
    expect(rewriteUnwindListProjection('MATCH (u:Unw) RETURN u.tags LIMIT 2')).toBeUndefined();
    expect(rewriteUnwindListProjection('MATCH (u:Unw) RETURN u.tags + 1')).toBeUndefined();
    expect(rewriteUnwindListProjection('MATCH (u:Unw) RETURN')).toBeUndefined();
    expect(rewriteUnwindListProjection('UNWIND [1] AS u RETURN u.tags')).toBeUndefined();
    expect(rewriteUnwindListProjection('RETURN 1 UNION RETURN 2')).toBeUndefined();
  });
});

describe('collectShapeCandidates', () => {
  const sources: ShapeSources = {
    values: {
      async valuesOf(): Promise<readonly string[]> {
        return ['novel'];
      },
    },
    async direction(): Promise<boolean> {
      return false;
    },
  };

  it('returns no candidates when no shape rule fires', async () => {
    expect(await collectShapeCandidates(Q_UNCHANGED, sources)).toEqual([]);
  });

  it('enumerates shape prefixes then composed stages', async () => {
    const literal = await collectShapeCandidates(Q_LITERAL, sources);
    expect(literal.map((item) => item.stage)).toEqual([
      'shape-rule',
      'shape-rule',
      'literal-grounding',
      'literal-grounding',
    ]);
    expect(literal[2]?.query).toContain("{name: 'novel'}");

    const unwound = await collectShapeCandidates(Q_UNWIND, sources);
    expect(unwound.map((item) => item.rule)).toContain('unwind-list-projection');

    const identity = await collectShapeCandidates(Q_IDENTITY, sources);
    expect(identity.some((item) => item.stage === 'identity-restoration')).toBe(true);

    const direction = await collectShapeCandidates(Q_DIRECTION, sources);
    const oriented = direction.find((item) => item.stage === 'direction-orientation');
    expect(oriented?.query).toContain('<-[:R]-(b:Movie)');
  });
});

describe('returnProjection', () => {
  it('reads DISTINCT and top-level projection items', () => {
    expect(returnProjection('RETURN DISTINCT a.name, b.name')).toEqual({
      distinct: true,
      content: 'a.name, b.name',
      items: ['a.name', 'b.name'],
    });
    expect(returnProjection('RETURN a.name, b.name AS x')).toEqual({
      distinct: false,
      content: 'a.name, b.name AS x',
      items: ['a.name', 'b.name AS x'],
    });
    expect(returnProjection('MATCH (a)')).toBeUndefined();
    expect(returnProjection('RETURN  ')).toEqual({ distinct: false, content: '', items: [] });
  });
});

describe('rewriteCountNode', () => {
  it('replaces count(DISTINCT x.p) for a node variable only', () => {
    expect(rewriteCountNode('MATCH (a:A) RETURN count(DISTINCT a.name)')).toBe(
      'MATCH (a:A) RETURN count(DISTINCT a)',
    );
    expect(rewriteCountNode('MATCH (a:A)-[r:R]->(b:B) RETURN count(DISTINCT r.name)')).toBeUndefined();
    expect(rewriteCountNode('MATCH (a:A) RETURN a.name')).toBeUndefined();
    expect(rewriteCountNode('MATCH (a:A) RETURN count(a.name)')).toBeUndefined();
  });
});

describe('rewritePredicateRelaxation', () => {
  it('drops a WHERE whose conjuncts are all relaxable guards', () => {
    expect(rewritePredicateRelaxation("MATCH (a:A) WHERE a <> b AND b.name <> 'x' RETURN a"))
      .toBe('MATCH (a:A) RETURN a');
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE a.p IS NOT NULL RETURN a'))
      .toBe('MATCH (a:A) RETURN a');
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE a.p != "x" RETURN a'))
      .toBe('MATCH (a:A) RETURN a');
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE a.start_year <= b.end_year AND b.start_year <= a.end_year RETURN a'))
      .toBe('MATCH (a:A) RETURN a');
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE a.end_year >= b.start_year RETURN a'))
      .toBe('MATCH (a:A) RETURN a');
  });

  it('leaves queries with multiple, empty or non-relaxable predicates alone', () => {
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE a.name = \'keep\' RETURN a')).toBeUndefined();
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE a.p IS NOT NULL AND a.name = \'keep\' RETURN a'))
      .toBeUndefined();
    expect(rewritePredicateRelaxation('MATCH (a:A) WHERE RETURN a')).toBeUndefined();
    expect(rewritePredicateRelaxation("MATCH (a:A) WHERE a.name <> 'x' WHERE b <> c RETURN a")).toBeUndefined();
    expect(rewritePredicateRelaxation("MATCH (a:A) WHERE a.name = 'x' RETURN a")).toBeUndefined();
    expect(rewritePredicateRelaxation('MATCH (a:A) RETURN a')).toBeUndefined();
  });
});

describe('rewriteOptionalMatch', () => {
  it('promotes the last MATCH after an earlier MATCH or WITH', () => {
    expect(rewriteOptionalMatch(Q_OPT)).toBe(
      'MATCH (a:Gamma)-[:R]->(b:Gamma) OPTIONAL MATCH (a)-[:S]->(c:Gamma) RETURN a.name, count(DISTINCT c)',
    );
    expect(rewriteOptionalMatch('MATCH (a:A)-[:R]->(b:B) WITH DISTINCT b MATCH (b)-[:S]->(c:C) RETURN c'))
      .toBe('MATCH (a:A)-[:R]->(b:B) WITH DISTINCT b OPTIONAL MATCH (b)-[:S]->(c:C) RETURN c');
  });

  it('refuses queries without a promotable trailing MATCH', () => {
    expect(rewriteOptionalMatch('MATCH (a:A) RETURN a')).toBeUndefined();
    expect(rewriteOptionalMatch('MATCH (a:A) OPTIONAL MATCH (a)-[:R]->(b) RETURN a')).toBeUndefined();
    expect(rewriteOptionalMatch('CALL { MATCH (a:A) RETURN a } MATCH (b:B) RETURN b')).toBeUndefined();
    expect(rewriteOptionalMatch('UNWIND [1] AS x MATCH (a:A) RETURN a')).toBeUndefined();
    expect(rewriteOptionalMatch('RETURN 1 MATCH (a:A)')).toBeUndefined();
    expect(rewriteOptionalMatch('MATCH (a:A) WITH a RETURN a')).toBeUndefined();
  });
});

describe('rewriteDistinctNodeWrap', () => {
  it('wraps row projections over one node in WITH DISTINCT', () => {
    expect(rewriteDistinctNodeWrap(Q_DISTINCT)).toBe('MATCH (d:Delta)-[:R]->(e:Delta) WITH DISTINCT d RETURN d.name, d.value');
    expect(rewriteDistinctNodeWrap('MATCH (d:D) RETURN d.name ORDER BY d.value DESC'))
      .toBe('MATCH (d:D) WITH DISTINCT d RETURN d.name ORDER BY d.value DESC');
    expect(rewriteDistinctNodeWrap('MATCH (d:D) RETURN d')).toBe('MATCH (d:D) WITH DISTINCT d RETURN d');
  });

  it('wraps a single aggregate over a node', () => {
    expect(rewriteDistinctNodeWrap('MATCH (m:M)-[:R]->(n:M) RETURN avg(n.box)'))
      .toBe('MATCH (m:M)-[:R]->(n:M) WITH DISTINCT n RETURN avg(n.box)');
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN count(DISTINCT m)'))
      .toBe('MATCH (m:M) WITH DISTINCT m RETURN count(DISTINCT m)');
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN max(m.date.year)'))
      .toBe('MATCH (m:M) WITH DISTINCT m RETURN max(m.date.year)');
  });

  it('refuses ambiguous projections, aggregates, scope hazards and earlier distinct', () => {
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN 1')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M)')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN m.name UNION RETURN m.name')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN DISTINCT')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN avg(m.a + 1)')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN collect(m.name)')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN m.name, count(DISTINCT m)')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN m.name, x.name')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN m.name + 1')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN m.name ORDER BY m.runtime + 1'))
      .toBe('MATCH (m:M) WITH DISTINCT m RETURN m.name ORDER BY m.runtime + 1');
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN m.name ORDER BY other'));
    expect(rewriteDistinctNodeWrap('MATCH (m:M) WITH DISTINCT m RETURN m.name')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('UNWIND [1] AS m RETURN m.name')).toBeUndefined();
    expect(rewriteDistinctNodeWrap('MATCH (m:M) RETURN noise.name')).toBeUndefined();
  });
});

describe('rewriteReturnCaseTrim and rewriteReturnFirstColumnTrim', () => {
  it('keeps only a trailing CASE projection', () => {
    const trimmed = rewriteReturnCaseTrim(Q_CASE);
    expect(trimmed).toBe(
      "MATCH (p:Person {name: 'A'}), (q:Person {name: 'B'}) "
      + 'RETURN CASE WHEN p.age > q.age THEN p.name ELSE q.name END AS older',
    );
    expect(rewriteReturnCaseTrim('MATCH (m:M) RETURN DISTINCT m.a, CASE WHEN m.a > 1 THEN m.a ELSE 0 END AS x'))
      .toBe('MATCH (m:M) RETURN DISTINCT CASE WHEN m.a > 1 THEN m.a ELSE 0 END AS x');
    expect(rewriteReturnCaseTrim('MATCH (m:M) RETURN m.a, m.b')).toBeUndefined();
    expect(rewriteReturnCaseTrim('MATCH (m:M) RETURN CASE WHEN m.a > 1 THEN m.a ELSE 0 END AS x')).toBeUndefined();
    expect(rewriteReturnCaseTrim('MATCH (m:M) RETURN m.a, count(DISTINCT m), CASE WHEN m.a > 1 THEN m.a ELSE 0 END AS x'))
      .toBeUndefined();
    expect(rewriteReturnCaseTrim('RETURN m.a, CASE WHEN m.a > 1 THEN m.a ELSE 0 END AS x UNION RETURN m.a'))
      .toBeUndefined();
  });

  it('keeps only the first column of a multi-item projection', () => {
    expect(rewriteReturnFirstColumnTrim(Q_FIRST)).toBe('MATCH (f:First)-[:R]->(g:Other) RETURN f.name');
    expect(rewriteReturnFirstColumnTrim('MATCH (m:M) RETURN DISTINCT m.a, m.b ORDER BY m.a'))
      .toBe('MATCH (m:M) RETURN DISTINCT m.a ORDER BY m.a');
    expect(rewriteReturnFirstColumnTrim('MATCH (m:M) RETURN m.a')).toBeUndefined();
    expect(rewriteReturnFirstColumnTrim('MATCH (m:M) RETURN m.a, count(DISTINCT m)')).toBeUndefined();
    expect(rewriteReturnFirstColumnTrim('MATCH (m:M) RETURN CASE WHEN m.a > 1 THEN m.a ELSE 0 END AS x, m.b'))
      .toBeUndefined();
    expect(rewriteReturnFirstColumnTrim('RETURN m.a, m.b UNION RETURN m.a, m.b')).toBeUndefined();
  });
});

describe('collectShapeRewrites', () => {
  it('chains rules cumulatively in fixed order', () => {
    const count = collectShapeRewrites(Q_COUNT);
    expect(count.map((item) => item.rule)).toEqual(['count-node-projection', 'distinct-node-wrap']);
    expect(count[0]?.query).toBe('MATCH (a:Alpha) RETURN count(DISTINCT a)');
    expect(count[1]?.query).toBe(R_COUNT);

    const pred = collectShapeRewrites(Q_PRED);
    expect(pred.map((item) => item.rule)).toEqual(['predicate-relaxation', 'return-first-column-trim']);
    expect(pred[0]?.query).toBe(R_PRED);

    expect(collectShapeRewrites(Q_OPT).map((item) => item.rule)).toEqual(['optional-match-promotion']);
    const distinct = collectShapeRewrites(Q_DISTINCT);
    expect(distinct.map((item) => item.rule)).toEqual(['distinct-node-wrap', 'return-first-column-trim']);
    expect(distinct[0]?.query).toContain('WITH DISTINCT d RETURN d.name, d.value');
    expect(collectShapeRewrites(Q_CASE).map((item) => item.rule)).toEqual(['return-case-trim']);
    expect(collectShapeRewrites(Q_FIRST).map((item) => item.rule)).toEqual(['return-first-column-trim']);
    expect(collectShapeRewrites(Q_UNCHANGED)).toEqual([]);
  });
});

describe('selectShapeTargets', () => {
  it('selects residual non-passing failures outside the prior fixed sets', () => {
    const targets = selectShapeTargets(movieMerged(), movieCorpus, 'movie', PRIOR_FIXED);
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    expect(targets.some((item) => item.qid === 'q-prior-1')).toBe(false);
    expect(targets.some((item) => item.qid === 'q-pass')).toBe(false);
    expect(targets.some((item) => item.qid === 'q-elsewhere')).toBe(false);
    expect(targets.map((item) => item.qid)).toEqual([...targets.map((item) => item.qid)].sort());
  });

  it('refuses inconsistent reports and corpora', () => {
    expect(() => selectShapeTargets(movieMerged(), movieCorpus, 'movie', new Set(['ghost'])))
      .toThrow('prior fixed ghost is not a failure of the merged protocol');
    const without = corpusOf(movieCorpus.cases.filter((item) => item.qid !== 'q-count'));
    expect(() => selectShapeTargets(movieMerged(), without, 'movie', PRIOR_FIXED))
      .toThrow('failure q-count is not in the corpus');
    const merged = movieMerged();
    const duplicate: ProtocolMerged = {
      ...merged,
      failures: [...merged.failures, { qid: 'q-count', graph: 'movie', outcome: 'wrong', query: Q_COUNT }],
    };
    expect(() => selectShapeTargets(duplicate, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('duplicate failure for q-count');
    const noQuery: ProtocolMerged = {
      ...merged,
      failures: merged.failures.map((item) => (item.qid === 'q-count' ? { ...item, query: '' } : item)),
    };
    expect(() => selectShapeTargets(noQuery, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('failure q-count has no query');
    const short: ProtocolMerged = {
      ...merged,
      failures: merged.failures.filter((item) => item.qid !== 'q-count'),
    };
    expect(() => selectShapeTargets(short, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('movie: selected 55 failures, the frozen count is 56');
  });
});

describe('runShapeRepairGraph', () => {
  it('fixes staged failures, records reasons and never touches a passing question', async () => {
    const log: string[] = [];
    const report = await runShapeRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      priorFixed: PRIOR_FIXED,
      run: stackRunner(),
      log: (line) => log.push(line),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.movie);
    expect(report.fixed).toBe(11);
    expect(report.changed).toBe(14);
    expect(report.costCny).toBe(0);
    expect(log).toEqual(['movie: 11/56 failures fixed (14 rewritten)']);
    const byId = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byId.get('q-count')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      rules: ['count-node-projection', 'distinct-node-wrap'],
      repaired: R_COUNT,
    });
    expect(byId.get('q-pred')).toMatchObject({ fixed: true, rules: ['predicate-relaxation'], repaired: R_PRED });
    expect(byId.get('q-opt')).toMatchObject({ fixed: true, rules: ['optional-match-promotion'] });
    expect(byId.get('q-distinct')).toMatchObject({
      fixed: true,
      rules: ['distinct-node-wrap'],
      repaired: 'MATCH (d:Delta)-[:R]->(e:Delta) WITH DISTINCT d RETURN d.name, d.value',
    });
    expect(byId.get('q-case')).toMatchObject({ fixed: true, rules: ['return-case-trim'] });
    expect(byId.get('q-first')).toMatchObject({ fixed: true, rules: ['return-first-column-trim'] });
    expect(byId.get('q-still')).toMatchObject({ fixed: false, reason: 'still-wrong' });
    expect(byId.get('q-engine')).toMatchObject({ fixed: false, reason: 'engine-error', error: 'boom' });
    expect(byId.get('q-engine-str')).toMatchObject({ fixed: false, reason: 'engine-error', error: 'exploded' });
    expect(byId.get('q-retry')).toMatchObject({ fixed: true, reason: 'fixed' });
    expect(byId.get('q-retry')?.error).toBeUndefined();
    expect(byId.get('q-unchanged')).toMatchObject({ fixed: false, reason: 'unchanged', rules: [] });
    expect(byId.get('q-unwind')).toMatchObject({
      fixed: true,
      rules: ['distinct-node-wrap', 'unwind-list-projection'],
      stage: 'shape-rule',
    });
    expect(byId.get('q-literal')).toMatchObject({
      fixed: true,
      rules: ['distinct-node-wrap'],
      stage: 'literal-grounding',
    });
    expect(byId.get('q-identity')).toMatchObject({
      fixed: true,
      rules: ['count-node-projection'],
      stage: 'identity-restoration',
    });
    expect(byId.get('q-direction')).toMatchObject({
      fixed: true,
      rules: ['distinct-node-wrap'],
      stage: 'direction-orientation',
    });
  });

  it('uses a silent logger by default', async () => {
    const report = await runShapeRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      priorFixed: PRIOR_FIXED,
      run: stackRunner(),
    });
    expect(report.fixed).toBe(11);
  });
});

describe('mergeShapeReports', () => {
  it('pools seven reports and computes the projected reading', () => {
    const merged = mergeShapeReports(sevenReports({ movie: 5, politics: 3 }));
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.fixed).toBe(8);
    expect(merged.changed).toBe(8);
    expect(merged.passAfter).toBe(BASELINE_PASSED + 8);
    expect(merged.accuracyPercent).toBe(Math.round(((BASELINE_PASSED + 8) / TOTAL) * 10000 * 100) / 10000);
    expect(merged.deltaPp).toBe(Math.round((8 / TOTAL) * 10000 * 100) / 10000);
    expect(merged.costCny).toBe(0);
    expect(merged.ruleStats['count-node-projection']).toEqual({ fired: 8, fixed: 8 });
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.graphs).toEqual(CYPHER_GRAPHS);
  });

  it('refuses invalid or inconsistent graph reports', () => {
    expect(() => mergeShapeReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeShapeReports([graphReport('movie', 0, { kind: 'other' as typeof KIND })]))
      .toThrow('report kind is other, expected cypher-shape-repair-graph');
    expect(() => mergeShapeReports([graphReport('movie', 0, { schemaVersion: 2 })]))
      .toThrow('report schema 2, expected 1');
    expect(() => mergeShapeReports([graphReport('movie', 0, { arm: 'other' })]))
      .toThrow(`report movie names ${MECHANISM_ID}/other`);
    expect(() => mergeShapeReports([graphReport('movie'), graphReport('movie')]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeShapeReports([graphReport('movie')]))
      .toThrow('missing graph report(s): politics, fictional_character, geography, company, nba, flight_accident');
    const reports = sevenReports();
    reports[0] = graphReport('movie', 0, { selected: 1 });
    expect(() => mergeShapeReports(reports)).toThrow('movie: selected 1, the frozen count is 56');
    const fewCases = sevenReports();
    fewCases[0] = { ...graphReport('movie'), cases: [] };
    expect(() => mergeShapeReports(fewCases)).toThrow('movie: 0 cases for 56 selected');
    const badFixed = sevenReports();
    badFixed[0] = graphReport('movie', 0, { fixed: 1 });
    expect(() => mergeShapeReports(badFixed)).toThrow('movie: declared fixed/changed disagree with the cases');
    const badChanged = sevenReports();
    badChanged[0] = graphReport('movie', 0, { changed: 1 });
    expect(() => mergeShapeReports(badChanged)).toThrow('movie: declared fixed/changed disagree with the cases');
  });

  it('counts rule firings and attributes fixes to the last applied rule', () => {
    const cases: ShapeRepairCase[] = [
      {
        qid: 'a',
        query: 'Q',
        repaired: 'R',
        bucket: 'b',
        features: [],
        rules: ['count-node-projection', 'distinct-node-wrap'],
        stage: 'shape-rule',
        fixed: true,
        reason: 'fixed',
      },
      {
        qid: 'b',
        query: 'Q',
        repaired: 'R',
        bucket: 'b',
        features: [],
        rules: ['count-node-projection'],
        stage: 'shape-rule',
        fixed: false,
        reason: 'still-wrong',
      },
    ];
    expect(ruleStatsOf(cases)['count-node-projection']).toEqual({ fired: 2, fixed: 0 });
    expect(ruleStatsOf(cases)['distinct-node-wrap']).toEqual({ fired: 1, fixed: 1 });
    expect(ruleStatsOf(cases)['predicate-relaxation']).toEqual({ fired: 0, fixed: 0 });
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations', () => {
    expect(parseArgs([
      '--graph', 'movie',
      '--merged', 'm.json',
      '--corpus', 'c.json',
      '--prior', 'a.json,b.json',
      '--kg', 'fixture',
      '--out', 'o.json',
    ])).toEqual({
      kind: 'graph',
      graph: 'movie',
      merged: 'm.json',
      corpus: 'c.json',
      prior: ['a.json', 'b.json'],
      out: 'o.json',
    });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
    expect(parseArgs(['--merge', 'a.json'])).toEqual({ kind: 'merge', inputs: ['a.json'], out: DEFAULT_OUT });
  });

  it('refuses missing, unknown and invalid arguments', () => {
    expect(() => parseArgs(['--graph'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm'])).toThrow('--merged and --corpus are required');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c']))
      .toThrow('--prior needs at least one path');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c', '--prior', ',']))
      .toThrow('--prior needs at least one path');
    expect(() => parseArgs(['--graph', 'nope'])).toThrow('--graph must be one of');
    expect(() => parseArgs(['--merge', ','])).toThrow('--merge needs at least one path');
    expect(() => parseArgs(['--bogus', 'x'])).toThrow('unrecognized argument: --bogus');
    expect(() => parseArgs(['--bogus'])).toThrow('unrecognized argument: --bogus');
    expect(() => parseArgs(['--out', 'o.json'])).toThrow('--graph is required unless --merge is given');
  });
});

function writeJson(path: string, value: unknown): string {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function tempFiles(): { dir: string; merged: string; corpus: string; priorA: string; priorB: string } {
  const dir = mkdtempSync(join(tmpdir(), 'shape-repair-'));
  const merged = writeJson(join(dir, 'merged.json'), movieMerged());
  const corpus = writeJson(join(dir, 'corpus.json'), movieCorpus.cases.map((item) => ({
    qid: item.qid,
    graph: item.graph,
    nl_question: item.question,
    gold_cypher: item.gold,
    answer_json: JSON.stringify(item.answer),
  })));
  const priorA = writeJson(join(dir, 'prior-a.json'), { cases: [{ qid: 'q-prior-1', fixed: true }] });
  const priorB = writeJson(join(dir, 'prior-b.json'), { cases: [{ qid: 'q-prior-2', fixed: true }] });
  return { dir, merged, corpus, priorA, priorB };
}

describe('runCli', () => {
  it('runs a graph with an injected runner and writes the report', async () => {
    const files = tempFiles();
    const out = join(files.dir, 'out.json');
    const log: string[] = [];
    const code = await runCli([
      '--graph', 'movie',
      '--merged', files.merged,
      '--corpus', files.corpus,
      '--prior', `${files.priorA},${files.priorB}`,
      '--out', out,
    ], { run: stackRunner(), log: (line) => log.push(line) });
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as ShapeGraphReport;
    expect(report.fixed).toBe(11);
    expect(log).toEqual(['movie: 11/56 failures fixed (14 rewritten)']);
  });

  it('merges shard reports and logs the projected reading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shape-merge-'));
    const inputs = CYPHER_GRAPHS.map((graph, index) => writeJson(
      join(dir, `${graph}.json`),
      graphReport(graph, index === 0 ? 2 : 0),
    ));
    const out = join(dir, 'merged.json');
    const log: string[] = [];
    const code = await runCli(['--merge', inputs.join(','), '--out', out], { log: (line) => log.push(line) });
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { fixed: number };
    expect(report.fixed).toBe(2);
    expect(log[0]).toContain('shape repair: fixed 2/355 residual failures;');
    expect(log[0]).toContain('p=');
  });

  it('logs the merge reading on the console by default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shape-console-'));
    const inputs = CYPHER_GRAPHS.map((graph) => writeJson(join(dir, `${graph}.json`), graphReport(graph, 0)));
    const out = join(dir, 'merged.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await runCli(['--merge', inputs.join(','), '--out', out])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('opens a store when no runner is injected and reports a missing store', async () => {
    const files = tempFiles();
    const out = join(files.dir, 'store.json');
    const close = vi.fn(async (): Promise<void> => undefined);
    const openStore = vi.fn(async () => ({ run: stackRunner(), close }));
    const code = await runCli([
      '--graph', 'movie',
      '--merged', files.merged,
      '--corpus', files.corpus,
      '--prior', `${files.priorA},${files.priorB}`,
      '--out', out,
    ], { openStore, log: () => undefined });
    expect(code).toBe(0);
    expect(openStore).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    const silent = vi.fn(async () => ({ run: stackRunner(), close }));
    await runCli([
      '--graph', 'movie',
      '--merged', files.merged,
      '--corpus', files.corpus,
      '--prior', `${files.priorA},${files.priorB}`,
      '--out', out,
    ], { openStore: silent, log: () => undefined });
    expect(openStore).toHaveBeenCalledTimes(1);
    await expect(runCli([
      '--graph', 'movie',
      '--merged', files.merged,
      '--corpus', files.corpus,
      '--prior', `${files.priorA},${files.priorB}`,
      '--out', out,
    ], { openStore: vi.fn(async () => undefined), log: () => undefined }))
      .rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    await expect(runCli([
      '--graph', 'movie',
      '--merged', files.merged,
      '--corpus', files.corpus,
      '--prior', `${files.priorA},${files.priorB}`,
      '--out', out,
    ], { env: {}, log: () => undefined }))
      .rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
  });
});

describe('main and constants', () => {
  it('delegates to runCli', async () => {
    const files = tempFiles();
    const dir = mkdtempSync(join(tmpdir(), 'shape-main-'));
    const inputs = CYPHER_GRAPHS.map((graph) => writeJson(
      join(dir, `${graph}.json`),
      graphReport(graph, 0),
    ));
    const out = join(dir, 'merged.json');
    expect(await main(['--merge', inputs.join(','), '--out', out], { log: () => undefined })).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ fixed: 0 });
    expect(files.merged.endsWith('merged.json')).toBe(true);
  });

  it('exposes the frozen protocol constants', () => {
    expect(SHAPE_RULES).toEqual([
      'count-node-projection',
      'predicate-relaxation',
      'optional-match-promotion',
      'distinct-node-wrap',
      'unwind-list-projection',
      'return-case-trim',
      'return-first-column-trim',
    ]);
    expect(COMPOSED_STAGES).toEqual(['literal-grounding', 'identity-restoration', 'direction-orientation']);
    expect(SELECTED_TOTAL).toBe(355);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(MECHANISM_ID).toBe('cypher-structural-shape-repair');
    expect(new ShapeRepairError('x').name).toBe('ShapeRepairError');
    expect(() => selectShapeTargets(movieMerged(), movieCorpus, 'movie', new Set(['ghost'])))
      .toThrow(ShapeRepairError);
  });
});
