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
  STAGES,
  TARGET_BY_GRAPH,
  TOTAL,
  ResidualRepairError,
  collectResidualCandidates,
  enumerateDirectionVariants,
  groundLiteralDisambiguated,
  main,
  mergeResidualReports,
  parseArgs,
  repairLiteralsDisambiguated,
  runCli,
  runResidualRepairGraph,
  selectResidualTargets,
  stageStatsOf,
} from '../eval/graph/residual-repair.js';
import type {
  ResidualCandidate,
  ResidualGraphReport,
  ResidualRepairCase,
  ResidualSources,
} from '../eval/graph/residual-repair.js';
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

const Q_SHAPE = 'MATCH (a:Alpha) RETURN count(DISTINCT a.name)';
const Q_IDENTITY = 'MATCH (i:Id)-[:R]->(j:Other) RETURN i.name, count(DISTINCT j)';
const Q_DISAMBIG = "MATCH (g:Genre {name: 'adventure'}) RETURN g.name";
const Q_DIRECTION = 'MATCH (a:Dir)-[:R]-(b:Movie) RETURN DISTINCT a.name';
const Q_STILL = 'MATCH (s:Still) RETURN count(DISTINCT s.name)';
const Q_ENGINE = 'MATCH (e:Engine) RETURN count(DISTINCT e.name)';
const Q_UNCHANGED = 'MATCH (z:Zed) RETURN 1';

interface SpecialCase {
  readonly qid: string;
  readonly outcome: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
}

const SPECIAL: readonly SpecialCase[] = [
  { qid: 'q-shape', outcome: 'wrong', query: Q_SHAPE, gold: Q_SHAPE, answer: [[2]] },
  { qid: 'q-identity', outcome: 'wrong', query: Q_IDENTITY, gold: Q_IDENTITY, answer: [['X', 1]] },
  { qid: 'q-disambig', outcome: 'wrong', query: Q_DISAMBIG, gold: Q_DISAMBIG, answer: [['adventure film']] },
  { qid: 'q-dir', outcome: 'wrong', query: Q_DIRECTION, gold: Q_DIRECTION, answer: [['A']] },
  { qid: 'q-still', outcome: 'wrong', query: Q_STILL, gold: Q_STILL, answer: [['Z']] },
  { qid: 'q-engine', outcome: 'engine-error', query: Q_ENGINE, gold: Q_ENGINE, answer: [[1]] },
  { qid: 'q-unchanged', outcome: 'wrong', query: Q_UNCHANGED, gold: Q_UNCHANGED, answer: [[1]] },
];

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Genre|name': ['adventure film', 'adventure game', 'adventure fiction'],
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

function movieMerged(overrides: Partial<ProtocolMerged> = {}): ProtocolMerged {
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
  return { total: TOTAL, passed: BASELINE_PASSED, failures, ...overrides };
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
    if (statement.includes('WITH DISTINCT a RETURN count(DISTINCT a)')) {
      return { columns: ['count(DISTINCT a)'], rows: [{ 'count(DISTINCT a)': 2 }] };
    }
    if (statement.includes('WITH i, count(DISTINCT j) AS _agg0 RETURN i.name, _agg0')) {
      return { columns: ['i.name', '_agg0'], rows: [{ 'i.name': 'X', _agg0: 1 }] };
    }
    if (statement.includes("{name: 'adventure film'}") && statement.includes('WITH DISTINCT g RETURN g.name')) {
      return { columns: ['g.name'], rows: [{ 'g.name': 'adventure film' }] };
    }
    if (statement.includes('-[:R]->(b:Movie)') && statement.includes('WITH DISTINCT a RETURN a.name')) {
      return { columns: ['a.name'], rows: [{ 'a.name': 'A' }] };
    }
    if (statement.includes('e:Engine')) throw new Error('boom');
    return { columns: ['name'], rows: [{ name: 'WRONG' }] };
  };
  run.calls = calls;
  return run;
}

function sourcesOf(values: Readonly<Record<string, readonly string[]>> = VALUES): ResidualSources {
  return {
    values: {
      async valuesOf(label: string, property: string): Promise<readonly string[]> {
        return values[`${label}|${property}`] ?? [];
      },
    },
    direction: async (): Promise<boolean> => false,
  };
}

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<ResidualGraphReport> = {},
): ResidualGraphReport {
  const cases: ResidualRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    bucket: 'unclassified',
    features: [],
    rules: index < fixed ? ['count-node-projection'] : [],
    stage: index < fixed ? ('shape-rule' as const) : ('shape-rule' as const),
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
): ResidualGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('constants', () => {
  it('freezes the residual target counts and mechanism identity', () => {
    expect(SELECTED_TOTAL).toBe(268);
    expect(STAGES).toEqual([
      'shape-rule',
      'literal-grounding',
      'literal-disambiguation',
      'identity-restoration',
      'direction-orientation',
      'direction-enumeration',
    ]);
    expect(TARGET_BY_GRAPH).toEqual({
      movie: 40,
      politics: 58,
      fictional_character: 57,
      geography: 33,
      company: 48,
      nba: 19,
      flight_accident: 13,
    });
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect([DEFAULT_OUT, KIND, MERGED_KIND, MECHANISM_ID, ARM]).toEqual([
      'eval/out/residual-repair.json',
      'cypher-residual-repair-graph',
      'cypher-residual-repair-merged',
      'cypher-composed-residual-repair',
      'official-zero-shot-composed-residual-repair',
    ]);
  });
});

describe('groundLiteralDisambiguated', () => {
  it('abstains when the value is stored verbatim or the ladder already resolves', () => {
    expect(groundLiteralDisambiguated('adventure film', VALUES['Genre|name'] as readonly string[])).toBeUndefined();
    expect(groundLiteralDisambiguated('Adventure Film', VALUES['Genre|name'] as readonly string[])).toBeUndefined();
  });

  it('picks the minimal extension deterministically among ambiguous affixes', () => {
    expect(groundLiteralDisambiguated('adventure', ['adventure game', 'adventure fiction', 'adventure film']))
      .toBe('adventure film');
    expect(groundLiteralDisambiguated('ab', ['ab game', 'ab film'])).toBe('ab film');
    expect(groundLiteralDisambiguated('z', ['zz', 'zzz'])).toBeUndefined();
    expect(groundLiteralDisambiguated('alpha', ['alpha x y z', 'alpha x', 'alpha y'])).toBe('alpha x');
    expect(groundLiteralDisambiguated('nothing', ['alpha', 'beta'])).toBeUndefined();
  });

  it('matches through stop-word folding and treats duplicates as one candidate', () => {
    expect(groundLiteralDisambiguated('a novel', ['novel drama', 'novel film'])).toBe('novel film');
    expect(groundLiteralDisambiguated('the thing', ['thing film', 'thing film'])).toBeUndefined();
    expect(groundLiteralDisambiguated('', ['a', 'b'])).toBeUndefined();
  });
});

describe('repairLiteralsDisambiguated', () => {
  it('returns the query unchanged when no literal has an ambiguous affix', async () => {
    const out = await repairLiteralsDisambiguated('MATCH (n:Zed) RETURN 1', sourcesOf().values);
    expect(out).toEqual({ query: 'MATCH (n:Zed) RETURN 1', edits: [] });
    const exact = await repairLiteralsDisambiguated(
      "MATCH (g:Genre {name: 'adventure film'}) RETURN g.name",
      sourcesOf().values,
    );
    expect(exact.edits).toEqual([]);
  });

  it('replaces ambiguous literals once per label/property/literal and escapes quotes', async () => {
    const out = await repairLiteralsDisambiguated(
      "MATCH (g:Genre {name: 'adventure'}), (h:Genre {name: 'adventure'}) RETURN g.name, h.name",
      sourcesOf().values,
    );
    expect(out.edits).toEqual([{ literal: 'adventure', replacement: 'adventure film' }]);
    expect(out.query).toBe(
      "MATCH (g:Genre {name: 'adventure film'}), (h:Genre {name: 'adventure film'}) RETURN g.name, h.name",
    );
    const quoted = await repairLiteralsDisambiguated(
      "MATCH (g:Genre {name: 'adventure'}) WHERE g.note = 'it''s' RETURN g.name",
      sourcesOf({ 'Genre|name': ["it's film", 'it\'s game', 'it\'s show'] }).values,
    );
    expect(quoted.edits).toEqual([]);
  });

  it('escapes single quotes in the replacement value', async () => {
    const out = await repairLiteralsDisambiguated(
      "MATCH (g:Genre {name: 'x'}) RETURN g.name",
      sourcesOf({ 'Genre|name': ["x's film", "x's game"] }).values,
    );
    expect(out.query).toContain("'x\\'s film'");
  });

  it('leaves literals the fixed ladder already resolves untouched and dedups repeated keys', async () => {
    const out = await repairLiteralsDisambiguated(
      "MATCH (g:Genre {name: 'Adventure Film'}), (h:Genre {name: 'Adventure Film'}) RETURN g.name, h.name",
      sourcesOf().values,
    );
    expect(out).toEqual({
      query: "MATCH (g:Genre {name: 'Adventure Film'}), (h:Genre {name: 'Adventure Film'}) RETURN g.name, h.name",
      edits: [],
    });
  });

  it('skips literals without a bound label or property', async () => {
    const out = await repairLiteralsDisambiguated(
      "MATCH (g) WHERE g.name <> 'adventure' RETURN g.name",
      sourcesOf().values,
    );
    expect(out.edits).toEqual([]);
  });
});

describe('enumerateDirectionVariants', () => {
  it('returns nothing without undirected relationships or beyond the cap', () => {
    expect(enumerateDirectionVariants('MATCH (a)-[:R]->(b) RETURN a')).toEqual([]);
    expect(enumerateDirectionVariants('MATCH (a)-[:R]-(b)-[:S]-(c)-[:T]-(d) RETURN a')).toEqual([]);
    expect(enumerateDirectionVariants('MATCH (a) RETURN a')).toEqual([]);
  });

  it('enumerates every orientation of one and two undirected relationships', () => {
    const one = enumerateDirectionVariants('MATCH (a:A)-[:R]-(b:B) RETURN a');
    expect(one).toEqual([
      'MATCH (a:A)-[:R]->(b:B) RETURN a',
      'MATCH (a:A)<-[:R]-(b:B) RETURN a',
    ]);
    const two = enumerateDirectionVariants('MATCH (a)-[:R]-(b)-[:S]-(c) RETURN a');
    expect(two).toEqual([
      'MATCH (a)-[:R]->(b)-[:S]->(c) RETURN a',
      'MATCH (a)<-[:R]-(b)-[:S]->(c) RETURN a',
      'MATCH (a)-[:R]->(b)<-[:S]-(c) RETURN a',
      'MATCH (a)<-[:R]-(b)<-[:S]-(c) RETURN a',
    ]);
  });

  it('ignores arrow-like text inside quotes and respects a custom cap', () => {
    expect(enumerateDirectionVariants("MATCH (a {name: '-[:R]-'})-[:S]-(b) RETURN a")).toEqual([
      "MATCH (a {name: '-[:R]-'})-[:S]->(b) RETURN a",
      "MATCH (a {name: '-[:R]-'})<-[:S]-(b) RETURN a",
    ]);
    expect(enumerateDirectionVariants('MATCH (a)-[:R]-(b)-[:S]-(c) RETURN a', 1)).toEqual([]);
  });
});

describe('collectResidualCandidates', () => {
  it('emits shape candidates and composed stages on the original query', async () => {
    const shape = await collectResidualCandidates(Q_SHAPE, sourcesOf());
    expect(shape.map((item) => item.stage)).toEqual(['shape-rule', 'shape-rule']);
    expect(shape[1]).toMatchObject({
      stage: 'shape-rule',
      rules: ['count-node-projection', 'distinct-node-wrap'],
    });

    const identity = await collectResidualCandidates(Q_IDENTITY, sourcesOf());
    expect(identity).toEqual([
      {
        query: 'MATCH (i:Id)-[:R]->(j:Other) WITH i, count(DISTINCT j) AS _agg0 RETURN i.name, _agg0',
        rules: [],
        stage: 'identity-restoration',
      },
    ]);
  });

  it('chains literal grounding then disambiguation then identity then directions', async () => {
    const disambig = await collectResidualCandidates(Q_DISAMBIG, sourcesOf());
    expect(disambig.map((item) => item.stage)).toEqual([
      'shape-rule',
      'literal-disambiguation',
      'shape-rule',
      'literal-disambiguation',
      'literal-disambiguation',
    ]);
    expect(disambig[1]?.query).toContain("'adventure film'");

    const direction = await collectResidualCandidates(Q_DIRECTION, sourcesOf());
    const stages = direction.map((item) => item.stage);
    expect(stages).toContain('direction-orientation');
    expect(stages).toContain('direction-enumeration');
    expect(direction.some((item) => item.query === 'MATCH (a:Dir)-[:R]->(b:Movie) WITH DISTINCT a RETURN a.name'))
      .toBe(true);
  });

  it('emits a literal-grounding candidate when the fixed ladder resolves a near literal', async () => {
    const cs = await collectResidualCandidates("MATCH (g:Genre {name: 'Adventure Film'}) RETURN g.name", sourcesOf());
    expect(cs.some((item) => item.stage === 'literal-grounding')).toBe(true);
    expect(cs.find((item) => item.stage === 'literal-grounding')?.query).toContain("{name: 'adventure film'}");
  });

  it('returns no candidates when nothing changes and deduplicates repeated queries', async () => {
    expect(await collectResidualCandidates(Q_UNCHANGED, sourcesOf())).toEqual([]);
    const stopper: ResidualSources = {
      values: {
        async valuesOf(): Promise<readonly string[]> {
          return ['alpha film', 'alpha game'];
        },
      },
      direction: async (): Promise<boolean> => true,
    };
    const lit = await collectResidualCandidates("MATCH (g:Genre {name: 'alpha'}) RETURN g.name", stopper);
    const queries = lit.map((item) => item.query);
    expect(new Set(queries).size).toBe(queries.length);
  });
});

describe('selectResidualTargets', () => {
  it('selects only un-repaired failures of the requested graph', () => {
    const targets = selectResidualTargets(movieMerged(), movieCorpus, 'movie', PRIOR_FIXED);
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    expect(targets.map((item) => item.qid)).not.toContain('q-prior-1');
    expect(targets.map((item) => item.qid)).not.toContain('q-pass');
    expect(targets.find((item) => item.qid === 'q-shape')?.query).toBe(Q_SHAPE);
  });

  it('rejects prior fixes outside the failures, missing corpus cases, duplicates and empty queries', () => {
    expect(() => selectResidualTargets(movieMerged(), movieCorpus, 'movie', new Set(['unknown'])))
      .toThrow('prior fixed unknown is not a failure of the merged protocol');
    const corpusWithout = corpusOf(movieCorpus.cases.filter((item) => item.qid !== 'q-shape'));
    expect(() => selectResidualTargets(movieMerged(), corpusWithout, 'movie', PRIOR_FIXED))
      .toThrow('failure q-shape is not in the corpus');
    const duplicate = { ...movieMerged(), failures: [...movieMerged().failures, { qid: 'q-shape', graph: 'movie', outcome: 'wrong', query: Q_SHAPE }] };
    expect(() => selectResidualTargets(duplicate, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('duplicate failure for q-shape');
    const noQuery = {
      ...movieMerged(),
      failures: movieMerged().failures.map((item) => (item.qid === 'q-shape' ? { qid: 'q-shape', graph: 'movie', outcome: 'wrong' } : item)),
    };
    expect(() => selectResidualTargets(noQuery, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('failure q-shape has no query');
    const emptyQuery = {
      ...movieMerged(),
      failures: movieMerged().failures.map((item) => (item.qid === 'q-shape' ? { ...item, query: '' } : item)),
    };
    expect(() => selectResidualTargets(emptyQuery, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('failure q-shape has no query');
  });

  it('refuses a selected count that differs from the frozen target', () => {
    const short = { ...movieMerged(), failures: movieMerged().failures.filter((item) => item.qid !== 'q-shape') };
    expect(() => selectResidualTargets(short, movieCorpus, 'movie', PRIOR_FIXED))
      .toThrow('movie: selected 39 residual failures, the frozen count is 40');
  });
});

describe('runResidualRepairGraph', () => {
  it('rewrites, executes and classifies targets without touching the pass', async () => {
    const log: string[] = [];
    const run = stackRunner();
    const report = await runResidualRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      priorFixed: PRIOR_FIXED,
      run,
      log: (line) => log.push(line),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.movie);
    expect(report.fixed).toBe(4);
    expect(report.changed).toBe(6);
    const byId = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byId.get('q-shape')).toMatchObject({ fixed: true, stage: 'shape-rule', reason: 'fixed' });
    expect(byId.get('q-identity')).toMatchObject({
      fixed: true,
      stage: 'identity-restoration',
      rules: [],
      reason: 'fixed',
    });
    expect(byId.get('q-disambig')).toMatchObject({ fixed: true, stage: 'literal-disambiguation' });
    expect(byId.get('q-dir')).toMatchObject({ fixed: true, stage: 'direction-enumeration' });
    expect(byId.get('q-still')).toMatchObject({ fixed: false, reason: 'still-wrong' });
    expect(byId.get('q-engine')).toMatchObject({ fixed: false, reason: 'engine-error', error: 'boom' });
    expect(byId.get('q-unchanged')).toMatchObject({ fixed: false, reason: 'unchanged' });
    expect(log).toEqual(['movie: 4/40 residual failures fixed (6 rewritten)']);
  });

  it('classifies non-error disagreement after an engine error on an earlier candidate', async () => {
    const run: Runner = async (statement) => {
      if (statement === 'MATCH (a:Alpha) RETURN count(DISTINCT a)') throw new Error('first candidate');
      if (statement.includes('e:Engine')) throw 'exploded';
      return { columns: ['x'], rows: [{ x: 'WRONG' }] };
    };
    const report = await runResidualRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      priorFixed: PRIOR_FIXED,
      run,
    });
    const shape = report.cases.find((item) => item.qid === 'q-shape');
    expect(shape?.reason).toBe('still-wrong');
    const engine = report.cases.find((item) => item.qid === 'q-engine');
    expect(engine).toMatchObject({ reason: 'engine-error', error: 'exploded' });
  });
});

describe('stageStatsOf', () => {
  it('counts every stage and attributes fixes to the final accepted stage', () => {
    const cases = [
      { stage: 'shape-rule', fixed: true, rules: [], reason: 'fixed' },
      { stage: 'literal-grounding', fixed: true, rules: [], reason: 'fixed' },
      { stage: 'literal-disambiguation', fixed: false, rules: [], reason: 'still-wrong' },
      { stage: 'shape-rule', fixed: false, rules: [], reason: 'unchanged' },
    ] as unknown as readonly ResidualRepairCase[];
    const stats = stageStatsOf(cases);
    expect(stats['shape-rule']).toEqual({ fired: 1, fixed: 1 });
    expect(stats['literal-grounding']).toEqual({ fired: 1, fixed: 1 });
    expect(stats['literal-disambiguation']).toEqual({ fired: 1, fixed: 0 });
    expect(stats['direction-enumeration']).toEqual({ fired: 0, fixed: 0 });
  });
});

describe('mergeResidualReports', () => {
  it('pools the seven graphs and computes the projected reading', () => {
    const merged = mergeResidualReports(sevenReports({
      movie: 10,
      politics: 12,
      fictional_character: 11,
      geography: 6,
      company: 9,
      nba: 5,
      flight_accident: 3,
    }));
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.fixed).toBe(56);
    expect(merged.passAfter).toBe(BASELINE_PASSED + 56);
    expect(merged.accuracyPercent).toBe(Math.round(((BASELINE_PASSED + 56) / TOTAL) * 100 * 10000) / 10000);
    expect(merged.deltaPp).toBe(Math.round((56 / TOTAL) * 100 * 10000) / 10000);
    expect(merged.p).toBeCloseTo(2 ** -55, 25);
    expect(merged.stageStats['shape-rule']).toEqual({ fired: 56, fixed: 56 });
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.graphs).toEqual(CYPHER_GRAPHS);
  });

  it('rejects empty, malformed, duplicate and inconsistent reports', () => {
    expect(() => mergeResidualReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeResidualReports([{ ...graphReport('movie'), kind: 'x' } as unknown as ResidualGraphReport]))
      .toThrow('report kind is x, expected cypher-residual-repair-graph');
    expect(() => mergeResidualReports([{ ...graphReport('movie'), schemaVersion: 2 }]))
      .toThrow('report schema 2, expected 1');
    expect(() => mergeResidualReports([{ ...graphReport('movie'), arm: 'x' }]))
      .toThrow('report movie names cypher-composed-residual-repair/x');
    expect(() => mergeResidualReports([graphReport('movie'), graphReport('movie')]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeResidualReports(sevenReports().filter((item) => item.graph !== 'nba')))
      .toThrow('missing graph report(s): nba');
    const withMovie = (patch: Partial<ResidualGraphReport>): ResidualGraphReport[] => (
      sevenReports().map((report) => (report.graph === 'movie' ? { ...report, ...patch } : report))
    );
    expect(() => mergeResidualReports(withMovie({ selected: 1 })))
      .toThrow('movie: selected 1, the frozen count is 40');
    const cases = graphReport('movie').cases.map((item) => ({ ...item, reason: 'unchanged' as const }));
    expect(() => mergeResidualReports(withMovie({ fixed: 1, changed: 0, cases })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
    const shortCases = graphReport('movie').cases.slice(1);
    expect(() => mergeResidualReports(withMovie({ cases: shortCases })))
      .toThrow('movie: 39 cases for 40 selected');
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations', () => {
    expect(parseArgs([
      '--graph', 'movie', '--merged', 'm.json', '--corpus', 'c.json', '--prior', 'a.json,b.json', '--out', 'o.json', '--kg', 'k.json',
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

  it('rejects malformed arguments', () => {
    expect(() => parseArgs(['--graph'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c', '--prior', 'p', '--out']))
      .toThrow('--out needs a value');
    expect(() => parseArgs(['--merge', ''])).toThrow('--merge needs at least one path');
    expect(() => parseArgs([])).toThrow('--graph is required unless --merge is given');
    expect(() => parseArgs(['--graph', 'movie'])).toThrow('--merged and --corpus are required');
    expect(() => parseArgs(['--graph', 'nope', '--merged', 'm', '--corpus', 'c', '--prior', 'p']))
      .toThrow('--graph must be one of');
    expect(() => parseArgs(['--graph', 'movie', '--corpus', 'c', '--prior', 'p']))
      .toThrow('--merged and --corpus are required');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c']))
      .toThrow('--prior needs at least one path');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c', '--prior', 'p', '--what']))
      .toThrow('unrecognized argument: --what');
  });
});

describe('runCli and main', () => {
  function tempFiles(): { merged: string; corpus: string; prior: string; out: string; reports: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'residual-'));
    const fills = Array.from({ length: TARGET_BY_GRAPH.movie - SPECIAL.length }, (_, index) => `q-fill-${String(index).padStart(2, '0')}`);
    const corpus = [
      ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
      ...fills.map((qid) => caseOf(qid, 'movie', FILLER, [['X']])),
      caseOf('q-prior', 'movie', FILLER, [['X']]),
      caseOf('q-pass', 'movie', FILLER, [['X']]),
      caseOf('q-other', 'politics', FILLER, [['X']]),
    ];
    const corpusPath = join(dir, 'test.json');
    writeFileSync(corpusPath, JSON.stringify(corpus.map((item) => ({
      qid: item.qid,
      graph: item.graph,
      nl_question: item.question,
      gold_cypher: item.gold,
      answer_json: JSON.stringify(item.answer),
    }))));
    const failures = [
      ...SPECIAL.map((item) => ({ qid: item.qid, graph: 'movie', outcome: item.outcome, query: item.query })),
      ...fills.map((qid) => ({ qid, graph: 'movie', outcome: 'wrong', query: FILLER })),
      { qid: 'q-prior', graph: 'movie', outcome: 'wrong', query: FILLER },
      { qid: 'q-pass', graph: 'movie', outcome: 'passed', query: FILLER },
      { qid: 'q-other', graph: 'politics', outcome: 'wrong', query: FILLER },
    ];
    const mergedPath = join(dir, 'merged.json');
    writeFileSync(mergedPath, JSON.stringify({ total: TOTAL, passed: BASELINE_PASSED, failures }));
    const priorPath = join(dir, 'prior.json');
    writeFileSync(priorPath, JSON.stringify({ cases: [{ qid: 'q-prior', fixed: true }] }));
    const out = join(dir, 'out.json');
    const reports = CYPHER_GRAPHS.map((graph) => {
      const path = join(dir, `r-${graph}.json`);
      writeFileSync(path, JSON.stringify(graphReport(graph)));
      return path;
    });
    return { merged: mergedPath, corpus: corpusPath, prior: priorPath, out, reports };
  }

  it('runs a graph with an injected runner and writes the report', async () => {
    const files = tempFiles();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runCli([
      '--graph', 'movie', '--merged', files.merged, '--corpus', files.corpus, '--prior', files.prior, '--out', files.out,
    ], { run: stackRunner(), log: () => undefined });
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(files.out, 'utf8')) as ResidualGraphReport;
    expect(report.kind).toBe(KIND);
    expect(report.fixed).toBe(4);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('refuses to open a store without credentials and runs main in merge mode', async () => {
    const files = tempFiles();
    await expect(runCli([
      '--graph', 'movie', '--merged', files.merged, '--corpus', files.corpus, '--prior', files.prior, '--out', files.out,
    ], { env: {}, log: () => undefined }))
      .rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await main(['--merge', files.reports.join(','), '--out', files.out], {});
    expect(code).toBe(0);
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.startsWith('residual repair: fixed 0/268 residual failures'))).toBe(true);
    log.mockRestore();
  });

  it('uses the injected openStore when no runner is provided', async () => {
    const files = tempFiles();
    let closed = false;
    const code = await runCli([
      '--graph', 'movie', '--merged', files.merged, '--corpus', files.corpus, '--prior', files.prior, '--out', files.out,
    ], {
      env: {},
      log: () => undefined,
      openStore: async () => ({ run: stackRunner(), close: async () => { closed = true; } }),
    });
    expect(code).toBe(0);
    expect(closed).toBe(true);
  });

  it('throws when the merge has no inputs', async () => {
    await expect(runCli(['--merge', ''])).rejects.toThrow('--merge needs at least one path');
  });
});

describe('ResidualRepairError and candidates', () => {
  it('carries its name and keeps candidate shapes serializable', () => {
    const error = new ResidualRepairError('x');
    expect(error.name).toBe('ResidualRepairError');
    const candidate: ResidualCandidate = { query: 'Q', rules: [], stage: 'shape-rule' };
    expect(JSON.parse(JSON.stringify(candidate))).toEqual(candidate);
  });
});
