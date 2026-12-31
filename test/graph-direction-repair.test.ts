import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BASELINE_PASSED,
  DEFAULT_OUT,
  DIRECTION_RULES,
  KIND,
  MECHANISM_ID,
  MERGED_KIND,
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  TARGET_BUCKETS,
  TARGET_BY_GRAPH,
  TOTAL,
  DirectionRepairError,
  createDirectionSource,
  main,
  mergeDirectionReports,
  parseArgs,
  parseEdges,
  parseNodes,
  parseProtocolMerged,
  parseRelationships,
  projectedVariables,
  rewriteDirection,
  runCli,
  runDirectionRepairGraph,
  selectDirectionTargets,
  splitClauses,
  topLevelItems,
} from '../eval/graph/direction-repair.js';
import type {
  DirectionGraphReport,
  DirectionRepairCase,
  ProtocolMerged,
} from '../eval/graph/direction-repair.js';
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

const GOLD_UNDIR = "MATCH (n:Person)<-[:knows]-(m0:Movie {name: 'A'}) RETURN n.name";
const QUERY_UNDIR = "MATCH (p:Person)-[:knows]-(m:Movie {name: 'A'}) RETURN p.name";
const REWRITTEN_UNDIR = "MATCH (p:Person)<-[:knows]-(m:Movie {name: 'A'}) RETURN p.name";
const GOLD_REV = "MATCH (n:Person)<-[:knows]-(m0:Movie {name: 'B'}) RETURN n.name";
const QUERY_REV = "MATCH (p:Person)-[:knows]->(m:Movie {name: 'B'}) RETURN p.name";
const REWRITTEN_REV = "MATCH (p:Person)<-[:knows]-(m:Movie {name: 'B'}) RETURN p.name";
const GOLD_ROLE = 'MATCH (n:Character)<-[:killedBy]-(m:Character) OPTIONAL MATCH (m)<-[:hasStudent]-(p:Character) WITH m, count(DISTINCT p) AS num RETURN m.name, num';
const QUERY_ROLE = 'MATCH (a:Character)-[:killedBy]->(b:Character) OPTIONAL MATCH (b)-[:hasStudent]->(c:Character) WITH b, count(DISTINCT c) AS n RETURN b.name, n';
const REWRITTEN_ROLE = 'MATCH (a:Character)-[:killedBy]->(b:Character) OPTIONAL MATCH (b)<-[:hasStudent]-(c:Character) WITH b, count(DISTINCT c) AS n RETURN b.name, n';
const GOLD_SKIP = "MATCH (n:Person {name: 'Y'}) RETURN n.name";
const QUERY_SKIP = "MATCH (p:Person {name: 'X'}) RETURN p.name";

const movieCases: readonly CypherBenchCase[] = [
  caseOf('q-undir', 'movie', GOLD_UNDIR, [['Alice']]),
  caseOf('q-rev', 'movie', GOLD_REV, [['Bob']]),
  caseOf('q-role', 'movie', GOLD_ROLE, [['Cara']]),
  caseOf('q-skip', 'movie', GOLD_SKIP, [['Y']]),
  caseOf('q-pass', 'movie', GOLD_UNDIR, [['Alice']]),
  caseOf('q-engine', 'movie', GOLD_UNDIR, [['Alice']]),
];

function movieMerged(): ProtocolMerged {
  return {
    total: TOTAL,
    passed: BASELINE_PASSED,
    failures: [
      { qid: 'q-rev', graph: 'movie', outcome: 'wrong', query: QUERY_REV },
      { qid: 'q-role', graph: 'movie', outcome: 'wrong', query: QUERY_ROLE },
      { qid: 'q-undir', graph: 'movie', outcome: 'wrong', query: QUERY_UNDIR },
      { qid: 'q-skip', graph: 'movie', outcome: 'wrong', query: QUERY_SKIP },
      { qid: 'q-pass', graph: 'movie', outcome: 'passed', query: QUERY_UNDIR },
      { qid: 'q-engine', graph: 'movie', outcome: 'engine-error' },
      { qid: 'q-elsewhere', graph: 'politics', outcome: 'wrong', query: QUERY_SKIP },
    ],
  };
}

interface FakeOptions {
  readonly failWithString?: string;
  readonly table?: Readonly<Record<string, string>>;
}

const DIRECTION_ROWS: Readonly<Record<string, string>> = {
  'Movie|knows|Person': 'true',
  'Character|killedBy|Character': 'true',
};

function movieRunner(options: FakeOptions = {}): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    const exists = /^RETURN EXISTS \{ MATCH \(a:`([^`]+)`\)-\[:`([^`]+)`\]->\(b:`([^`]+)`\) \} AS ok$/.exec(statement);
    if (exists !== null) {
      const key = `${exists[1]}|${exists[2]}|${exists[3]}`;
      const value = (options.table ?? DIRECTION_ROWS)[key];
      if (value === 'error') throw new Error('exists failed');
      return { columns: ['ok'], rows: [{ ok: value === 'true' }] };
    }
    if (statement.includes(':killedBy')) {
      if (options.failWithString !== undefined) throw 'engine exploded';
      throw new Error('engine refused');
    }
    if (statement === REWRITTEN_UNDIR) return { columns: ['name'], rows: [{ name: 'Alice' }] };
    if (statement === REWRITTEN_REV) return { columns: ['name'], rows: [{ name: 'WRONG' }] };
    return { columns: ['name'], rows: [{ name: 'WRONG' }] };
  };
  run.calls = calls;
  return run;
}

const movieCorpus = corpusOf([...movieCases, caseOf('q-elsewhere', 'politics', GOLD_SKIP)]);

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<DirectionGraphReport> = {},
): DirectionGraphReport {
  const cases: DirectionRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    bucket: 'relationship-undirected' as const,
    rules: index < fixed ? (['orient-undirected-toward-projection'] as const) : [],
    features: [TARGET_BUCKETS[0]],
    fixed: index < fixed,
    reason: index < fixed ? 'fixed' : 'unchanged',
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

function sevenReports(fixedByGraph: Readonly<Partial<Record<CypherBenchGraph, number>>> = {}): DirectionGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('splitClauses', () => {
  it('splits clause keywords outside brackets, quotes and backticks', () => {
    const query = "MATCH (n:Movie {name: 'RETURN (x)'}) WHERE n.year > 2000 RETURN n.name ORDER BY n.name LIMIT 5";
    const clauses = splitClauses(query);
    expect(clauses.map((clause) => clause.keyword)).toEqual(['MATCH', 'WHERE', 'RETURN', 'ORDER BY', 'LIMIT']);
    expect(clauses.every((clause) => query.slice(clause.start).startsWith(clause.body))).toBe(true);
    expect(clauses[2]!.body).toBe('RETURN n.name');
  });

  it('covers every bracket depth, quoted escape and identifier boundary', () => {
    const query = "  MATCH (`weird RETURN`, x) WHERE x.v IN [1, {a: 2}] AND x.s = 'a\\'b' AND x.t = \"c\\\\d\" "
      + 'AND x.u = `back``tick` OPTIONAL MATCH (x)-[:R]->(y) RETURN x UNION ALL MATCH (x) RETURN x';
    const keywords = splitClauses(query).map((clause) => clause.keyword);
    expect(keywords).toEqual(['MATCH', 'WHERE', 'OPTIONAL MATCH', 'RETURN', 'UNION ALL', 'MATCH', 'RETURN']);
  });

  it('returns an empty list when no clause keyword is present', () => {
    expect(splitClauses('x + y')).toEqual([]);
    expect(splitClauses("'MATCH'")).toEqual([]);
  });
});

describe('topLevelItems', () => {
  it('splits on top-level commas through brackets and quotes', () => {
    expect(topLevelItems("a.name AS x, count(DISTINCT b), f('x,y', [1, 2])")).toEqual([
      'a.name AS x',
      'count(DISTINCT b)',
      "f('x,y', [1, 2])",
    ]);
    expect(topLevelItems('')).toEqual([]);
  });

  it('handles escaped quotes inside items and a trailing backslash', () => {
    expect(topLevelItems("a('x\\'y', (1, 2)), b")).toEqual(["a('x\\'y', (1, 2))", 'b']);
    const trailing = "a('x" + '\\';
    expect(topLevelItems(trailing)).toEqual([trailing]);
  });
});

describe('parseNodes', () => {
  it('parses variables, labels, multi-labels and skips anonymous unlabelled nodes', () => {
    const nodes = parseNodes("MATCH (a:Person|Human {name: 'x'})-[:R]->(:Movie), (), (b) RETURN a");
    expect(nodes.map((node) => [node.variable, node.label])).toEqual([
      ['a', 'Person'],
      [undefined, 'Movie'],
      ['b', undefined],
    ]);
  });

  it('masks quoted text before matching parentheses', () => {
    const query = "MATCH (a:Movie {name: '(NOT A NODE)'}) RETURN a";
    expect(parseNodes(query)).toHaveLength(1);
    expect(parseNodes(query)[0]!.variable).toBe('a');
  });

  it('masks escaped quotes inside property strings', () => {
    const query = "MATCH (a:Movie {name: 'it\\'s (fine)'})-[:R]->(b) RETURN a";
    const nodes = parseNodes(query);
    expect(nodes.map((node) => node.variable)).toEqual(['a', 'b']);
  });
});

describe('parseRelationships', () => {
  it('parses arrows, bodies and single types', () => {
    const rels = parseRelationships('MATCH (a)-[r:R]->(b)<-[:S]-(c)-[:T]-(d)<-[:U]->(e) RETURN a');
    expect(rels.map((rel) => [rel.left, rel.right, rel.type, rel.body])).toEqual([
      ['-', '->', 'R', 'r:R'],
      ['<-', '-', 'S', ':S'],
      ['-', '-', 'T', ':T'],
      ['<-', '->', 'U', ':U'],
    ]);
  });

  it('leaves the type undefined for missing, property or composite bodies', () => {
    const rels = parseRelationships('MATCH (a)-[]->(b)-[:R {since: 1}]->(c)-[:R|S]->(d) RETURN a');
    expect(rels.map((rel) => rel.type)).toEqual([undefined, undefined, undefined]);
  });
});

describe('parseEdges', () => {
  it('pairs relationships with adjacent nodes and resolves labels by variable', () => {
    const edges = parseEdges('MATCH (a:Person)-[:R]->(b) MATCH (b:Movie)<-[:S]-(c) RETURN a');
    expect(edges).toHaveLength(2);
    expect(edges.map((edge) => [edge.leftLabel, edge.rel.type, edge.rightLabel])).toEqual([
      ['Person', 'R', 'Movie'],
      ['Movie', 'S', undefined],
    ]);
  });

  it('skips leading relationships that have no left node', () => {
    const edges = parseEdges('-[r:R]->(b:Movie) RETURN b');
    expect(edges).toEqual([]);
  });

  it('leaves labels undefined when the node is anonymous and unlabelled', () => {
    const edges = parseEdges('MATCH (a:Person)-[:R]->() RETURN a');
    expect(edges[0]!.rightLabel).toBeUndefined();
    expect(edges[0]!.leftLabel).toBe('Person');
  });
});

describe('projectedVariables', () => {
  it('prefers non-aggregate return items and falls back to aggregated variables', () => {
    expect(projectedVariables('MATCH (p:Movie) RETURN p.name, count(p)')).toEqual(['p']);
    expect(projectedVariables('MATCH (m:Movie) RETURN count(DISTINCT m)')).toEqual(['m']);
    expect(projectedVariables('MATCH (m:Movie) RETURN DISTINCT m.name')).toEqual(['m']);
    expect(projectedVariables('MATCH (m:Movie) RETURN [x IN m.tags | x]')).toEqual(['m']);
  });

  it('traces aliases through WITH and UNWIND and through nested aliases', () => {
    expect(projectedVariables('MATCH (p:Movie) WITH p AS film RETURN film.name')).toEqual(['p']);
    expect(projectedVariables('MATCH (c:Country) UNWIND c.official_language AS lang RETURN DISTINCT lang'))
      .toEqual(['c']);
    expect(projectedVariables('MATCH (p:Movie) WITH p AS a WITH a AS b RETURN b.name')).toEqual(['p']);
    expect(projectedVariables("MATCH (p:Movie) WITH toLower(p.name) AS label RETURN label")).toEqual(['p']);
  });

  it('ignores compound expressions, unresolved names and cyclic aliases', () => {
    expect(projectedVariables('MATCH (p:Movie) RETURN mystery')).toEqual([]);
    expect(projectedVariables('MATCH (p:Movie) WITH r AS q, q AS r RETURN r')).toEqual([]);
    expect(projectedVariables('MATCH (p:Movie) WITH a AS a RETURN a')).toEqual([]);
    expect(projectedVariables('MATCH (p:Movie) RETURN count(mystery)')).toEqual([]);
  });

  it('scans past skipped MATCH, OPTIONAL MATCH and WHERE clauses', () => {
    expect(projectedVariables('MATCH (p:Movie) RETURN ghost')).toEqual([]);
    expect(projectedVariables('OPTIONAL MATCH (p:Movie) RETURN ghost')).toEqual([]);
    expect(projectedVariables('WHERE x = 1 RETURN ghost')).toEqual([]);
    expect(projectedVariables('MATCH (p:Movie) WHERE p.x = 1 RETURN p.name')).toEqual(['p']);
  });

  it('returns an empty list when the query has no RETURN clause', () => {
    expect(projectedVariables('MATCH (p:Movie)')).toEqual([]);
  });
});

describe('createDirectionSource', () => {
  it('queries the store once per triple and caches the answer', async () => {
    const seen: string[] = [];
    const run: Runner = async (statement) => {
      seen.push(statement);
      if (statement.includes('(a:`Person`)')) return { columns: ['ok'], rows: [{ ok: true }] };
      return { columns: ['ok'], rows: [{ ok: false }] };
    };
    const source = createDirectionSource(run);
    expect(await source('Person', 'R', 'Movie')).toBe(true);
    expect(await source('Person', 'R', 'Movie')).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe('RETURN EXISTS { MATCH (a:`Person`)-[:`R`]->(b:`Movie`) } AS ok');
    expect(await source('Movie', 'R', 'Person')).toBe(false);
  });

  it('treats empty results, false rows and thrown errors as absent', async () => {
    const empty: Runner = async () => ({ columns: ['ok'], rows: [] });
    expect(await createDirectionSource(empty)('A', 'R', 'B')).toBe(false);
    const throwing: Runner = async () => {
      throw new Error('boom');
    };
    expect(await createDirectionSource(throwing)('A', 'R', 'B')).toBe(false);
    const truthy: Runner = async () => ({ columns: ['ok'], rows: [{ ok: 'yes' }] });
    expect(await createDirectionSource(truthy)('A', 'R', 'B')).toBe(false);
  });
});

describe('rewriteDirection', () => {
  const noSource = async (): Promise<boolean> => false;

  it('returns undefined when there are no edges or no usable type', async () => {
    expect(await rewriteDirection('RETURN 1', noSource)).toBeUndefined();
    expect(await rewriteDirection('MATCH (a)-[]->(b) RETURN a', noSource)).toBeUndefined();
    expect(await rewriteDirection('MATCH (a)-[:R]->() RETURN a', noSource)).toBeUndefined();
    expect(await rewriteDirection('MATCH (a:Person)<-[:R]->(b:Movie) RETURN a', noSource)).toBeUndefined();
  });

  it('orients undirected edges toward the nearer projected variable', async () => {
    const towardLeft = await rewriteDirection('MATCH (a:Person)-[r:R]-(b:Movie) RETURN a.name', noSource);
    expect(towardLeft).toEqual({
      query: 'MATCH (a:Person)<-[r:R]-(b:Movie) RETURN a.name',
      rules: ['orient-undirected-toward-projection'],
    });
    const towardRight = await rewriteDirection('MATCH (a:Person)-[:R]-(b:Movie) RETURN b.name', noSource);
    expect(towardRight?.query).toBe('MATCH (a:Person)-[:R]->(b:Movie) RETURN b.name');
    const overTwoHops = await rewriteDirection(
      'MATCH (a:Person)-[:R]-(b:Movie)-[:S]-(c:Country) RETURN c.name',
      noSource,
    );
    expect(overTwoHops?.query).toBe('MATCH (a:Person)-[:R]->(b:Movie)-[:S]->(c:Country) RETURN c.name');
  });

  it('falls back to right-to-left when distances tie or are unknown', async () => {
    const tie = await rewriteDirection('MATCH (a:Person)-[:R]-(b:Movie) RETURN a.name, b.year', noSource);
    expect(tie?.query).toBe('MATCH (a:Person)<-[:R]-(b:Movie) RETURN a.name, b.year');
    const anonymous = await rewriteDirection('MATCH (a:Person)-[:R]-(:Movie) RETURN a.name', noSource);
    expect(anonymous?.query).toBe('MATCH (a:Person)<-[:R]-(:Movie) RETURN a.name');
    const anonymousLeft = await rewriteDirection('MATCH (:Person)-[:R]-(b:Movie) RETURN b.name', noSource);
    expect(anonymousLeft?.query).toBe('MATCH (:Person)<-[:R]-(b:Movie) RETURN b.name');
  });

  it('flips a directed edge to the direction the store holds', async () => {
    const table: Record<string, boolean> = {
      'Person|R|Movie': false,
      'Movie|R|Person': true,
    };
    const source = async (left: string, type: string, right: string): Promise<boolean> =>
      table[`${left}|${type}|${right}`] ?? false;
    const forward = await rewriteDirection('MATCH (a:Person)-[:R]->(b:Movie) RETURN a.name', source);
    expect(forward).toEqual({
      query: 'MATCH (a:Person)<-[:R]-(b:Movie) RETURN a.name',
      rules: ['flip-missing-store-direction'],
    });
    const backward = await rewriteDirection('MATCH (a:Person)<-[:R]-(b:Movie) RETURN a.name', source);
    expect(backward).toBeUndefined();
    const reverseTable: Record<string, boolean> = {
      'Person|R|Movie': true,
      'Movie|R|Person': false,
    };
    const reverseSource = async (left: string, type: string, right: string): Promise<boolean> =>
      reverseTable[`${left}|${type}|${right}`] ?? false;
    const reversed = await rewriteDirection('MATCH (a:Person)<-[:R]-(b:Movie) RETURN a.name', reverseSource);
    expect(reversed).toEqual({
      query: 'MATCH (a:Person)-[:R]->(b:Movie) RETURN a.name',
      rules: ['flip-missing-store-direction'],
    });
  });

  it('keeps a directed edge when the store has it or has neither direction', async () => {
    const keepCurrent = async (left: string): Promise<boolean> => left === 'Person';
    expect(await rewriteDirection('MATCH (a:Person)-[:R]->(b:Movie) RETURN a.name', keepCurrent)).toBeUndefined();
    expect(await rewriteDirection('MATCH (a:Person)-[:R]->(b:Movie) RETURN a.name', noSource)).toBeUndefined();
    expect(await rewriteDirection('MATCH (a:Person)-[:R]->(b:Movie) RETURN a.name', async () => true)).toBeUndefined();
  });

  it('defaults same-label directed edges to right-to-left when the projection cannot order them', async () => {
    const both = async (): Promise<boolean> => true;
    const role = await rewriteDirection(
      'MATCH (a:Character)-[r:killedBy]->(b:Character) RETURN a.name, b.name',
      both,
    );
    expect(role).toEqual({
      query: 'MATCH (a:Character)<-[r:killedBy]-(b:Character) RETURN a.name, b.name',
      rules: ['orient-same-label-toward-projection'],
    });
    const ordered = await rewriteDirection(
      'MATCH (a:Character)-[:killedBy]->(b:Character) RETURN a.name',
      both,
    );
    expect(ordered).toBeUndefined();
    const alreadyAligned = await rewriteDirection(
      'MATCH (a:Character)<-[:killedBy]-(b:Character) RETURN a.name, b.name',
      both,
    );
    expect(alreadyAligned).toBeUndefined();
    const mixed = await rewriteDirection(
      'MATCH (a:Person)-[:R]->(b:Movie), (c:Person)-[:R]->(d:Person) RETURN a.name',
      both,
    );
    expect(mixed).toEqual({
      query: 'MATCH (a:Person)-[:R]->(b:Movie), (c:Person)<-[:R]-(d:Person) RETURN a.name',
      rules: ['orient-same-label-toward-projection'],
    });
    const unlabelled = await rewriteDirection(
      'MATCH (a:Person)-[:R]->(b:Movie), (c)-[:R]->(d) RETURN a.name',
      both,
    );
    expect(unlabelled).toBeUndefined();
    const partial = await rewriteDirection('MATCH (a:Person)-[:R]->(b) RETURN a.name', both);
    expect(partial).toBeUndefined();
    const anonymousRight = await rewriteDirection(
      'MATCH (a:Character)-[:R]->(:Character) RETURN a.name',
      both,
    );
    expect(anonymousRight?.query).toBe('MATCH (a:Character)<-[:R]-(:Character) RETURN a.name');
    const anonymousLeft = await rewriteDirection(
      'MATCH (:Character)-[:R]->(b:Character) RETURN b.name',
      both,
    );
    expect(anonymousLeft?.query).toBe('MATCH (:Character)<-[:R]-(b:Character) RETURN b.name');
  });

  it('accepts an already-flipped single-label direction and records both rules in order', async () => {
    const table: Record<string, boolean> = {
      'Person|R|Movie': false,
      'Movie|R|Person': true,
      'Person|S|Movie': false,
      'Movie|S|Person': true,
    };
    const source = async (left: string, type: string, right: string): Promise<boolean> =>
      table[`${left}|${type}|${right}`] ?? false;
    const reversed = await rewriteDirection(
      'MATCH (a:Character)<-[:killedBy]-(b:Character) RETURN a.name',
      async () => true,
    );
    expect(reversed).toBeUndefined();
    const combined = await rewriteDirection(
      'MATCH (a:Person)-[:R]-(b:Movie), (c:Person)-[:S]->(d:Movie) RETURN a.name',
      source,
    );
    expect(combined?.rules).toEqual(['orient-undirected-toward-projection', 'flip-missing-store-direction']);
    expect(combined?.query).toBe(
      'MATCH (a:Person)<-[:R]-(b:Movie), (c:Person)<-[:S]-(d:Movie) RETURN a.name',
    );
  });
});

describe('parseProtocolMerged', () => {
  const valid = { total: 2348, passed: 1612, failures: [{ qid: 'q', graph: 'movie', outcome: 'wrong', query: 'Q' }] };

  it('parses a merged report with and without an optional query', () => {
    expect(parseProtocolMerged(JSON.stringify(valid)).failures[0]!.query).toBe('Q');
    const noQuery = { ...valid, failures: [{ qid: 'q', graph: 'movie', outcome: 'engine-error' }] };
    expect(parseProtocolMerged(JSON.stringify(noQuery)).failures[0]).toEqual({
      qid: 'q',
      graph: 'movie',
      outcome: 'engine-error',
    });
  });

  it('rejects malformed JSON and malformed fields', () => {
    expect(() => parseProtocolMerged('{')).toThrow('merged report is not JSON');
    expect(() => parseProtocolMerged('[]')).toThrow('merged: expected an object');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, total: 'x' }))).toThrow('merged.total: expected a number');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, passed: null }))).toThrow('merged.passed: expected a number');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, failures: {} }))).toThrow('merged.failures: expected an array');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, failures: [1] }))).toThrow('merged.failures[0]: expected an object');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, failures: [{ ...valid.failures[0], qid: '' }] })))
      .toThrow('merged.failures[0].qid: expected a string');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, failures: [{ ...valid.failures[0], graph: 1 }] })))
      .toThrow('merged.failures[0].graph: expected a string');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, failures: [{ ...valid.failures[0], outcome: '' }] })))
      .toThrow('merged.failures[0].outcome: expected a string');
    expect(() => parseProtocolMerged(JSON.stringify({ ...valid, failures: [{ ...valid.failures[0], query: 7 }] })))
      .toThrow('merged.failures[0].query: expected a string');
  });
});

describe('selectDirectionTargets', () => {
  it('selects the three frozen movie direction failures sorted by qid', () => {
    const targets = selectDirectionTargets(movieMerged(), movieCorpus, 'movie');
    expect(targets.map((target) => target.qid)).toEqual(['q-rev', 'q-role', 'q-undir']);
    expect(targets.map((target) => target.bucket)).toEqual([
      'relationship-reversed',
      'relationship-role-same-label',
      'relationship-undirected',
    ]);
    expect(targets[0]!.features).toEqual(['relationship-reversed']);
  });

  it('refuses missing corpus entries, duplicates, missing queries and wrong counts', () => {
    const base = movieMerged();
    expect(() => selectDirectionTargets({
      ...base,
      failures: [{ qid: 'ghost', graph: 'movie', outcome: 'wrong', query: QUERY_REV }],
    }, movieCorpus, 'movie')).toThrow('failure ghost is not in the corpus');
    expect(() => selectDirectionTargets({
      ...base,
      failures: [
        { qid: 'q-rev', graph: 'movie', outcome: 'wrong', query: QUERY_REV },
        { qid: 'q-rev', graph: 'movie', outcome: 'wrong', query: QUERY_REV },
      ],
    }, movieCorpus, 'movie')).toThrow('duplicate failure for q-rev');
    expect(() => selectDirectionTargets({
      ...base,
      failures: [{ qid: 'q-rev', graph: 'movie', outcome: 'wrong' }],
    }, movieCorpus, 'movie')).toThrow('failure q-rev has no query');
    expect(() => selectDirectionTargets({
      ...base,
      failures: [{ qid: 'q-rev', graph: 'movie', outcome: 'wrong', query: '' }],
    }, movieCorpus, 'movie')).toThrow('failure q-rev has no query');
    expect(() => selectDirectionTargets({
      ...base,
      failures: [{ qid: 'q-rev', graph: 'movie', outcome: 'wrong', query: QUERY_REV }],
    }, movieCorpus, 'movie')).toThrow('movie: selected 1 direction failures, the frozen count is 3');
  });
});

describe('runDirectionRepairGraph', () => {
  it('fixes, keeps wrong, errors and logs on the three movie targets', async () => {
    const log: string[] = [];
    const run = movieRunner();
    const report = await runDirectionRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run,
      log: (line) => log.push(line),
    });
    expect(report.kind).toBe(KIND);
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.arm).toBe(ARM);
    expect(report.graph).toBe('movie');
    expect(report.total).toBe(TOTAL);
    expect(report.baselinePassed).toBe(BASELINE_PASSED);
    expect(report.selected).toBe(3);
    expect(report.changed).toBe(3);
    expect(report.fixed).toBe(1);
    expect(report.costCny).toBe(0);
    expect(log).toEqual(['movie: 1/3 direction failures fixed (3 rewritten)']);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('q-undir')).toMatchObject({
      repaired: REWRITTEN_UNDIR,
      bucket: 'relationship-undirected',
      rules: ['orient-undirected-toward-projection'],
      reason: 'fixed',
      fixed: true,
    });
    expect(byQid.get('q-rev')).toMatchObject({
      repaired: REWRITTEN_REV,
      bucket: 'relationship-reversed',
      rules: ['flip-missing-store-direction'],
      reason: 'still-wrong',
      fixed: false,
    });
    expect(byQid.get('q-role')).toMatchObject({
      repaired: REWRITTEN_ROLE,
      bucket: 'relationship-role-same-label',
      rules: ['orient-same-label-toward-projection'],
      reason: 'engine-error',
      fixed: false,
      error: 'engine refused',
    });
  });

  it('reports non-Error throws as engine errors and stays silent without a logger', async () => {
    const report = await runDirectionRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run: movieRunner({ failWithString: 'yes' }),
    });
    expect(report.cases.find((item) => item.qid === 'q-role')!.error).toBe('engine exploded');
  });

  it('leaves a direction query unchanged when no rule can decide an edge', async () => {
    const gold = 'MATCH (n:Person)-[:knows]->(m0:Movie) RETURN n.name';
    const query = 'MATCH (a)-[:knows]->(b) RETURN a.name';
    const cases = [
      caseOf('q-u1', 'movie', gold, [['Z']]),
      caseOf('q-u2', 'movie', gold, [['Z']]),
      caseOf('q-u3', 'movie', gold, [['Z']]),
    ];
    const merged: ProtocolMerged = {
      total: TOTAL,
      passed: BASELINE_PASSED,
      failures: [
        { qid: 'q-u1', graph: 'movie', outcome: 'wrong', query },
        { qid: 'q-u2', graph: 'movie', outcome: 'wrong', query },
        { qid: 'q-u3', graph: 'movie', outcome: 'wrong', query },
      ],
    };
    const log: string[] = [];
    const run: Runner & { calls: string[] } = Object.assign(async (): Promise<EngineRows> => {
      throw new Error('must not run');
    }, { calls: [] as string[] });
    const report = await runDirectionRepairGraph({
      graph: 'movie',
      merged,
      corpus: corpusOf(cases),
      run,
      log: (line) => log.push(line),
    });
    expect(report.fixed).toBe(0);
    expect(report.changed).toBe(0);
    expect(report.cases.every((item) => item.reason === 'unchanged' && item.rules.length === 0)).toBe(true);
    expect(log).toEqual(['movie: 0/3 direction failures fixed (0 rewritten)']);
  });
});

describe('mergeDirectionReports', () => {
  it('pools the seven graphs and computes the projected accuracy and paired p', () => {
    const merged = mergeDirectionReports(sevenReports({
      movie: 2,
      politics: 10,
      fictional_character: 5,
      geography: 1,
      company: 3,
    }));
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.changed).toBe(21);
    expect(merged.fixed).toBe(21);
    expect(merged.passAfter).toBe(1633);
    expect(merged.accuracyPercent).toBe(69.5486);
    expect(merged.deltaPp).toBe(0.8944);
    expect(merged.p).toBeCloseTo(2 ** -20, 15);
    expect(merged.costCny).toBe(0);
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.cases[0]!.graph).toBe('movie');
  });

  it('rejects empty, malformed, duplicate, missing and inconsistent reports', () => {
    expect(() => mergeDirectionReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeDirectionReports([graphReport('movie', 0, { kind: 'other' as typeof KIND })]))
      .toThrow('report kind is other, expected cypher-direction-repair-graph');
    expect(() => mergeDirectionReports([graphReport('movie', 0, { schemaVersion: 2 })]))
      .toThrow('report schema 2, expected 1');
    expect(() => mergeDirectionReports([graphReport('movie', 0, { mechanism: 'other' })]))
      .toThrow(`report movie names other/${ARM}, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeDirectionReports([graphReport('movie', 0, { arm: 'other' })]))
      .toThrow(`report movie names ${MECHANISM_ID}/other, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeDirectionReports([graphReport('movie', 0), graphReport('movie', 0)]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeDirectionReports([graphReport('movie', 0)]))
      .toThrow('missing graph report(s): politics, fictional_character, geography, company, nba, flight_accident');
    expect(() => mergeDirectionReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, selected: 2 } : report
    )))).toThrow('movie: selected 2, the frozen count is 3');
    expect(() => mergeDirectionReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, cases: report.cases.slice(0, 2) } : report
    )))).toThrow('movie: 2 cases for 3 selected');
    expect(() => mergeDirectionReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, fixed: 99 } : report
    )))).toThrow('movie: declared fixed/changed disagree with the cases');
    expect(() => mergeDirectionReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, changed: 99 } : report
    )))).toThrow('movie: declared fixed/changed disagree with the cases');
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations and skips the --kg passthrough', () => {
    expect(parseArgs(['--graph', 'movie', '--merged', 'm.json', '--corpus', 'c.json'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      merged: 'm.json',
      corpus: 'c.json',
      out: DEFAULT_OUT,
    });
    expect(parseArgs([
      '--out', 'o.json', '--corpus', 'c.json', '--merged', 'm.json', '--graph', 'politics', '--kg', 'x.json',
    ])).toEqual({ kind: 'graph', graph: 'politics', merged: 'm.json', corpus: 'c.json', out: 'o.json' });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
  });

  it('rejects missing values, unknown flags, bad graphs, missing arguments and empty merge lists', () => {
    expect(() => parseArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--out', '--graph', 'movie'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--bogus'])).toThrow('unrecognized argument: --bogus');
    expect(() => parseArgs([])).toThrow('--graph is required unless --merge is given');
    expect(() => parseArgs(['--graph', 'not_a_graph', '--merged', 'm', '--corpus', 'c']))
      .toThrow('--graph must be one of movie, politics, fictional_character, geography, company, nba, flight_accident, got not_a_graph');
    expect(() => parseArgs(['--graph', 'movie'])).toThrow('--merged and --corpus are required');
    expect(() => parseArgs(['--merge', ''])).toThrow('--merge needs at least one path');
  });
});

describe('runCli', () => {
  function writeCorpus(dir: string): string {
    const rows = movieCorpus.cases.map((item) => ({
      qid: item.qid,
      graph: item.graph,
      gold_cypher: item.gold,
      nl_question: item.question,
      answer_json: JSON.stringify(item.answer),
    }));
    const path = join(dir, 'test.json');
    writeFileSync(path, JSON.stringify(rows));
    return path;
  }

  it('runs a graph report with an injected store and closes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'direction-repair-'));
    const merged = join(dir, 'merged.json');
    const corpus = writeCorpus(dir);
    const out = join(dir, 'out.json');
    writeFileSync(merged, JSON.stringify(movieMerged()));
    const log: string[] = [];
    let closes = 0;
    let storeArgs: readonly string[] = [];
    let storeEnv: NodeJS.ProcessEnv = {};
    const run = movieRunner();
    const code = await runCli(['--graph', 'movie', '--merged', merged, '--corpus', corpus, '--out', out], {
      log: (line) => log.push(line),
      openStore: (async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
        storeArgs = argv;
        storeEnv = env;
        return { run, close: async () => { closes += 1; } };
      }) as never,
      env: { CUSTOM: '1' },
    });
    expect(code).toBe(0);
    expect(closes).toBe(1);
    expect(storeArgs).toContain('--graph');
    expect(storeEnv).toEqual({ CUSTOM: '1' });
    const report = JSON.parse(readFileSync(out, 'utf8')) as DirectionGraphReport;
    expect(report.fixed).toBe(1);
    expect(report.changed).toBe(3);
    expect(log).toEqual(['movie: 1/3 direction failures fixed (3 rewritten)']);
  });

  it('merges shard reports from files and logs the pooled line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'direction-merge-'));
    const reports = sevenReports({
      movie: 2,
      politics: 10,
      fictional_character: 5,
      geography: 1,
      company: 3,
    });
    const paths = reports.map((report) => {
      const path = join(dir, `${report.graph}.json`);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    const out = join(dir, 'merged.json');
    const log: string[] = [];
    const code = await runCli(['--merge', paths.join(','), '--out', out], { log: (line) => log.push(line) });
    expect(code).toBe(0);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { fixed: number };
    expect(merged.fixed).toBe(21);
    expect(log[0]).toContain('direction repair exploration: fixed 21/80 direction failures');
    expect(log[0]).toContain('1633/2348 = 69.55% EX (+0.89pp)');
  });

  it('uses console.log by default and refuses when no store is available', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'direction-default-'));
    const paths = CYPHER_GRAPHS.map((graph) => {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(graphReport(graph, 0)));
      return path;
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCli(['--merge', paths.join(','), '--out', join(dir, 'm.json')]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    await expect(runCli(['--graph', 'movie', '--merged', 'm', '--corpus', 'c'], {
      openStore: (async () => undefined) as never,
    })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    const lines: string[] = [];
    await expect(runCli(['--graph', 'movie', '--merged', 'm', '--corpus', 'c'], {
      env: {},
      log: (line) => lines.push(line),
    })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    expect(lines).toEqual(['NEO4J_PASSWORD is required, or pass --kg for the in-process engine']);
  });

  it('runs a graph report when a runner is injected directly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'direction-run-'));
    const merged = join(dir, 'merged.json');
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'out.json');
    writeFileSync(merged, JSON.stringify(movieMerged()));
    writeFileSync(corpus, readFileSync(writeCorpus(dir), 'utf8'));
    const log: string[] = [];
    const code = await runCli(['--graph', 'movie', '--merged', merged, '--corpus', corpus, '--out', out], {
      run: movieRunner(),
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toHaveLength(1);
  });

  it('main delegates to runCli', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'direction-main-'));
    const paths = CYPHER_GRAPHS.map((graph) => {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(graphReport(graph, 0)));
      return path;
    });
    const log: string[] = [];
    expect(await main(['--merge', paths.join(','), '--out', join(dir, 'm.json')], { log: (line) => log.push(line) })).toBe(0);
    expect(log).toHaveLength(1);
  });
});

describe('constants', () => {
  it('freezes the direction bucket counts and the three direction rules', () => {
    expect(SELECTED_TOTAL).toBe(80);
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect(TARGET_BUCKETS).toEqual([
      'relationship-undirected',
      'relationship-role-same-label',
      'relationship-reversed',
      'relationship-endpoint-mismatch',
    ]);
    expect(DIRECTION_RULES).toEqual([
      'orient-undirected-toward-projection',
      'flip-missing-store-direction',
      'orient-same-label-toward-projection',
    ]);
    expect(DirectionRepairError).toBeDefined();
  });
});
