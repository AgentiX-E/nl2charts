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
  STACK_STAGES,
  TARGET_BY_GRAPH,
  TOTAL,
  RepairStackError,
  collapseUnionAggregate,
  collectStackRewrites,
  main,
  mergeRepairStackReports,
  parseArgs,
  parseProtocolMerged,
  runCli,
  runRepairStackGraph,
  selectStackTargets,
  stageStatsOf,
} from '../eval/graph/repair-stack.js';
import type {
  ProtocolMerged,
  StackGraphReport,
  StackRepairCase,
  StackRewrite,
  StackSources,
} from '../eval/graph/repair-stack.js';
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

const FILLER = 'MATCH (p:Movie) RETURN p.name';
const QUERY_LIT = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Novel'}) RETURN m.name";
const GOLD_LIT = "MATCH (n:Movie)-[:hasGenre]->(:Genre {name: 'novel'}) RETURN n.name";
const QUERY_ID = "MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: 'Novel'}) RETURN DISTINCT m.name";
const GOLD_ID = "MATCH (n:Movie)-[:hasGenre]->(g:Genre {name: 'novel'}) WITH DISTINCT n RETURN n.name";
const QUERY_DIR = "MATCH (p:Person)-[:knows]-(m:Movie {name: 'A'}) RETURN p.name";
const GOLD_DIR = "MATCH (n:Person)<-[:knows]-(:Movie {name: 'A'}) RETURN n.name";
const QUERY_UNION = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Drama'}) RETURN count(DISTINCT m) AS count UNION MATCH (m:Movie)-[:producedBy]->(:ProductionCompany {name: 'ACME'}) RETURN count(DISTINCT m) AS count";
const GOLD_UNION = 'CALL { MATCH (n:Movie)-[:hasGenre]->(g:Genre {name: \'Drama\'}) RETURN n UNION MATCH (n:Movie)-[:producedBy]->(p:ProductionCompany {name: \'ACME\'}) RETURN n } WITH DISTINCT n RETURN count(n)';
const QUERY_STILL = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Thriller'}) RETURN m.name";
const GOLD_STILL = "MATCH (n:Movie)-[:hasGenre]->(:Genre {name: 'thriller'}) RETURN n.name";
const QUERY_ENGINE = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Action'}) RETURN m.name";
const GOLD_ENGINE = "MATCH (n:Movie)-[:hasGenre]->(:Genre {name: 'action'}) RETURN n.name";
const QUERY_STR = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Horror'}) RETURN m.name";
const GOLD_STR = "MATCH (n:Movie)-[:hasGenre]->(:Genre {name: 'horror'}) RETURN n.name";

interface SpecialCase {
  readonly qid: string;
  readonly outcome: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
}

const SPECIAL: readonly SpecialCase[] = [
  { qid: 'q-lit', outcome: 'wrong', query: QUERY_LIT, gold: GOLD_LIT, answer: [['Inception']] },
  { qid: 'q-id', outcome: 'wrong', query: QUERY_ID, gold: GOLD_ID, answer: [['Inception']] },
  { qid: 'q-dir', outcome: 'wrong', query: QUERY_DIR, gold: GOLD_DIR, answer: [['Alice']] },
  { qid: 'q-union', outcome: 'wrong', query: QUERY_UNION, gold: GOLD_UNION, answer: [[7]] },
  { qid: 'q-still', outcome: 'wrong', query: QUERY_STILL, gold: GOLD_STILL, answer: [['Wanted']] },
  { qid: 'q-engine', outcome: 'engine-error', query: QUERY_ENGINE, gold: GOLD_ENGINE, answer: [['X']] },
  { qid: 'q-str', outcome: 'engine-error', query: QUERY_STR, gold: GOLD_STR, answer: [['X']] },
  { qid: 'q-unchanged', outcome: 'wrong', query: FILLER, gold: FILLER, answer: [['X']] },
];

const FILLER_COUNT = TARGET_BY_GRAPH.movie - SPECIAL.length;

function fillerQids(): readonly string[] {
  return Array.from({ length: FILLER_COUNT }, (_, index) => `f-${String(index).padStart(3, '0')}`);
}

function movieMerged(): ProtocolMerged {
  const failures = [
    ...SPECIAL.map((item) => ({
      qid: item.qid,
      graph: 'movie',
      outcome: item.outcome,
      query: item.query,
    })),
    { qid: 'q-pass', graph: 'movie', outcome: 'passed', query: FILLER },
    { qid: 'q-elsewhere', graph: 'politics', outcome: 'wrong', query: FILLER },
    ...fillerQids().map((qid) => ({ qid, graph: 'movie', outcome: 'wrong', query: FILLER })),
  ];
  return { total: TOTAL, passed: BASELINE_PASSED, failures };
}

const movieCorpus = corpusOf([
  ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
  caseOf('q-pass', 'movie', FILLER, [['X']]),
  caseOf('q-elsewhere', 'politics', FILLER, [['X']]),
  ...fillerQids().map((qid) => caseOf(qid, 'movie', FILLER, [['X']])),
]);

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Genre|name': ['novel', 'Drama', 'thriller', 'action', 'horror'],
  'ProductionCompany|name': ['ACME'],
  'Movie|name': ['A'],
};

function stackRunner(): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    const values = /^MATCH \(n:`([^`]+)`\) WHERE n\.`([^`]+)` IS NOT NULL RETURN DISTINCT n\.`([^`]+)` AS value$/.exec(statement);
    if (values !== null) {
      const key = `${values[1]}|${values[2]}`;
      const list = VALUES[key];
      if (list === undefined) throw new Error(`unexpected value lookup ${key}`);
      return { columns: ['value'], rows: list.map((value) => ({ value })) };
    }
    if (/^RETURN EXISTS \{[\s\S]*\} AS ok$/.test(statement)) {
      return { columns: ['ok'], rows: [{ ok: false }] };
    }
    if (statement.includes('WITH DISTINCT m RETURN m.name')) {
      return { columns: ['name'], rows: [{ name: 'Inception' }] };
    }
    if (statement.includes("name: 'novel'") && statement.includes('RETURN DISTINCT m.name')) {
      return { columns: ['name'], rows: [{ name: 'WRONG' }] };
    }
    if (statement.includes("name: 'novel'")) return { columns: ['name'], rows: [{ name: 'Inception' }] };
    if (statement.includes(':knows')) return { columns: ['name'], rows: [{ name: 'Alice' }] };
    if (statement.startsWith('CALL {')) return { columns: ['count(n)'], rows: [{ 'count(n)': 7 }] };
    if (statement.includes("name: 'thriller'")) return { columns: ['name'], rows: [{ name: 'WRONG' }] };
    if (statement.includes("name: 'action'")) throw new Error('engine refused');
    if (statement.includes("name: 'horror'")) throw 'engine exploded';
    return { columns: ['name'], rows: [{ name: 'WRONG' }] };
  };
  run.calls = calls;
  return run;
}

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<StackGraphReport> = {},
): StackGraphReport {
  const cases: StackRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    bucket: 'unclassified',
    features: [],
    stages: index < fixed ? (['literal-grounding'] as const) : [],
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
): StackGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('collapseUnionAggregate', () => {
  it('collapses two aggregate branches into a distinct call subquery', () => {
    const collapsed = collapseUnionAggregate(QUERY_UNION);
    expect(collapsed).toEqual({
      query: 'CALL { MATCH (m:Movie)-[:hasGenre]->(:Genre {name: \'Drama\'}) RETURN DISTINCT m AS n '
        + 'UNION MATCH (m:Movie)-[:producedBy]->(:ProductionCompany {name: \'ACME\'}) '
        + 'RETURN DISTINCT m AS n } RETURN count(n)',
      branches: 2,
      alias: 'n',
    });
  });

  it('collapses three branches and picks an alias no variable has taken', () => {
    const query = "MATCH (n:Movie), (n1:Person) RETURN count(DISTINCT n.name) UNION "
      + "MATCH (n:Movie), (n1:Person) RETURN count(DISTINCT n.name) UNION "
      + "MATCH (n:Movie), (n2:Person) RETURN count(DISTINCT n.name)";
    const collapsed = collapseUnionAggregate(query);
    expect(collapsed?.branches).toBe(3);
    expect(collapsed?.alias).toBe('n3');
    expect(collapsed?.query.endsWith('} RETURN count(n3)')).toBe(true);
  });

  it('ignores top-level UNION keywords inside quotes, backticks and nested brackets', () => {
    const escaped = collapseUnionAggregate(
      "MATCH (m:Movie {name: 'it\\'s UNION'}) RETURN count(DISTINCT m) UNION "
      + "MATCH (m:`UNION` {name: \"a UNION b\"}) RETURN count(DISTINCT m)",
    );
    expect(escaped?.branches).toBe(2);
    const nested = collapseUnionAggregate(
      'CALL { MATCH (m:Movie)-[:R]->(x) RETURN m UNION MATCH (m:Movie)-[:S]->(x) RETURN m } '
      + 'WITH m RETURN count(DISTINCT m) UNION MATCH (m:Movie) RETURN count(DISTINCT m)',
    );
    expect(nested?.branches).toBe(2);
    expect(nested?.query.startsWith('CALL { CALL { ')).toBe(true);
  });

  it('refuses UNION ALL, missing unions and malformed branches', () => {
    expect(collapseUnionAggregate('MATCH (m:Movie) RETURN m.name')).toBeUndefined();
    expect(collapseUnionAggregate(
      'MATCH (m:Movie) RETURN count(DISTINCT m) UNION ALL MATCH (m:Movie) RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(collapseUnionAggregate('MATCH (xUNION) RETURN xUNION UNIONx')).toBeUndefined();
    expect(collapseUnionAggregate(
      'MATCH (m:Movie) RETURN count(DISTINCT m) UNION',
    )).toBeUndefined();
    expect(collapseUnionAggregate(
      'RETURN count(DISTINCT m) UNION RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(collapseUnionAggregate(
      'MATCH (m:Movie) RETURN count(m) UNION MATCH (m:Movie) RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(collapseUnionAggregate(
      'MATCH (m:Movie) RETURN count(DISTINCT m) ORDER BY count '
      + 'UNION MATCH (m:Movie) RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(collapseUnionAggregate(
      'WITH 1 AS m RETURN count(DISTINCT m) UNION WITH 1 AS m RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(collapseUnionAggregate(
      'MATCH (m:Movie) RETURN count(DISTINCT z) UNION MATCH (m:Movie) RETURN count(DISTINCT z)',
    )).toBeUndefined();
  });
});

describe('collectStackRewrites', () => {
  const noDirection = async (): Promise<boolean> => false;
  const valuesSource = {
    async valuesOf(label: string, property: string): Promise<readonly string[]> {
      return VALUES[`${label}|${property}`] ?? [];
    },
  };
  const sources: StackSources = { values: valuesSource, direction: noDirection };

  it('returns no rewrite for a query no stage can decide', async () => {
    expect(await collectStackRewrites(FILLER, sources)).toEqual([]);
  });

  it('stages literal grounding then identity restoration on the grounded query', async () => {
    const rewrites = await collectStackRewrites(QUERY_ID, sources);
    expect(rewrites.map((item) => item.stage)).toEqual(['literal-grounding', 'identity-restoration']);
    expect(rewrites[0]?.query).toBe(
      "MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: 'novel'}) RETURN DISTINCT m.name",
    );
    expect(rewrites[1]?.query).toBe(
      "MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: 'novel'}) WITH DISTINCT m RETURN m.name",
    );
  });

  it('stages direction orientation and union collapse separately', async () => {
    const direction = await collectStackRewrites(QUERY_DIR, sources);
    expect(direction).toEqual([
      {
        stage: 'direction-orientation',
        query: "MATCH (p:Person)<-[:knows]-(m:Movie {name: 'A'}) RETURN p.name",
      },
    ]);
    const union = await collectStackRewrites(QUERY_UNION, sources);
    expect(union.map((item) => item.stage)).toEqual(['union-aggregate-collapse']);
    expect(union[0]?.query.startsWith('CALL { ')).toBe(true);
  });
});

describe('runRepairStackGraph', () => {
  it('fixes staged failures, records reasons and never touches a passing question', async () => {
    const log: string[] = [];
    const report = await runRepairStackGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run: stackRunner(),
      log: (line) => log.push(line),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.movie);
    expect(report.changed).toBe(7);
    expect(report.fixed).toBe(4);
    expect(log).toEqual([`movie: 4/${String(TARGET_BY_GRAPH.movie)} failures fixed (7 rewritten)`]);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('q-lit')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      stages: ['literal-grounding'],
    });
    expect(byQid.get('q-id')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      stages: ['literal-grounding', 'identity-restoration'],
    });
    expect(byQid.get('q-dir')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      stages: ['direction-orientation'],
    });
    expect(byQid.get('q-union')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      stages: ['union-aggregate-collapse'],
    });
    expect(byQid.get('q-still')).toMatchObject({ fixed: false, reason: 'still-wrong' });
    expect(byQid.get('q-engine')).toMatchObject({
      fixed: false,
      reason: 'engine-error',
      error: 'engine refused',
    });
    expect(byQid.get('q-str')).toMatchObject({
      fixed: false,
      reason: 'engine-error',
      error: 'engine exploded',
    });
    expect(byQid.get('q-unchanged')).toMatchObject({
      fixed: false,
      reason: 'unchanged',
      stages: [],
      repaired: FILLER,
    });
    expect(byQid.has('q-pass')).toBe(false);
    expect(byQid.has('q-elsewhere')).toBe(false);
    expect(stageStatsOf(report.cases)).toEqual({
      'literal-grounding': { fired: 5, fixed: 1 },
      'identity-restoration': { fired: 1, fixed: 1 },
      'direction-orientation': { fired: 1, fixed: 1 },
      'union-aggregate-collapse': { fired: 1, fixed: 1 },
    });
  });

  it('uses a silent logger by default', async () => {
    const report = await runRepairStackGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run: stackRunner(),
    });
    expect(report.fixed).toBe(4);
  });

  it('scopes a smaller graph without the movie corpus', async () => {
    const cases: CypherBenchCase[] = Array.from({ length: TARGET_BY_GRAPH.nba }, (_, index) => (
      caseOf(`n-${String(index)}`, 'nba', FILLER, [['X']])
    ));
    const failures = cases.map((item) => ({
      qid: item.qid,
      graph: 'nba',
      outcome: 'wrong',
      query: FILLER,
    }));
    const report = await runRepairStackGraph({
      graph: 'nba',
      merged: { total: TOTAL, passed: BASELINE_PASSED, failures },
      corpus: corpusOf(cases),
      run: stackRunner(),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.nba);
    expect(report.changed).toBe(0);
    expect(report.fixed).toBe(0);
  });
});

describe('selectStackTargets', () => {
  it('selects every failure of the graph, sorted by qid, with bucket features attached', () => {
    const targets = selectStackTargets(movieMerged(), movieCorpus, 'movie');
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    const qids = targets.map((item) => item.qid);
    expect(qids).toEqual([...qids].sort((left, right) => left.localeCompare(right)));
    expect(qids).toContain('q-engine');
    expect(qids).toContain('q-unchanged');
    expect(qids).not.toContain('q-pass');
    expect(qids).not.toContain('q-elsewhere');
    expect(targets.find((item) => item.qid === 'q-lit')?.bucket).toBe('literal-name-mismatch');
  });

  it('refuses missing cases, duplicates, missing queries and a drifted count', () => {
    const base: ProtocolMerged = { total: TOTAL, passed: BASELINE_PASSED, failures: [] };
    expect(() => selectStackTargets({
      ...base,
      failures: [{ qid: 'ghost', graph: 'movie', outcome: 'wrong', query: FILLER }],
    }, movieCorpus, 'movie')).toThrow('failure ghost is not in the corpus');
    expect(() => selectStackTargets({
      ...base,
      failures: [
        { qid: 'q-lit', graph: 'movie', outcome: 'wrong', query: FILLER },
        { qid: 'q-lit', graph: 'movie', outcome: 'wrong', query: FILLER },
      ],
    }, movieCorpus, 'movie')).toThrow('duplicate failure for q-lit');
    expect(() => selectStackTargets({
      ...base,
      failures: [{ qid: 'q-lit', graph: 'movie', outcome: 'wrong' }],
    }, movieCorpus, 'movie')).toThrow('failure q-lit has no query');
    expect(() => selectStackTargets({
      ...base,
      failures: [{ qid: 'q-lit', graph: 'movie', outcome: 'wrong', query: FILLER }],
    }, movieCorpus, 'movie')).toThrow(`movie: selected 1 failures, the frozen count is ${String(TARGET_BY_GRAPH.movie)}`);
  });
});

describe('parseProtocolMerged', () => {
  it('accepts a minimal report and keeps query optional', () => {
    const parsed = parseProtocolMerged(JSON.stringify({
      total: 10,
      passed: 4,
      failures: [
        { qid: 'a', graph: 'movie', outcome: 'wrong', query: 'MATCH (n) RETURN n' },
        { qid: 'b', graph: 'movie', outcome: 'engine-error' },
      ],
    }));
    expect(parsed).toEqual({
      total: 10,
      passed: 4,
      failures: [
        { qid: 'a', graph: 'movie', outcome: 'wrong', query: 'MATCH (n) RETURN n' },
        { qid: 'b', graph: 'movie', outcome: 'engine-error' },
      ],
    });
  });

  it('refuses malformed reports with the failing path', () => {
    expect(() => parseProtocolMerged('{')).toThrow('merged report is not JSON');
    expect(() => parseProtocolMerged('[]')).toThrow('merged: expected an object');
    expect(() => parseProtocolMerged('{"total":"x","passed":0,"failures":[]}')).toThrow('merged.total: expected a number');
    expect(() => parseProtocolMerged('{"total":1e999,"passed":0,"failures":[]}')).toThrow('merged.total: expected a number');
    expect(() => parseProtocolMerged('{"total":1,"passed":"x","failures":[]}')).toThrow('merged.passed: expected a number');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":{}}')).toThrow('merged.failures: expected an array');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[[]]}')).toThrow('merged.failures[0]: expected an object');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"","graph":"movie","outcome":"wrong"}]}')).toThrow('merged.failures[0].qid: expected a string');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"a","graph":"","outcome":"wrong"}]}')).toThrow('merged.failures[0].graph: expected a string');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"a","graph":"movie","outcome":""}]}')).toThrow('merged.failures[0].outcome: expected a string');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"a","graph":"movie","outcome":"wrong","query":7}]}')).toThrow('merged.failures[0].query: expected a string');
  });
});

describe('mergeRepairStackReports', () => {
  it('pools the seven graph reports and sums per-stage counts', () => {
    const merged = mergeRepairStackReports(sevenReports({ movie: 3, politics: 2 }));
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.fixed).toBe(5);
    expect(merged.changed).toBe(5);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.passAfter).toBe(BASELINE_PASSED + 5);
    expect(merged.accuracyPercent).toBe(68.8671);
    expect(merged.deltaPp).toBe(0.2129);
    expect(merged.p).toBeCloseTo(2 ** -4, 15);
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.cases[0]?.graph).toBe('movie');
    expect(merged.stageStats['literal-grounding']).toEqual({ fired: 5, fixed: 5 });
    expect(merged.stageStats['identity-restoration']).toEqual({ fired: 0, fixed: 0 });
  });

  it('refuses an empty list, wrong metadata, duplicates and missing graphs', () => {
    expect(() => mergeRepairStackReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeRepairStackReports([
      graphReport('movie', 0, { kind: 'other' as never }),
    ])).toThrow(`report kind is other, expected ${KIND}`);
    expect(() => mergeRepairStackReports([
      graphReport('movie', 0, { schemaVersion: 2 }),
    ])).toThrow(`report schema 2, expected ${SCHEMA_VERSION}`);
    expect(() => mergeRepairStackReports([
      graphReport('movie', 0, { mechanism: 'other' }),
    ])).toThrow(`report movie names other/${ARM}, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeRepairStackReports([
      graphReport('movie', 0, { arm: 'other' }),
    ])).toThrow(`report movie names ${MECHANISM_ID}/other, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeRepairStackReports([graphReport('movie'), graphReport('movie')]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeRepairStackReports([graphReport('movie')]))
      .toThrow('missing graph report(s): politics, fictional_character, geography, company, nba, flight_accident');
  });

  it('refuses reports whose declared counts disagree with their cases', () => {
    const withMovie = (overrides: Partial<StackGraphReport>): StackGraphReport[] => (
      sevenReports().map((report) => (
        report.graph === 'movie' ? graphReport('movie', 0, overrides) : report
      ))
    );
    expect(() => mergeRepairStackReports(withMovie({ selected: TARGET_BY_GRAPH.movie - 1 })))
      .toThrow(`movie: selected ${String(TARGET_BY_GRAPH.movie - 1)}, the frozen count is ${String(TARGET_BY_GRAPH.movie)}`);
    expect(() => mergeRepairStackReports(withMovie({ cases: [] })))
      .toThrow(`movie: 0 cases for ${String(TARGET_BY_GRAPH.movie)} selected`);
    expect(() => mergeRepairStackReports(withMovie({ fixed: 1 })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
    expect(() => mergeRepairStackReports(withMovie({ changed: 1 })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
  });
});

describe('parseArgs', () => {
  it('parses a graph run with the default output and skips the --kg value', () => {
    expect(parseArgs(['--graph', 'movie', '--merged', 'm.json', '--corpus', 'c.json', '--kg', 'fixture'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      merged: 'm.json',
      corpus: 'c.json',
      out: DEFAULT_OUT,
    });
  });

  it('parses a merge run and drops empty inputs', () => {
    expect(parseArgs(['--merge', 'a.json,,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
  });

  it('refuses unknown flags, missing values, empty merges and invalid graphs', () => {
    expect(() => parseArgs(['--wat'])).toThrow('unrecognized argument: --wat');
    expect(() => parseArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--out', '--merge'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--merge', ','])).toThrow('--merge needs at least one path');
    expect(() => parseArgs([])).toThrow('--graph is required unless --merge is given');
    expect(() => parseArgs(['--graph', 'galaxy', '--merged', 'm', '--corpus', 'c'])).toThrow('--graph must be one of movie, politics, fictional_character, geography, company, nba, flight_accident, got galaxy');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm'])).toThrow('--merged and --corpus are required');
  });
});

describe('runCli', () => {
  function writeMovieFiles(dir: string): { merged: string; corpus: string } {
    const merged = join(dir, 'merged.json');
    const corpus = join(dir, 'corpus.json');
    writeFileSync(merged, JSON.stringify(movieMerged()));
    writeFileSync(corpus, JSON.stringify(movieCorpus.cases.map((item) => ({
      qid: item.qid,
      graph: item.graph,
      gold_cypher: item.gold,
      nl_question: item.question,
      answer_json: JSON.stringify(item.answer),
    }))));
    return { merged, corpus };
  }

  it('runs a graph report with an injected store and closes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-stack-'));
    const { merged, corpus } = writeMovieFiles(dir);
    const out = join(dir, 'out.json');
    const log: string[] = [];
    const seen: { argv?: readonly string[]; env?: NodeJS.ProcessEnv } = {};
    let closes = 0;
    const run = stackRunner();
    const code = await runCli(['--graph', 'movie', '--merged', merged, '--corpus', corpus, '--out', out], {
      openStore: (async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
        seen.argv = argv;
        seen.env = env;
        return { run, close: async () => { closes += 1; } };
      }) as never,
      env: { CUSTOM: '1' },
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(closes).toBe(1);
    expect(seen.argv).toContain('--graph');
    expect(seen.env).toEqual({ CUSTOM: '1' });
    expect(log).toEqual([`movie: 4/${String(TARGET_BY_GRAPH.movie)} failures fixed (7 rewritten)`]);
    const report = JSON.parse(readFileSync(out, 'utf8')) as StackGraphReport;
    expect(report.kind).toBe(KIND);
    expect(report.fixed).toBe(4);
  });

  it('runs a graph report when a runner is injected directly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-stack-run-'));
    const { merged, corpus } = writeMovieFiles(dir);
    const out = join(dir, 'out.json');
    const log: string[] = [];
    const code = await runCli(['--graph', 'movie', '--merged', merged, '--corpus', corpus, '--out', out], {
      run: stackRunner(),
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toHaveLength(1);
  });

  it('merges shard reports from files and logs the pooled line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-stack-merge-'));
    const reports = sevenReports({ movie: 2, politics: 10, fictional_character: 5, geography: 1, company: 3 });
    const paths = reports.map((report) => {
      const path = join(dir, `${report.graph}.json`);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    const out = join(dir, 'merged.json');
    const log: string[] = [];
    const code = await runCli(['--merge', paths.join(','), '--out', out], {
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toEqual([
      'repair stack exploration: fixed 21/736 failures; 1633/2348 = 69.55% EX (+0.89pp), p=9.54e-7',
    ]);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { kind: string; fixed: number };
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.fixed).toBe(21);
  });

  it('uses console.log by default and refuses when no store is available', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(runCli(['--graph', 'movie', '--merged', 'm', '--corpus', 'c'], {
        env: {},
      })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
      expect(spy).toHaveBeenCalledWith('NEO4J_PASSWORD is required, or pass --kg for the in-process engine');
      await expect(runCli(['--graph', 'movie', '--merged', 'm', '--corpus', 'c'], {
        openStore: (async () => undefined) as never,
      })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    } finally {
      spy.mockRestore();
    }
  });

  it('main delegates to runCli', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-stack-main-'));
    const paths = sevenReports({ movie: 1 }).map((report) => {
      const path = join(dir, `${report.graph}.json`);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    const out = join(dir, 'merged.json');
    const code = await main(['--merge', paths.join(','), '--out', out], {
      log: () => undefined,
    });
    expect(code).toBe(0);
    expect((JSON.parse(readFileSync(out, 'utf8')) as { kind: string }).kind).toBe(MERGED_KIND);
  });
});

describe('constants', () => {
  it('freezes the stage list, totals and per-graph failure counts', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(KIND).toBe('cypher-repair-stack-graph');
    expect(MERGED_KIND).toBe('cypher-repair-stack-merged');
    expect(MECHANISM_ID).toBe('cypher-composed-zero-call-repair');
    expect(ARM).toBe('official-zero-shot-composed-repair-pass');
    expect(STACK_STAGES).toEqual([
      'literal-grounding',
      'identity-restoration',
      'direction-orientation',
      'union-aggregate-collapse',
    ]);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(SELECTED_TOTAL).toBe(736);
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect(Object.keys(TARGET_BY_GRAPH)).toEqual([...CYPHER_GRAPHS]);
  });

  it('is a RepairStackError with its own name', () => {
    const error = new RepairStackError('boom');
    expect(error.name).toBe('RepairStackError');
    expect(error.message).toBe('boom');
    expect(error).toBeInstanceOf(Error);
  });

  it('exposes typed rewrites', () => {
    const rewrites: readonly StackRewrite[] = STACK_STAGES.map((stage) => ({ stage, query: 'Q' }));
    expect(rewrites).toHaveLength(4);
  });
});
