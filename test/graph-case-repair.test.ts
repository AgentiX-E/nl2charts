import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BASELINE_PASSED,
  CASE_RULES,
  DEFAULT_OUT,
  KIND,
  MECHANISM_ID,
  MERGED_KIND,
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  TARGET_BUCKET,
  TARGET_BY_GRAPH,
  TOTAL,
  CaseRepairError,
  main,
  mergeCaseReports,
  parseArgs,
  parseProtocolMerged,
  rewriteCase,
  runCaseRepairGraph,
  runCli,
  selectCaseTargets,
} from '../eval/graph/case-repair.js';
import type {
  CaseGraphReport,
  CaseRepairCase,
  ProtocolMerged,
} from '../eval/graph/case-repair.js';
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

const FILLER = 'MATCH (m:Movie) RETURN m.name';
const QUERY_IN = "MATCH (m:Movie) WHERE m.name IN ['A', 'B'] RETURN m.name, m.year ORDER BY m.year DESC LIMIT 1";
const GOLD_IN = "MATCH (n:Movie {name: 'A'}), (m0:Movie {name: 'B'}) RETURN CASE WHEN n.year > m0.year THEN n.name ELSE m0.name END AS answer";
const QUERY_NULL = 'MATCH (p:Person) WHERE p.name IN ["C", "D"] AND p.death IS NOT NULL RETURN p.name, p.death ORDER BY p.death DESC LIMIT 1';
const GOLD_NULL = 'MATCH (n:Person {name: "C"}), (m0:Person {name: "D"}) RETURN CASE WHEN n.death > m0.death THEN n.name ELSE m0.name END AS answer';
const QUERY_BIN = "MATCH (x:Movie {name: 'E'}), (y:Movie {name: 'F'}) WHERE x.year > y.year RETURN x.name";
const GOLD_BIN = "MATCH (n:Movie {name: 'E'}), (m0:Movie {name: 'F'}) RETURN CASE WHEN n.year > m0.year THEN n.name ELSE m0.name END AS answer";
const QUERY_STILL = "MATCH (g:Genre) WHERE g.name IN ['G', 'H'] RETURN g.name, g.rank ORDER BY g.rank DESC LIMIT 1";
const GOLD_STILL = "MATCH (n:Genre {name: 'G'}), (m0:Genre {name: 'H'}) RETURN CASE WHEN n.rank > m0.rank THEN n.name ELSE m0.name END AS answer";
const QUERY_ENGINE = "MATCH (e:Event) WHERE e.name IN ['Boom', 'Bang'] RETURN e.name, e.size ORDER BY e.size DESC LIMIT 1";
const GOLD_ENGINE = "MATCH (n:Event {name: 'Boom'}), (m0:Event {name: 'Bang'}) RETURN CASE WHEN n.size > m0.size THEN n.name ELSE m0.name END AS answer";
const QUERY_UNCHANGED = "MATCH (m:Movie) WHERE m.name IN ['I', 'J'] RETURN m.name, m.year ORDER BY m.year ASC LIMIT 1";
const GOLD_UNCHANGED = "MATCH (n:Movie {name: 'I'}), (m0:Movie {name: 'J'}) RETURN CASE WHEN n.year > m0.year THEN n.name ELSE m0.name END AS answer";

const SPECIAL: readonly { qid: string; query: string; gold: string; answer: readonly (readonly unknown[])[] }[] = [
  { qid: 'q-in', query: QUERY_IN, gold: GOLD_IN, answer: [['A']] },
  { qid: 'q-null', query: QUERY_NULL, gold: GOLD_NULL, answer: [['D']] },
  { qid: 'q-bin', query: QUERY_BIN, gold: GOLD_BIN, answer: [['F']] },
  { qid: 'q-still', query: QUERY_STILL, gold: GOLD_STILL, answer: [['G']] },
  { qid: 'q-engine', query: QUERY_ENGINE, gold: GOLD_ENGINE, answer: [['Boom']] },
  { qid: 'q-unchanged', query: QUERY_UNCHANGED, gold: GOLD_UNCHANGED, answer: [['I']] },
];

function movieMerged(): ProtocolMerged {
  return {
    total: TOTAL,
    passed: BASELINE_PASSED,
    failures: [
      ...SPECIAL.map((item) => ({ qid: item.qid, graph: 'movie', outcome: 'wrong', query: item.query })),
      { qid: 'q-other', graph: 'movie', outcome: 'wrong', query: FILLER },
      { qid: 'q-pass', graph: 'movie', outcome: 'passed', query: FILLER },
      { qid: 'q-elsewhere', graph: 'politics', outcome: 'wrong', query: FILLER },
    ],
  };
}

const movieCorpus = corpusOf([
  ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
  caseOf('q-other', 'movie', FILLER, [['X']]),
  caseOf('q-pass', 'movie', FILLER, [['X']]),
  caseOf('q-elsewhere', 'politics', FILLER, [['X']]),
]);

function caseRunner(): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    if (statement.includes("{name: 'A'}), (b:Movie {name: 'B'})")) {
      return { columns: ['answer'], rows: [{ answer: 'A' }] };
    }
    if (statement.includes('{name: "C"}), (b:Person {name: "D"})')) {
      return { columns: ['answer'], rows: [{ answer: 'D' }] };
    }
    if (statement.includes("{name: 'E'}), (b:Movie {name: 'F'})")) {
      return { columns: ['answer'], rows: [{ answer: 'F' }] };
    }
    if (statement.includes("name: 'G'")) {
      return { columns: ['answer'], rows: [{ answer: 'WRONG' }] };
    }
    if (statement.includes('Boom')) throw new Error('engine refused');
    return { columns: ['answer'], rows: [{ answer: 'WRONG' }] };
  };
  run.calls = calls;
  return run;
}

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<CaseGraphReport> = {},
): CaseGraphReport {
  const cases: CaseRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    bucket: TARGET_BUCKET,
    rules: index < fixed ? (['case-from-in-list-selector'] as const) : [],
    features: [TARGET_BUCKET],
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
): CaseGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('rewriteCase', () => {
  it('rewrites an IN-list selector into a two-entity CASE projection', () => {
    expect(rewriteCase(QUERY_IN)).toEqual({
      query: "MATCH (a:Movie {name: 'A'}), (b:Movie {name: 'B'}) RETURN CASE WHEN a.year > b.year THEN a.name ELSE b.name END AS answer",
      rule: 'case-from-in-list-selector',
    });
  });

  it('keeps the literal quoting and drops a matching IS NOT NULL guard', () => {
    expect(rewriteCase(QUERY_NULL)).toEqual({
      query: 'MATCH (a:Person {name: "C"}), (b:Person {name: "D"}) RETURN CASE WHEN a.death > b.death THEN a.name ELSE b.name END AS answer',
      rule: 'case-from-in-list-selector',
    });
  });

  it('handles commas and escaped quotes inside literals and multiline whitespace', () => {
    const query = "MATCH (m:Movie)\nWHERE m.name IN ['A, Inc.', 'O\\'Brien']\nRETURN m.name, m.year\nORDER BY m.year DESC\nLIMIT 1";
    const rewritten = rewriteCase(query);
    expect(rewritten?.rule).toBe('case-from-in-list-selector');
    expect(rewritten?.query).toBe(
      "MATCH (a:Movie {name: 'A, Inc.'}), (b:Movie {name: 'O\\'Brien'}) "
      + 'RETURN CASE WHEN a.year > b.year THEN a.name ELSE b.name END AS answer',
    );
  });

  it('rewrites a binary comparison followed by the left name', () => {
    expect(rewriteCase(QUERY_BIN)).toEqual({
      query: "MATCH (a:Movie {name: 'E'}), (b:Movie {name: 'F'}) RETURN CASE WHEN a.year > b.year THEN a.name ELSE b.name END AS answer",
      rule: 'case-from-binary-comparison',
    });
  });

  it('leaves other selectors untouched', () => {
    expect(rewriteCase(QUERY_UNCHANGED)).toBeUndefined();
    expect(rewriteCase("MATCH (m:Movie) WHERE m.name IN ['A', 'B', 'C'] RETURN m.name, m.year ORDER BY m.year DESC LIMIT 1"))
      .toBeUndefined();
    expect(rewriteCase("MATCH (m:Movie) WHERE m.name IN ['A', 2] RETURN m.name, m.year ORDER BY m.year DESC LIMIT 1"))
      .toBeUndefined();
    expect(rewriteCase("MATCH (p:Person) WHERE p.name IN ['C', 'D'] AND p.other IS NOT NULL RETURN p.name, p.death ORDER BY p.death DESC LIMIT 1"))
      .toBeUndefined();
    expect(rewriteCase("MATCH (a:Movie {name: 'E'}), (b:Person {name: 'F'}) WHERE a.year > b.year RETURN a.name"))
      .toBeUndefined();
    expect(rewriteCase("MATCH (a:Movie {name: 'E'}), (b:Movie {name: 'F'}) WHERE a.year > b.year RETURN b.name"))
      .toBeUndefined();
    expect(rewriteCase('MATCH (m:Movie) RETURN m.name ORDER BY m.year DESC LIMIT 1')).toBeUndefined();
    expect(rewriteCase("match (m:Movie) where m.name in ['A', 'B'] return m.name, m.year order by m.year desc limit 1"))
      .toBeUndefined();
  });
});

describe('runCaseRepairGraph', () => {
  it('fixes both rule shapes and records reasons and unchanged selectors', async () => {
    const log: string[] = [];
    const report = await runCaseRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run: caseRunner(),
      log: (line) => log.push(line),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.movie);
    expect(report.changed).toBe(5);
    expect(report.fixed).toBe(3);
    expect(log).toEqual([`movie: 3/${String(TARGET_BY_GRAPH.movie)} case failures fixed (5 rewritten)`]);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('q-in')).toMatchObject({ fixed: true, reason: 'fixed', rules: ['case-from-in-list-selector'] });
    expect(byQid.get('q-null')).toMatchObject({ fixed: true, reason: 'fixed', rules: ['case-from-in-list-selector'] });
    expect(byQid.get('q-bin')).toMatchObject({ fixed: true, reason: 'fixed', rules: ['case-from-binary-comparison'] });
    expect(byQid.get('q-still')).toMatchObject({ fixed: false, reason: 'still-wrong' });
    expect(byQid.get('q-engine')).toMatchObject({ fixed: false, reason: 'engine-error', error: 'engine refused' });
    expect(byQid.get('q-unchanged')).toMatchObject({ fixed: false, reason: 'unchanged', rules: [], repaired: QUERY_UNCHANGED });
    expect(byQid.has('q-other')).toBe(false);
    expect(byQid.has('q-pass')).toBe(false);
    expect(byQid.has('q-elsewhere')).toBe(false);
  });

  it('uses a silent logger by default', async () => {
    const report = await runCaseRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run: caseRunner(),
    });
    expect(report.fixed).toBe(3);
  });

  it('reports a thrown string as an engine error', async () => {
    const run: Runner = async (statement: string): Promise<EngineRows> => {
      if (statement.includes("{name: 'A'}), (b:Movie {name: 'B'})")) throw 'engine exploded';
      return caseRunner()(statement);
    };
    const report = await runCaseRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      run,
    });
    expect(report.cases.find((item) => item.qid === 'q-in')).toMatchObject({
      fixed: false,
      reason: 'engine-error',
      error: 'engine exploded',
    });
    expect(report.fixed).toBe(2);
  });

  it('scopes another graph against its own frozen count', async () => {
    const cases: CypherBenchCase[] = Array.from({ length: TARGET_BY_GRAPH.nba }, (_, index) => (
      caseOf(`n-${String(index)}`, 'nba', GOLD_UNCHANGED, [['I']])
    ));
    const failures = cases.map((item) => ({
      qid: item.qid,
      graph: 'nba',
      outcome: 'wrong',
      query: QUERY_UNCHANGED,
    }));
    const report = await runCaseRepairGraph({
      graph: 'nba',
      merged: { total: TOTAL, passed: BASELINE_PASSED, failures },
      corpus: corpusOf(cases),
      run: caseRunner(),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.nba);
    expect(report.changed).toBe(0);
    expect(report.fixed).toBe(0);
  });
});

describe('selectCaseTargets', () => {
  it('selects only the graph case-omitted failures, sorted by qid', () => {
    const targets = selectCaseTargets(movieMerged(), movieCorpus, 'movie');
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    const qids = targets.map((item) => item.qid);
    expect(qids).toEqual([...qids].sort((left, right) => left.localeCompare(right)));
    expect(qids).not.toContain('q-other');
    expect(qids).not.toContain('q-pass');
    expect(qids).not.toContain('q-elsewhere');
  });

  it('refuses missing cases, duplicates, missing queries and a drifted count', () => {
    const base: ProtocolMerged = { total: TOTAL, passed: BASELINE_PASSED, failures: [] };
    expect(() => selectCaseTargets({
      ...base,
      failures: [{ qid: 'ghost', graph: 'movie', outcome: 'wrong', query: FILLER }],
    }, movieCorpus, 'movie')).toThrow('failure ghost is not in the corpus');
    expect(() => selectCaseTargets({
      ...base,
      failures: [
        { qid: 'q-in', graph: 'movie', outcome: 'wrong', query: QUERY_IN },
        { qid: 'q-in', graph: 'movie', outcome: 'wrong', query: QUERY_IN },
      ],
    }, movieCorpus, 'movie')).toThrow('duplicate failure for q-in');
    expect(() => selectCaseTargets({
      ...base,
      failures: [{ qid: 'q-in', graph: 'movie', outcome: 'wrong' }],
    }, movieCorpus, 'movie')).toThrow('failure q-in has no query');
    expect(() => selectCaseTargets({
      ...base,
      failures: [{ qid: 'q-in', graph: 'movie', outcome: 'wrong', query: QUERY_IN }],
    }, movieCorpus, 'movie')).toThrow(`movie: selected 1 case failures, the frozen count is ${String(TARGET_BY_GRAPH.movie)}`);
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

describe('mergeCaseReports', () => {
  it('pools the seven graph reports', () => {
    const merged = mergeCaseReports(sevenReports({ movie: 3, geography: 2 }));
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
  });

  it('refuses an empty list, wrong metadata, duplicates and missing graphs', () => {
    expect(() => mergeCaseReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeCaseReports([graphReport('movie', 0, { kind: 'other' as never })]))
      .toThrow(`report kind is other, expected ${KIND}`);
    expect(() => mergeCaseReports([graphReport('movie', 0, { schemaVersion: 2 })]))
      .toThrow(`report schema 2, expected ${SCHEMA_VERSION}`);
    expect(() => mergeCaseReports([graphReport('movie', 0, { mechanism: 'other' })]))
      .toThrow(`report movie names other/${ARM}, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeCaseReports([graphReport('movie', 0, { arm: 'other' })]))
      .toThrow(`report movie names ${MECHANISM_ID}/other, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeCaseReports([graphReport('movie'), graphReport('movie')]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeCaseReports([graphReport('movie')]))
      .toThrow('missing graph report(s): politics, fictional_character, geography, company, nba, flight_accident');
  });

  it('refuses reports whose declared counts disagree with their cases', () => {
    const withMovie = (overrides: Partial<CaseGraphReport>): CaseGraphReport[] => (
      sevenReports().map((report) => (
        report.graph === 'movie' ? graphReport('movie', 0, overrides) : report
      ))
    );
    expect(() => mergeCaseReports(withMovie({ selected: TARGET_BY_GRAPH.movie - 1 })))
      .toThrow(`movie: selected ${String(TARGET_BY_GRAPH.movie - 1)}, the frozen count is ${String(TARGET_BY_GRAPH.movie)}`);
    expect(() => mergeCaseReports(withMovie({ cases: [] })))
      .toThrow(`movie: 0 cases for ${String(TARGET_BY_GRAPH.movie)} selected`);
    expect(() => mergeCaseReports(withMovie({ fixed: 1 })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
    expect(() => mergeCaseReports(withMovie({ changed: 1 })))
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
    const dir = mkdtempSync(join(tmpdir(), 'case-repair-'));
    const { merged, corpus } = writeMovieFiles(dir);
    const out = join(dir, 'out.json');
    const log: string[] = [];
    const seen: { argv?: readonly string[]; env?: NodeJS.ProcessEnv } = {};
    let closes = 0;
    const code = await runCli(['--graph', 'movie', '--merged', merged, '--corpus', corpus, '--out', out], {
      openStore: (async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
        seen.argv = argv;
        seen.env = env;
        return { run: caseRunner(), close: async () => { closes += 1; } };
      }) as never,
      env: { CUSTOM: '1' },
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(closes).toBe(1);
    expect(seen.argv).toContain('--graph');
    expect(seen.env).toEqual({ CUSTOM: '1' });
    expect(log).toEqual([`movie: 3/${String(TARGET_BY_GRAPH.movie)} case failures fixed (5 rewritten)`]);
    const report = JSON.parse(readFileSync(out, 'utf8')) as CaseGraphReport;
    expect(report.kind).toBe(KIND);
    expect(report.fixed).toBe(3);
  });

  it('runs a graph report when a runner is injected directly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'case-repair-run-'));
    const { merged, corpus } = writeMovieFiles(dir);
    const out = join(dir, 'out.json');
    const log: string[] = [];
    const code = await runCli(['--graph', 'movie', '--merged', merged, '--corpus', corpus, '--out', out], {
      run: caseRunner(),
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toHaveLength(1);
  });

  it('merges shard reports from files and logs the pooled line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'case-repair-merge-'));
    const reports = sevenReports({ movie: 2, geography: 6 });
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
      'case repair exploration: fixed 8/35 case failures; 1620/2348 = 68.99% EX (+0.34pp), p=7.81e-3',
    ]);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { kind: string; fixed: number };
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.fixed).toBe(8);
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
    const dir = mkdtempSync(join(tmpdir(), 'case-repair-main-'));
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
  it('freezes the rules, totals and per-graph failure counts', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(KIND).toBe('cypher-case-repair-graph');
    expect(MERGED_KIND).toBe('cypher-case-repair-merged');
    expect(MECHANISM_ID).toBe('cypher-case-projection-repair');
    expect(ARM).toBe('official-zero-shot-case-projection-repair');
    expect(TARGET_BUCKET).toBe('case-omitted');
    expect(CASE_RULES).toEqual(['case-from-in-list-selector', 'case-from-binary-comparison']);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(SELECTED_TOTAL).toBe(35);
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect(Object.keys(TARGET_BY_GRAPH)).toEqual([...CYPHER_GRAPHS]);
  });

  it('is a CaseRepairError with its own name', () => {
    const error = new CaseRepairError('boom');
    expect(error.name).toBe('CaseRepairError');
    expect(error.message).toBe('boom');
    expect(error).toBeInstanceOf(Error);
  });
});
