import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BAR_FIXED,
  BASELINE_PASSED,
  DEFAULT_OUT,
  IDENTITY_RULES,
  KIND,
  MECHANISM_ID,
  MERGED_KIND,
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  TARGET_BUCKET,
  TARGET_BY_GRAPH,
  TOTAL,
  IdentityRepairError,
  main,
  mergeIdentityReports,
  nodeVariables,
  parseArgs,
  parseProtocolMerged,
  rewriteIdentity,
  runCli,
  runIdentityRepairGraph,
  selectIdentityTargets,
  splitClauses,
  topLevelItems,
} from '../eval/graph/identity-repair.js';
import type {
  IdentityGraphReport,
  IdentityRepairCase,
  ProtocolMerged,
} from '../eval/graph/identity-repair.js';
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

function caseOf(qid: string, graph: CypherBenchGraph, gold: string, answer: readonly (readonly unknown[])[] = []): CypherBenchCase {
  return { qid, graph, question: 'q', gold, answer };
}

function corpusOf(cases: readonly CypherBenchCase[]): CypherBenchCorpus {
  const byGraph = new Map<string, number>();
  for (const item of cases) byGraph.set(item.graph, (byGraph.get(item.graph) ?? 0) + 1);
  return { cases, byGraph };
}

const GOLD_NON = (label = 'Movie'): string =>
  `MATCH (n:${label}) WITH DISTINCT n RETURN n.name`;
const QUERY_NON = (label = 'Movie'): string =>
  `MATCH (m:${label}) RETURN DISTINCT m.name`;
const GOLD_AGG =
  'MATCH (n:Movie)-[r:hasActor]->(p:Person) WITH n, count(DISTINCT p) AS num RETURN n.name, num';
const QUERY_AGG =
  'MATCH (m:Movie)-[:hasActor]->(p:Person) RETURN m.name, count(DISTINCT p)';
const GOLD_TWO =
  'MATCH (n:Movie), (g0:Genre) WITH DISTINCT n, g0 RETURN n.name, g0.name';
const QUERY_TWO =
  'MATCH (m:Movie), (g:Genre) RETURN DISTINCT m.name, g.name';

/** The four flight_accident identity targets plus a non-target wrong and a pass. */
const flightCases: readonly CypherBenchCase[] = [
  caseOf('q-a', 'flight_accident', GOLD_NON(), [['A']]),
  caseOf('q-b', 'flight_accident', GOLD_AGG, [['B', 2]]),
  caseOf('q-c', 'flight_accident', GOLD_TWO, [['C', 'D']]),
  caseOf('q-d', 'flight_accident', GOLD_NON('Film'), [['D']]),
  caseOf('q-iconic', 'flight_accident', "MATCH (p:Person {name: 'Alice'}) RETURN p.name", [['Alice']]),
];

function flightMerged(): ProtocolMerged {
  return {
    total: TOTAL,
    passed: BASELINE_PASSED,
    failures: [
      { qid: 'q-d', graph: 'flight_accident', outcome: 'wrong', query: QUERY_NON('Film') },
      { qid: 'q-iconic', graph: 'flight_accident', outcome: 'wrong', query: "MATCH (p:Person {name: 'Bobby'}) RETURN p.name" },
      { qid: 'q-b', graph: 'flight_accident', outcome: 'wrong', query: QUERY_AGG },
      { qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: QUERY_NON() },
      { qid: 'q-c', graph: 'flight_accident', outcome: 'wrong', query: QUERY_TWO },
      { qid: 'q-pass', graph: 'flight_accident', outcome: 'passed', query: QUERY_NON() },
      { qid: 'q-engine', graph: 'flight_accident', outcome: 'engine-error' },
      { qid: 'q-other', graph: 'movie', outcome: 'wrong', query: QUERY_NON() },
    ],
  };
}

interface FakeOptions {
  readonly failPattern?: string;
  readonly failWithString?: string;
  readonly wrongRows?: boolean;
}

function fakeRunner(options: FakeOptions = {}): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    if (options.failWithString !== undefined && statement.includes(options.failWithString)) {
      throw 'engine exploded';
    }
    if (options.failPattern !== undefined && statement.includes(options.failPattern)) {
      throw new Error('engine refused');
    }
    if (options.wrongRows === true) {
      return { columns: ['name'], rows: [{ name: 'WRONG' }] };
    }
    if (statement.includes('RETURN m.name, _agg0')) {
      return { columns: ['name', '_agg0'], rows: [{ name: 'B', _agg0: 2 }] };
    }
    if (statement.includes('RETURN m.name')) {
      return { columns: ['name'], rows: [{ name: 'A' }] };
    }
    return { columns: ['name'], rows: [] };
  };
  run.calls = calls;
  return run;
}

const flightCorpus = corpusOf([
  ...flightCases,
  caseOf('q-pass', 'flight_accident', GOLD_NON()),
  caseOf('q-engine', 'flight_accident', GOLD_NON()),
  caseOf('q-other', 'movie', GOLD_NON()),
]);

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<IdentityGraphReport> = {},
): IdentityGraphReport {
  const cases: IdentityRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    ...(index < fixed ? { rule: 'with-distinct-node' as const } : {}),
    features: [TARGET_BUCKET],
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

function sevenReports(fixedByGraph: Readonly<Partial<Record<CypherBenchGraph, number>>> = {}): IdentityGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('splitClauses', () => {
  it('splits the clause keywords with their starts and trimmed bodies', () => {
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
    expect(splitClauses('MATCH (n) WHERE exists { MATCH (n) } RETURN n').map((clause) => clause.keyword))
      .toEqual(['MATCH', 'WHERE', 'RETURN']);
    expect(splitClauses('MATCH (n) RETURN n UNION MATCH (n) RETURN n').map((clause) => clause.keyword))
      .toEqual(['MATCH', 'RETURN', 'UNION', 'MATCH', 'RETURN']);
  });

  it('ignores identifiers that merely end in a keyword and returns nothing for empty text', () => {
    expect(splitClauses('XMATCH (n) RETURNMATCH n')).toEqual([]);
    expect(splitClauses('')).toEqual([]);
    expect(splitClauses('   ')).toEqual([]);
  });

  it('handles backslash escapes and unmatched quotes inside strings', () => {
    const clauses = splitClauses("MATCH (n) WHERE n.x = 'a\\' RETURN' RETURN n");
    expect(clauses.map((clause) => clause.keyword)).toEqual(['MATCH', 'WHERE', 'RETURN']);
    expect(splitClauses("MATCH (n) WHERE n.x = 'unclosed RETURN").map((clause) => clause.keyword))
      .toEqual(['MATCH', 'WHERE']);
  });
});

describe('topLevelItems', () => {
  it('splits top-level commas through brackets and quotes and drops empty items', () => {
    const items = topLevelItems('a, b.c AS d, count(DISTINCT x), [1, 2], {k: "a,b"}, , f("x\\"y")');
    expect(items).toEqual(['a', 'b.c AS d', 'count(DISTINCT x)', '[1, 2]', '{k: "a,b"}', 'f("x\\"y")']);
    expect(topLevelItems('single')).toEqual(['single']);
    expect(topLevelItems('')).toEqual([]);
    expect(topLevelItems(',,,')).toEqual([]);
  });

  it('handles escaped quotes and nested parentheses', () => {
    expect(topLevelItems("a('x\\'y', (1, 2)), b")).toEqual(["a('x\\'y', (1, 2))", 'b']);
    const trailing = "a('x" + '\\';
    expect(topLevelItems(trailing)).toEqual([trailing]);
  });
});

describe('nodeVariables', () => {
  it('collects node variables from MATCH and OPTIONAL MATCH only', () => {
    const query = 'MATCH (n:Movie {name: "x (y)"}), (m) '
      + 'OPTIONAL MATCH (:Genre)-[r:hasGenre]->(g:Genre|Film) '
      + 'WHERE (z) RETURN n, m, g';
    expect([...nodeVariables(query)].sort()).toEqual(['g', 'm', 'n']);
  });

  it('handles anonymous nodes, unlabelled nodes and queries without MATCH', () => {
    expect([...nodeVariables('MATCH (:Movie) RETURN 1')]).toEqual([]);
    expect([...nodeVariables('MATCH (n) RETURN n')]).toEqual(['n']);
    expect([...nodeVariables('RETURN 1')]).toEqual([]);
  });

  it('masks quoted text, backslashes, backticks and unterminated quotes before matching', () => {
    const query = "MATCH (n:Movie {name: 'a\\\\b', t: \"x\\\"y\", b: `z`}) RETURN n";
    expect([...nodeVariables(query)]).toEqual(['n']);
    expect([...nodeVariables("MATCH (n:Movie {name: 'unterminated) RETURN n")]).toEqual([]);
  });
});

describe('rewriteIdentity', () => {
  it('rewrites a DISTINCT property projection into a node-distinct WITH', () => {
    expect(rewriteIdentity('MATCH (m:Movie) RETURN DISTINCT m.name ORDER BY m.year DESC LIMIT 5')).toEqual({
      query: 'MATCH (m:Movie) WITH DISTINCT m RETURN m.name ORDER BY m.year DESC LIMIT 5',
      rule: 'with-distinct-node',
    });
    expect(rewriteIdentity('MATCH (m:Movie)-[:hasActor]->(p:Person) RETURN m.name, count(DISTINCT p) ORDER BY m.name LIMIT 3')).toEqual({
      query: 'MATCH (m:Movie)-[:hasActor]->(p:Person) WITH m, count(DISTINCT p) AS _agg0 RETURN m.name, _agg0 ORDER BY m.name LIMIT 3',
      rule: 'group-by-node',
    });
    expect(rewriteIdentity('MATCH (m:Movie) RETURN DISTINCT m.name')).toEqual({
      query: 'MATCH (m:Movie) WITH DISTINCT m RETURN m.name',
      rule: 'with-distinct-node',
    });
    expect(rewriteIdentity('match (m:Movie) return distinct m.name, m.year AS y')).toEqual({
      query: 'match (m:Movie) WITH DISTINCT m RETURN m.name, m.year AS y',
      rule: 'with-distinct-node',
    });
  });

  it('rewrites an aggregate grouped by a property into a node-grouped WITH', () => {
    expect(rewriteIdentity('MATCH (m:Movie)-[:hasActor]->(p:Person) RETURN m.name, count(DISTINCT p)')).toEqual({
      query: 'MATCH (m:Movie)-[:hasActor]->(p:Person) WITH m, count(DISTINCT p) AS _agg0 RETURN m.name, _agg0',
      rule: 'group-by-node',
    });
    expect(rewriteIdentity('MATCH (m:Movie)-[:hasActor]->(p:Person) RETURN DISTINCT m.name, count(DISTINCT p) AS cnt')).toEqual({
      query: 'MATCH (m:Movie)-[:hasActor]->(p:Person) WITH m, count(DISTINCT p) AS cnt RETURN m.name, cnt',
      rule: 'group-by-node',
    });
    expect(rewriteIdentity('MATCH (m:Movie) RETURN m.name, count(DISTINCT m), count(DISTINCT m) AS n')).toEqual({
      query: 'MATCH (m:Movie) WITH m, count(DISTINCT m) AS _agg0, count(DISTINCT m) AS n RETURN m.name, _agg0, n',
      rule: 'group-by-node',
    });
  });

  it('adds the node key to an existing aggregate WITH clause', () => {
    const query = 'MATCH (l:Lake)-[:locatedIn]->(c:Country) WITH l.name AS lake, count(DISTINCT c) AS countryCount RETURN lake, countryCount';
    expect(rewriteIdentity(query)).toEqual({
      query: 'MATCH (l:Lake)-[:locatedIn]->(c:Country) WITH l, l.name AS lake, count(DISTINCT c) AS countryCount RETURN lake, countryCount',
      rule: 'with-aggregate-group-by-node',
    });
    const distinct = 'MATCH (l:Lake) WITH DISTINCT l.name AS lake, count(DISTINCT l) AS n RETURN lake, n';
    expect(rewriteIdentity(distinct)).toEqual({
      query: 'MATCH (l:Lake) WITH DISTINCT l, l.name AS lake, count(DISTINCT l) AS n RETURN lake, n',
      rule: 'with-aggregate-group-by-node',
    });
  });

  it('refuses queries without a supported shape or without a bound node variable', () => {
    expect(rewriteIdentity('MATCH (m:Movie) WHERE m.name = \'x\'')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) RETURN DISTINCT m.name UNION MATCH (n:Movie) RETURN DISTINCT n.name')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) RETURN m.name')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) RETURN DISTINCT x.name')).toBeUndefined();
    expect(rewriteIdentity(QUERY_TWO)).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) RETURN DISTINCT m.name, 1')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) WITH m RETURN DISTINCT m.name')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) WITH m RETURN DISTINCT m.name, count(DISTINCT m)')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) RETURN count(DISTINCT m)')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) RETURN DISTINCT x.name, count(DISTINCT m)')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) WITH toLower(m.name) AS nm, count(DISTINCT m) AS n RETURN nm, n')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie), (p:Person) WITH m.name AS a, p.name AS b, count(DISTINCT m) AS n RETURN a, b, n')).toBeUndefined();
    expect(rewriteIdentity('MATCH (m:Movie) WITH q.name AS a, count(DISTINCT m) AS n RETURN a, n')).toBeUndefined();
  });
});

describe('parseProtocolMerged', () => {
  it('parses the fields the arm reads and accepts an optional query', () => {
    const text = JSON.stringify({
      total: 2348,
      passed: 1612,
      failures: [{ qid: 'a', graph: 'movie', outcome: 'wrong', query: 'Q' }, { qid: 'b', graph: 'movie', outcome: 'passed' }],
    });
    const merged = parseProtocolMerged(text);
    expect(merged.total).toBe(2348);
    expect(merged.passed).toBe(1612);
    expect(merged.failures[0]).toEqual({ qid: 'a', graph: 'movie', outcome: 'wrong', query: 'Q' });
    expect(merged.failures[1]).toEqual({ qid: 'b', graph: 'movie', outcome: 'passed' });
  });

  it('rejects malformed JSON, roots, numbers, failures and failure fields', () => {
    expect(() => parseProtocolMerged('{')).toThrow(IdentityRepairError);
    expect(() => parseProtocolMerged('[]')).toThrow('merged: expected an object');
    expect(() => parseProtocolMerged('null')).toThrow('merged: expected an object');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 'x', passed: 1, failures: [] }))).toThrow('merged.total: expected a number');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: null, failures: [] }))).toThrow('merged.passed: expected a number');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: 1, failures: {} }))).toThrow('merged.failures: expected an array');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: 1, failures: [1] }))).toThrow('merged.failures[0]: expected an object');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: 1, failures: [{ qid: 1, graph: 'g', outcome: 'wrong' }] })))
      .toThrow('merged.failures[0].qid: expected a string');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: 1, failures: [{ qid: 'a', graph: '', outcome: 'wrong' }] })))
      .toThrow('merged.failures[0].graph: expected a string');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: 1, failures: [{ qid: 'a', graph: 'g', outcome: 1 }] })))
      .toThrow('merged.failures[0].outcome: expected a string');
    expect(() => parseProtocolMerged(JSON.stringify({ total: 1, passed: 1, failures: [{ qid: 'a', graph: 'g', outcome: 'wrong', query: 1 }] })))
      .toThrow('merged.failures[0].query: expected a string');
  });
});

describe('selectIdentityTargets', () => {
  it('selects, sorts and filters the graph identity failures and keeps their features', () => {
    const targets = selectIdentityTargets(flightMerged(), flightCorpus, 'flight_accident');
    expect(targets.map((target) => target.qid)).toEqual(['q-a', 'q-b', 'q-c', 'q-d']);
    expect(targets.every((target) => target.features.includes(TARGET_BUCKET))).toBe(true);
    expect(targets[0]!.gold).toBe(GOLD_NON());
  });

  it('rejects an unknown corpus case, a duplicate failure, a missing query and an empty query', () => {
    const base = flightMerged();
    const unknown = { ...base, failures: [...base.failures, { qid: 'missing', graph: 'flight_accident', outcome: 'wrong', query: 'Q' }] };
    expect(() => selectIdentityTargets(unknown, flightCorpus, 'flight_accident')).toThrow('failure missing is not in the corpus');
    const duplicate = { ...base, failures: [...base.failures, { qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: QUERY_NON() }] };
    expect(() => selectIdentityTargets(duplicate, flightCorpus, 'flight_accident')).toThrow('duplicate failure for q-a');
    const noQuery = {
      ...base,
      failures: base.failures.map((failure) => (failure.qid === 'q-a' ? { qid: 'q-a', graph: 'flight_accident', outcome: 'wrong' } : failure)),
    };
    expect(() => selectIdentityTargets(noQuery, flightCorpus, 'flight_accident')).toThrow('failure q-a has no query');
    const emptyQuery = {
      ...base,
      failures: base.failures.map((failure) => (failure.qid === 'q-a' ? { ...failure, query: '' } : failure)),
    };
    expect(() => selectIdentityTargets(emptyQuery, flightCorpus, 'flight_accident')).toThrow('failure q-a has no query');
  });

  it('refuses when the selected count differs from the frozen count', () => {
    const base = flightMerged();
    const short = { ...base, failures: base.failures.filter((failure) => failure.qid !== 'q-d') };
    expect(() => selectIdentityTargets(short, flightCorpus, 'flight_accident'))
      .toThrow('flight_accident: selected 3 identity failures, the frozen count is 4');
  });
});

describe('runIdentityRepairGraph', () => {
  it('rewrites, executes and classifies the four targets without touching the pass', async () => {
    const log: string[] = [];
    const run = fakeRunner({ failPattern: ':Film' });
    const report = await runIdentityRepairGraph({
      graph: 'flight_accident',
      merged: flightMerged(),
      corpus: flightCorpus,
      run,
      log: (line) => log.push(line),
    });
    expect(report.selected).toBe(4);
    expect(report.changed).toBe(3);
    expect(report.fixed).toBe(2);
    expect(report.costCny).toBe(0);
    expect(report.cases.map((item) => [item.qid, item.reason, item.rule])).toEqual([
      ['q-a', 'fixed', 'with-distinct-node'],
      ['q-b', 'fixed', 'group-by-node'],
      ['q-c', 'unchanged', undefined],
      ['q-d', 'engine-error', 'with-distinct-node'],
    ]);
    expect(report.cases[3]!.error).toBe('engine refused');
    expect(log).toEqual(['flight_accident: 2/4 identity failures fixed (3 rewritten)']);
    expect(run.calls).toEqual([
      'MATCH (m:Movie) WITH DISTINCT m RETURN m.name',
      'MATCH (m:Movie)-[:hasActor]->(p:Person) WITH m, count(DISTINCT p) AS _agg0 RETURN m.name, _agg0',
      'MATCH (m:Film) WITH DISTINCT m RETURN m.name',
    ]);
  });

  it('marks rewritten disagreements as still-wrong and string throws as engine-errors', async () => {
    const silent = await runIdentityRepairGraph({
      graph: 'flight_accident',
      merged: flightMerged(),
      corpus: flightCorpus,
      run: fakeRunner({ wrongRows: true, failWithString: ':Film' }),
    });
    expect(silent.fixed).toBe(0);
    expect(silent.cases[0]!.reason).toBe('still-wrong');
    expect(silent.cases[1]!.reason).toBe('still-wrong');
    expect(silent.cases[3]!.reason).toBe('engine-error');
    expect(silent.cases[3]!.error).toBe('engine exploded');
  });
});

describe('mergeIdentityReports', () => {
  it('pools the seven graphs and computes the projected accuracy and paired p', () => {
    const merged = mergeIdentityReports(sevenReports({
      movie: 25,
      fictional_character: 17,
      company: 12,
      geography: 16,
      nba: 7,
      politics: 7,
      flight_accident: 2,
    }));
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.fixed).toBe(86);
    expect(merged.passAfter).toBe(1698);
    expect(merged.accuracyPercent).toBe(72.3169);
    expect(merged.deltaPp).toBe(3.6627);
    expect(merged.barFixed).toBe(BAR_FIXED);
    expect(merged.verdict).toBe('cleared');
    expect(merged.p).toBeCloseTo(2 ** -85, 25);
    expect(merged.costCny).toBe(0);
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.cases[0]!.graph).toBe('movie');
  });

  it('applies the 24-fix bar at the boundary', () => {
    const exact = mergeIdentityReports(sevenReports({ movie: 24 }));
    expect(exact.fixed).toBe(BAR_FIXED);
    expect(exact.verdict).toBe('cleared');
    expect(exact.barFixed).toBe(24);
    expect(exact.passAfter).toBe(1636);
    expect(exact.accuracyPercent).toBe(69.6763);
    const below = mergeIdentityReports(sevenReports({ movie: 23 }));
    expect(below.fixed).toBe(23);
    expect(below.verdict).toBe('not-cleared');
  });

  it('rejects empty, malformed, duplicate, missing and inconsistent reports', () => {
    expect(() => mergeIdentityReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeIdentityReports([graphReport('movie', 0, { kind: 'other' as typeof KIND })]))
      .toThrow('report kind is other, expected cypher-identity-repair-graph');
    expect(() => mergeIdentityReports([graphReport('movie', 0, { schemaVersion: 2 })]))
      .toThrow('report schema 2, expected 1');
    expect(() => mergeIdentityReports([graphReport('movie', 0, { mechanism: 'other' })]))
      .toThrow(`report movie names other/${ARM}, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeIdentityReports([graphReport('movie', 0, { arm: 'other' })]))
      .toThrow(`report movie names ${MECHANISM_ID}/other, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeIdentityReports([graphReport('movie', 0), graphReport('movie', 0)]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeIdentityReports([graphReport('movie', 0)]))
      .toThrow('missing graph report(s): politics, fictional_character, geography, company, nba, flight_accident');
    expect(() => mergeIdentityReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, selected: 3 } : report
    )))).toThrow('movie: selected 3, the frozen count is 25');
    expect(() => mergeIdentityReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, cases: report.cases.slice(0, 24) } : report
    )))).toThrow('movie: 24 cases for 25 selected');
    expect(() => mergeIdentityReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, fixed: 999 } : report
    )))).toThrow('movie: declared fixed/changed disagree with the cases');
    expect(() => mergeIdentityReports(sevenReports().map((report) => (
      report.graph === 'movie' ? { ...report, changed: 999 } : report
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
      '--out', 'o.json', '--corpus', 'c.json', '--merged', 'm.json', '--graph', 'nba', '--kg', 'x.json',
    ])).toEqual({ kind: 'graph', graph: 'nba', merged: 'm.json', corpus: 'c.json', out: 'o.json' });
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
    const rows = flightCorpus.cases.map((item) => ({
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
    const dir = mkdtempSync(join(tmpdir(), 'identity-repair-'));
    const merged = join(dir, 'merged.json');
    const corpus = writeCorpus(dir);
    const out = join(dir, 'out.json');
    writeFileSync(merged, JSON.stringify(flightMerged()));
    const log: string[] = [];
    let closes = 0;
    let storeArgs: readonly string[] = [];
    let storeEnv: NodeJS.ProcessEnv = {};
    const run = fakeRunner({ failPattern: ':Film' });
    const code = await runCli(['--graph', 'flight_accident', '--merged', merged, '--corpus', corpus, '--out', out], {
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
    const report = JSON.parse(readFileSync(out, 'utf8')) as IdentityGraphReport;
    expect(report.fixed).toBe(2);
    expect(log).toEqual(['flight_accident: 2/4 identity failures fixed (3 rewritten)']);
  });

  it('merges shard reports from files and logs the pooled line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-merge-'));
    const reports = sevenReports({
      movie: 25,
      fictional_character: 17,
      company: 12,
      geography: 16,
      nba: 7,
      politics: 7,
      flight_accident: 2,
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
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { fixed: number; verdict?: string };
    expect(merged.fixed).toBe(86);
    expect(merged.verdict).toBe('cleared');
    expect(log[0]).toContain('identity repair: fixed 86/153');
    expect(log[0]).toContain('1698/2348 = 72.32% EX (+3.66pp)');
    expect(log[0]).toContain('verdict cleared');
  });

  it('uses console.log by default and refuses when no store is available', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-default-'));
    const paths = CYPHER_GRAPHS.map((graph, index) => {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(graphReport(graph, index === 0 ? 1 : 0)));
      return path;
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCli(['--merge', paths.join(','), '--out', join(dir, 'm.json')]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    await expect(runCli(['--graph', 'flight_accident', '--merged', 'm', '--corpus', 'c'], {
      openStore: (async () => undefined) as never,
    })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    const lines: string[] = [];
    await expect(runCli(['--graph', 'flight_accident', '--merged', 'm', '--corpus', 'c'], {
      env: {},
      log: (line) => lines.push(line),
    })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    expect(lines).toEqual(['NEO4J_PASSWORD is required, or pass --kg for the in-process engine']);
  });

  it('runs a graph report when a runner is injected directly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-run-'));
    const merged = join(dir, 'merged.json');
    const corpus = join(dir, 'corpus.json');
    const out = join(dir, 'out.json');
    writeFileSync(merged, JSON.stringify(flightMerged()));
    writeFileSync(corpus, readFileSync(writeCorpus(dir), 'utf8'));
    const log: string[] = [];
    const code = await runCli(['--graph', 'flight_accident', '--merged', merged, '--corpus', corpus, '--out', out], {
      run: fakeRunner({ failPattern: ':Film' }),
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toHaveLength(1);
  });

  it('main delegates to runCli', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-main-'));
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
  it('freezes the identity target counts and the three identity rules', () => {
    expect(SELECTED_TOTAL).toBe(153);
    expect(BAR_FIXED).toBe(24);
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect(IDENTITY_RULES).toEqual(['with-distinct-node', 'group-by-node', 'with-aggregate-group-by-node']);
  });
});
