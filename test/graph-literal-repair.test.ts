import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BAR_FIXED,
  BASELINE_PASSED,
  DEFAULT_OUT,
  KIND,
  MECHANISM_ID,
  MERGED_KIND,
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  TARGET_BUCKET,
  TARGET_BY_GRAPH,
  TOTAL,
  LiteralRepairError,
  createValueSource,
  foldValue,
  foldWithoutStopWords,
  groundLiteral,
  literalContexts,
  literalTokens,
  main,
  mergeLiteralReports,
  parseArgs,
  parseProtocolMerged,
  repairLiterals,
  runCli,
  runLiteralRepairGraph,
  selectLiteralTargets,
} from '../eval/graph/literal-repair.js';
import type {
  LiteralGraphReport,
  LiteralRepairCase,
  ProtocolMerged,
} from '../eval/graph/literal-repair.js';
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

const GOLD_LITERAL = (name: string): string => `MATCH (p:Person {name: '${name}'}) RETURN p.name AS name`;

function literalQuery(name: string): string {
  return `MATCH (p:Person {name: '${name}'}) RETURN p.name AS name`;
}

/** The four flight_accident literal targets with controlled prefixes. */
const flightCases: readonly CypherBenchCase[] = [
  caseOf('q-a', 'flight_accident', GOLD_LITERAL('Alice'), [['Alice']]),
  caseOf('q-b', 'flight_accident', GOLD_LITERAL('Alice'), [['Alice']]),
  caseOf('q-c', 'flight_accident', GOLD_LITERAL('Alice'), [['Alice']]),
  caseOf('q-d', 'flight_accident', GOLD_LITERAL('Zoe'), [['Zoe']]),
  caseOf('q-iconic', 'flight_accident', GOLD_LITERAL('Alice'), [['Alice']]),
];

function flightMerged(): ProtocolMerged {
  return {
    total: TOTAL,
    passed: BASELINE_PASSED,
    failures: [
      { qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('alice') },
      { qid: 'q-b', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('bobby') },
      { qid: 'q-c', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('Zed') },
      { qid: 'q-d', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('zoe') },
      { qid: 'q-iconic', graph: 'flight_accident', outcome: 'wrong', query: GOLD_LITERAL('Alice') },
      { qid: 'q-pass', graph: 'flight_accident', outcome: 'passed', query: literalQuery('alice') },
      { qid: 'q-engine', graph: 'flight_accident', outcome: 'engine-error' },
      { qid: 'q-other', graph: 'movie', outcome: 'wrong', query: literalQuery('alice') },
    ],
  };
}

function fakeRunner(options: { values?: readonly unknown[]; failOn?: string } = {}): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    if (statement.startsWith('MATCH (n:')) {
      const values = options.values ?? ['Alice', 'Bobby', 'Zoe'];
      return { columns: ['value'], rows: values.map((value) => ({ value })) };
    }
    if (options.failOn !== undefined && statement.includes(options.failOn)) {
      throw new Error('engine refused');
    }
    if (statement.includes("'Alice'")) return { columns: ['name'], rows: [{ name: 'Alice' }] };
    if (statement.includes("'Bobby'")) return { columns: ['name'], rows: [{ name: 'Bobby' }] };
    return { columns: ['name'], rows: [] };
  };
  run.calls = calls;
  return run;
}

function graphReport(
  graph: CypherBenchGraph,
  selected: number = TARGET_BY_GRAPH[graph],
  fixed = 0,
): LiteralGraphReport {
  const cases: LiteralRepairCase[] = Array.from({ length: selected }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    edits: [],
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
    selected,
    changed: fixed,
    fixed,
    costCny: 0,
    cases,
  };
}

function sevenReports(fixedByGraph: Readonly<Partial<Record<CypherBenchGraph, number>>> = {}): LiteralGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, TARGET_BY_GRAPH[graph], fixedByGraph[graph] ?? 0));
}

describe('literalTokens', () => {
  it('reads single-quoted, double-quoted and escaped literals with their spans', () => {
    const query = `MATCH (n {name: 'Schindler\\'s List'}) WHERE n.x = "a\\\\b" RETURN 'x'`;
    const tokens = literalTokens(query);
    expect(tokens.map((item) => item.value)).toEqual(["Schindler's List", 'a\\b', 'x']);
    expect(query.slice(tokens[0]!.start, tokens[0]!.end)).toBe(`'Schindler\\'s List'`);
    expect(query.slice(tokens[2]!.start, tokens[2]!.end)).toBe(`'x'`);
  });

  it('returns no tokens for an unquoted query', () => {
    expect(literalTokens('MATCH (n) RETURN n')).toEqual([]);
  });
});

describe('literalContexts', () => {
  it('reads a property map inside a labelled node pattern', () => {
    const contexts = literalContexts(`MATCH (m:Movie {name: 'Action'}) RETURN m`);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.property).toBe('name');
    expect(contexts[0]!.label).toBe('Movie');
  });

  it('defaults a bare property map to name and an anonymous labelled node to its label', () => {
    const contexts = literalContexts(`MATCH (:Genre {label: 'Thriller'}) RETURN 1`);
    expect(contexts[0]!.property).toBe('label');
    expect(contexts[0]!.label).toBe('Genre');
    const bare = literalContexts(`MATCH (n:Person {'x'}) RETURN n`);
    expect(bare[0]!.property).toBe('name');
    expect(bare[0]!.label).toBe('Person');
  });

  it('borrows the label of a pattern variable for a WHERE comparison on that variable', () => {
    const contexts = literalContexts(`MATCH (p:Person) WHERE p.name = 'alice' RETURN p`);
    expect(contexts[0]!.property).toBe('name');
    expect(contexts[0]!.label).toBe('Person');
  });

  it('resolves an unlabelled pattern variable through another pattern that labels it', () => {
    const contexts = literalContexts(`MATCH (p)-[:knows]->(q) MATCH (p:Person) WHERE p.name = 'alice' RETURN p`);
    expect(contexts[0]!.label).toBe('Person');
  });

  it('reads every literal of an IN list', () => {
    const contexts = literalContexts(`MATCH (p:Person) WHERE p.name IN ['alice', 'bob'] RETURN p`);
    expect(contexts.map((item) => item.property)).toEqual(['name', 'name']);
    expect(contexts.map((item) => item.label)).toEqual(['Person', 'Person']);
  });

  it('keeps CONTAINS, STARTS WITH, ENDS WITH and <> comparisons', () => {
    expect(literalContexts(`MATCH (a:Label) WHERE a.title CONTAINS 'x' RETURN a`)[0]!.property).toBe('title');
    expect(literalContexts(`MATCH (a:Label) WHERE a.title STARTS WITH 'x' RETURN a`)[0]!.property).toBe('title');
    expect(literalContexts(`MATCH (a:Label) WHERE a.title ENDS WITH 'x' RETURN a`)[0]!.property).toBe('title');
    expect(literalContexts(`MATCH (a:Label) WHERE a.title <> 'x' RETURN a`)[0]!.property).toBe('title');
  });

  it('names only the first label of a multi-label pattern', () => {
    const contexts = literalContexts(`MATCH (n:A|B {name: 'X'}) RETURN n`);
    expect(contexts[0]!.label).toBe('A');
  });

  it('leaves a literal with no resolvable label unlabelled', () => {
    const contexts = literalContexts(`MATCH (p:Person) RETURN 'x'`);
    expect(contexts[0]!.label).toBeUndefined();
    const unbound = literalContexts(`MATCH (p) WHERE p.name = 'x' RETURN p`);
    expect(unbound[0]!.label).toBeUndefined();
    const other = literalContexts(`MATCH (p:Person) WHERE p.name = other.name AND p.x = 'y' RETURN p`);
    expect(other[0]!.property).toBe('x');
  });

  it('leaves an unlabelled anonymous node and an unbound pattern variable unlabelled', () => {
    expect(literalContexts(`MATCH ({name: 'x'}) RETURN 1`)[0]!.label).toBeUndefined();
    expect(literalContexts(`MATCH (p {name: 'x'}) RETURN p`)[0]!.label).toBeUndefined();
    expect(literalContexts(`MATCH (p {name: 'x'}) MATCH (p:Person) RETURN p`)[0]!.label).toBe('Person');
  });

  it('treats a literal inside a function call as unknown context', () => {
    const contexts = literalContexts(`MATCH (p:Person) RETURN date('2020-01-01')`);
    expect(contexts[0]!.label).toBeUndefined();
  });
});

describe('folding and grounding', () => {
  it('folds case, diacritics and punctuation and drops stop words', () => {
    expect(foldValue('  Comédie-Drama!! ')).toBe('comedie drama');
    expect(foldWithoutStopWords('The Romance of the West')).toBe('romance west');
    expect(foldWithoutStopWords('and a an of the')).toBe('');
  });

  it('keeps a verbatim stored value unchanged', () => {
    expect(groundLiteral('Alice', ['Alice', 'Alicia'])).toBeUndefined();
  });

  it('prefers a unique case-folded match', () => {
    expect(groundLiteral('center', ['Center', 'forward'])).toBe('Center');
    expect(groundLiteral('Center', ['center'])).toBe('center');
  });

  it('abstains when a case-folded level is ambiguous', () => {
    expect(groundLiteral('alice', ['Alice', 'ALICE'])).toBeUndefined();
  });

  it('matches after punctuation and diacritic folding', () => {
    expect(groundLiteral('comedy-drama', ['comedy drama', 'action film'])).toBe('comedy drama');
    expect(groundLiteral('Gaudi', ['Gaudí'])).toBe('Gaudí');
  });

  it('abstains when the folded level is ambiguous', () => {
    expect(groundLiteral('comedy-drama', ['comedy drama', 'Comedy, Drama'])).toBeUndefined();
  });

  it('matches after dropping stop words', () => {
    expect(groundLiteral('pirates of the sea', ['pirates sea', 'other'])).toBe('pirates sea');
  });

  it('abstains when the stop-word level is ambiguous', () => {
    expect(groundLiteral('the sea', ['sea', 'Sea'])).toBeUndefined();
  });

  it('matches an affix expansion in either direction', () => {
    expect(groundLiteral('Future Diary', ['Future Diary universe', 'Bluey universe'])).toBe('Future Diary universe');
    expect(groundLiteral('Teletskoe', ['Lake Teletskoe', 'Other'])).toBe('Lake Teletskoe');
    expect(groundLiteral('Lake Teletskoe', ['Teletskoe', 'Other'])).toBe('Teletskoe');
    expect(groundLiteral('Tobol', ['Tobol basin', 'Other basin'])).toBe('Tobol basin');
  });

  it('matches an affix after folding punctuation', () => {
    expect(groundLiteral('media and entertainment', ['media & entertainment industry', 'other'])).toBe(
      'media & entertainment industry',
    );
  });

  it('abstains when an affix level is ambiguous', () => {
    expect(groundLiteral('Future Diary', ['Future Diary universe', 'Future Diary season'])).toBeUndefined();
  });

  it('returns undefined when nothing matches and tolerates empty folds', () => {
    expect(groundLiteral('Zzz', ['Alice', 'Bobby'])).toBeUndefined();
    expect(groundLiteral('the', ['x'])).toBeUndefined();
    expect(groundLiteral('---', ['abc'])).toBeUndefined();
    expect(groundLiteral('Zzz', ['---'])).toBeUndefined();
    expect(groundLiteral('the', ['the'])).toBeUndefined();
  });
});

describe('createValueSource', () => {
  it('reads and caches distinct string values per label and property', async () => {
    const run = fakeRunner({ values: ['Alice', 42, null, 'Bobby'] });
    const source = createValueSource(run);
    expect(await source.valuesOf('Person', 'name')).toEqual(['Alice', 'Bobby']);
    expect(await source.valuesOf('Person', 'name')).toEqual(['Alice', 'Bobby']);
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]).toContain('MATCH (n:`Person`)');
    expect(run.calls[0]).toContain('n.`name`');
    await source.valuesOf('Genre', 'name');
    expect(run.calls).toHaveLength(2);
  });
});

describe('repairLiterals', () => {
  it('rewrites only the grounded literal and quotes escapes', async () => {
    const run = fakeRunner({ values: ["Schindler's List", 'Action film'] });
    const source = createValueSource(run);
    const repaired = await repairLiterals(
      `MATCH (m:Movie {name: 'Action'}) WHERE m.title = 'schindler\\'s list' RETURN m`,
      source,
    );
    expect(repaired.edits).toEqual([
      { literal: 'Action', property: 'name', label: 'Movie', replacement: 'Action film' },
      { literal: "schindler's list", property: 'title', label: 'Movie', replacement: "Schindler's List" },
    ]);
    expect(repaired.query).toBe(
      `MATCH (m:Movie {name: 'Action film'}) WHERE m.title = 'Schindler\\'s List' RETURN m`,
    );
  });

  it('returns the query untouched when there are no literals', async () => {
    const run = fakeRunner();
    const repaired = await repairLiterals('MATCH (n) RETURN n', createValueSource(run));
    expect(repaired).toEqual({ query: 'MATCH (n) RETURN n', edits: [] });
    expect(run.calls).toEqual([]);
  });

  it('resolves a repeated literal once and skips unlabelled literals', async () => {
    const run = fakeRunner({ values: ['Alice'] });
    const source = createValueSource(run);
    const repaired = await repairLiterals(
      `MATCH (p:Person {name: 'alice'}) WHERE p.name = 'alice' RETURN 'raw'`,
      source,
    );
    expect(repaired.edits).toHaveLength(2);
    expect(repaired.edits.every((item) => item.replacement === 'Alice')).toBe(true);
    expect(repaired.query).toContain(`RETURN 'raw'`);
    expect(run.calls).toHaveLength(1);
  });

  it('returns no edits when the values do not ground', async () => {
    const run = fakeRunner({ values: ['Alice'] });
    const repaired = await repairLiterals(`MATCH (p:Person {name: 'Zed'}) RETURN p`, createValueSource(run));
    expect(repaired.edits).toEqual([]);
    expect(repaired.query).toBe(`MATCH (p:Person {name: 'Zed'}) RETURN p`);
  });
});

describe('parseProtocolMerged', () => {
  it('parses the fields the arm reads', () => {
    const parsed = parseProtocolMerged(
      JSON.stringify({
        total: 2348,
        passed: 1612,
        failures: [
          { qid: 'a', graph: 'movie', outcome: 'wrong', query: 'Q' },
          { qid: 'b', graph: 'movie', outcome: 'engine-error' },
        ],
      }),
    );
    expect(parsed.total).toBe(2348);
    expect(parsed.passed).toBe(1612);
    expect(parsed.failures).toHaveLength(2);
    expect(parsed.failures[1]!.query).toBeUndefined();
  });

  const rejections: readonly [string, unknown, RegExp][] = [
    ['non-JSON', undefined, /merged report is not JSON/],
    ['non-object', 5, /merged: expected an object/],
    ['non-array failures', { total: 1, passed: 1, failures: {} }, /merged\.failures: expected an array/],
    ['bad total', { total: 'x', passed: 1, failures: [] }, /merged\.total: expected a number/],
    ['bad passed', { total: 1, passed: Number.NaN, failures: [] }, /merged\.passed: expected a number/],
    ['non-object failure', { total: 1, passed: 1, failures: [null] }, /merged\.failures\[0\]: expected an object/],
    ['bad qid', { total: 1, passed: 1, failures: [{ qid: '', graph: 'g', outcome: 'wrong' }] }, /\.qid: expected a string/],
    ['bad graph', { total: 1, passed: 1, failures: [{ qid: 'a', graph: 1, outcome: 'wrong' }] }, /\.graph: expected a string/],
    ['bad outcome', { total: 1, passed: 1, failures: [{ qid: 'a', graph: 'g', outcome: '' }] }, /\.outcome: expected a string/],
    ['bad query', { total: 1, passed: 1, failures: [{ qid: 'a', graph: 'g', outcome: 'wrong', query: 5 }] }, /\.query: expected a string/],
  ];

  for (const [name, value, pattern] of rejections) {
    it(`rejects ${name}`, () => {
      const text = value === undefined ? '{not json' : JSON.stringify(value);
      expect(() => parseProtocolMerged(text)).toThrow(LiteralRepairError);
      expect(() => parseProtocolMerged(text)).toThrow(pattern);
    });
  }
});

describe('selectLiteralTargets', () => {
  it('keeps only the wrong literal-name-mismatch failures of the graph, sorted by qid', () => {
    const targets = selectLiteralTargets(flightMerged(), corpusOf(flightCases), 'flight_accident');
    expect(targets.map((item) => item.qid)).toEqual(['q-a', 'q-b', 'q-c', 'q-d']);
    expect(TARGET_BUCKET).toBe('literal-name-mismatch');
    expect(SELECTED_TOTAL).toBe(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0));
  });

  it('refuses a failure that is not in the corpus', () => {
    const merged: ProtocolMerged = {
      total: TOTAL,
      passed: BASELINE_PASSED,
      failures: [{ qid: 'ghost', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('x') }],
    };
    expect(() => selectLiteralTargets(merged, corpusOf(flightCases), 'flight_accident')).toThrow(
      /failure ghost is not in the corpus/,
    );
  });

  it('refuses a duplicate failure', () => {
    const failures = [
      { qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('alice') },
      { qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('alice') },
    ];
    const merged: ProtocolMerged = { total: TOTAL, passed: BASELINE_PASSED, failures };
    expect(() => selectLiteralTargets(merged, corpusOf(flightCases), 'flight_accident')).toThrow(
      /duplicate failure for q-a/,
    );
  });

  it('refuses a wrong failure without a query', () => {
    const merged: ProtocolMerged = {
      total: TOTAL,
      passed: BASELINE_PASSED,
      failures: [{ qid: 'q-a', graph: 'flight_accident', outcome: 'wrong' }],
    };
    expect(() => selectLiteralTargets(merged, corpusOf(flightCases), 'flight_accident')).toThrow(/has no query/);
    const empty: ProtocolMerged = {
      total: TOTAL,
      passed: BASELINE_PASSED,
      failures: [{ qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: '' }],
    };
    expect(() => selectLiteralTargets(empty, corpusOf(flightCases), 'flight_accident')).toThrow(/has no query/);
  });

  it('refuses a selection that disagrees with the frozen count', () => {
    const short: ProtocolMerged = {
      total: TOTAL,
      passed: BASELINE_PASSED,
      failures: [{ qid: 'q-a', graph: 'flight_accident', outcome: 'wrong', query: literalQuery('alice') }],
    };
    expect(() => selectLiteralTargets(short, corpusOf(flightCases), 'flight_accident')).toThrow(
      /selected 1 literal failures, the frozen count is 4/,
    );
  });
});

describe('runLiteralRepairGraph', () => {
  it('repairs, prices and classifies each literal target', async () => {
    const run = fakeRunner({ failOn: "'Zoe'" });
    const lines: string[] = [];
    const report = await runLiteralRepairGraph({
      graph: 'flight_accident',
      merged: flightMerged(),
      corpus: corpusOf(flightCases),
      run,
      log: (line) => lines.push(line),
    });
    expect(report.kind).toBe(KIND);
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.arm).toBe(ARM);
    expect(report.selected).toBe(4);
    expect(report.changed).toBe(3);
    expect(report.fixed).toBe(1);
    expect(report.costCny).toBe(0);
    expect(report.selected).toBe(TARGET_BY_GRAPH.flight_accident);
    expect(report.baselinePassed).toBe(BASELINE_PASSED);
    expect(report.cases.map((item) => [item.qid, item.reason, item.fixed])).toEqual([
      ['q-a', 'fixed', true],
      ['q-b', 'still-wrong', false],
      ['q-c', 'unchanged', false],
      ['q-d', 'engine-error', false],
    ]);
    // The original q-c is never executed: an unchanged query would only repeat the known failure.
    expect(run.calls.filter((call) => call.includes("'Zed'"))).toHaveLength(0);
    expect(report.cases[3]!.error).toBe('engine refused');
    expect(lines).toEqual(['flight_accident: 1/4 literal failures fixed (3 rewritten)']);
  });

  it('uses a silent logger by default and reports a non-Error throw verbatim', async () => {
    const run: Runner = async (statement) => {
      if (statement.startsWith('MATCH (n:')) return { columns: ['value'], rows: [{ value: 'Alice' }] };
      throw 'plain refusal';
    };
    const report = await runLiteralRepairGraph({
      graph: 'flight_accident',
      merged: flightMerged(),
      corpus: corpusOf(flightCases),
      run,
    });
    const errorCase = report.cases.find((item) => item.qid === 'q-a');
    expect(errorCase!.reason).toBe('engine-error');
    expect(errorCase!.error).toBe('plain refusal');
  });

  it('matches an ordered gold only when the rows are ordered', async () => {
    const ordered = caseOf('q-a', 'flight_accident', `${GOLD_LITERAL('Alice')} ORDER BY p.name`, [['Alice'], ['Bob']]);
    const cases = [ordered, ...flightCases.slice(1)];
    const run: Runner = async (statement) => {
      if (statement.startsWith('MATCH (n:')) return { columns: ['value'], rows: [{ value: 'Alice' }] };
      return { columns: ['name'], rows: [{ name: 'Bob' }, { name: 'Alice' }] };
    };
    const report = await runLiteralRepairGraph({
      graph: 'flight_accident',
      merged: flightMerged(),
      corpus: corpusOf(cases),
      run,
    });
    expect(report.cases[0]!.reason).toBe('still-wrong');
  });
});

describe('mergeLiteralReports', () => {
  it('pools seven graphs and clears the 24-fix bar', () => {
    const merged = mergeLiteralReports(sevenReports({ nba: 20, movie: 4 }));
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.selected).toBe(190);
    expect(merged.fixed).toBe(24);
    expect(merged.passAfter).toBe(1636);
    expect(merged.accuracyPercent).toBe(69.6763);
    expect(merged.deltaPp).toBe(1.0221);
    expect(merged.barFixed).toBe(BAR_FIXED);
    expect(merged.p).toBeCloseTo(1.1920928955078125e-7, 12);
    expect(merged.verdict).toBe('cleared');
    expect(merged.costCny).toBe(0);
    expect(merged.cases).toHaveLength(190);
    expect(merged.graphs).toEqual([...CYPHER_GRAPHS]);
    expect(merged.cases.every((item) => typeof item.graph === 'string')).toBe(true);
  });

  it('does not clear one fix short of the bar', () => {
    const merged = mergeLiteralReports(sevenReports({ nba: 23 }));
    expect(merged.fixed).toBe(23);
    expect(merged.verdict).toBe('not-cleared');
    expect(merged.passAfter).toBe(1635);
  });

  it('refuses an empty merge, wrong metadata and graph-shape drift', () => {
    expect(() => mergeLiteralReports([])).toThrow(/needs at least one graph report/);
    const base = sevenReports();
    expect(() => mergeLiteralReports([{ ...base[0]!, kind: 'other' as never }, ...base.slice(1)])).toThrow(/report kind is/);
    expect(() => mergeLiteralReports([{ ...base[0]!, schemaVersion: 2 }, ...base.slice(1)])).toThrow(/report schema/);
    expect(() => mergeLiteralReports([{ ...base[0]!, mechanism: 'other' }, ...base.slice(1)])).toThrow(/expected/);
    expect(() => mergeLiteralReports([{ ...base[0]!, arm: 'other' }, ...base.slice(1)])).toThrow(/expected/);
    expect(() => mergeLiteralReports([base[0]!, ...base])).toThrow(/duplicate graph report/);
    expect(() => mergeLiteralReports(base.slice(1))).toThrow(/missing graph report\(s\): movie/);
    expect(() => mergeLiteralReports([{ ...base[0]!, selected: 31 }, ...base.slice(1)])).toThrow(/selected 31/);
    expect(() => mergeLiteralReports([{ ...base[0]!, cases: base[0]!.cases.slice(1) }, ...base.slice(1)])).toThrow(
      /cases for 32 selected/,
    );
    expect(() => mergeLiteralReports([{ ...base[0]!, fixed: 1 }, ...base.slice(1)])).toThrow(/disagree with the cases/);
    expect(() => mergeLiteralReports([{ ...base[0]!, changed: 1 }, ...base.slice(1)])).toThrow(/disagree with the cases/);
  });
});

describe('parseArgs', () => {
  it('parses a graph stage and a merge stage', () => {
    expect(parseArgs(['--graph', 'movie', '--merged', 'm.json', '--corpus', 'c.json'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      merged: 'm.json',
      corpus: 'c.json',
      out: DEFAULT_OUT,
    });
    expect(
      parseArgs(['--graph', 'nba', '--merged', 'm', '--corpus', 'c', '--out', 'o.json', '--kg', 'fixture.json']),
    ).toEqual({ kind: 'graph', graph: 'nba', merged: 'm', corpus: 'c', out: 'o.json' });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
  });

  it('refuses missing values, unknown flags and incomplete stages', () => {
    expect(() => parseArgs(['--graph'])).toThrow(/--graph needs a value/);
    expect(() => parseArgs(['--graph', '--merged', 'm'])).toThrow(/--graph needs a value/);
    expect(() => parseArgs(['--wat'])).toThrow(/unrecognized argument: --wat/);
    expect(() => parseArgs(['--merge', ','])).toThrow(/--merge needs at least one path/);
    expect(() => parseArgs(['--merged', 'm'])).toThrow(/--graph is required/);
    expect(() => parseArgs(['--graph', 'pluto', '--merged', 'm', '--corpus', 'c'])).toThrow(/--graph must be one of/);
    expect(() => parseArgs(['--graph', 'movie'])).toThrow(/--merged and --corpus are required/);
  });
});

describe('runCli', () => {
  function writeCorpus(dir: string): string {
    const rows = flightCases.map((item) => ({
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

  it('runs a graph stage, writes the report and logs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'literal-repair-'));
    const corpus = writeCorpus(dir);
    const mergedPath = join(dir, 'merged.json');
    writeFileSync(mergedPath, JSON.stringify(flightMerged()));
    const out = join(dir, 'nested', 'report.json');
    const lines: string[] = [];
    const code = await runCli(
      ['--graph', 'flight_accident', '--merged', mergedPath, '--corpus', corpus, '--out', out],
      { run: fakeRunner(), log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as LiteralGraphReport;
    expect(report.fixed).toBe(1);
    expect(report.selected).toBe(4);
    expect(lines).toEqual(['flight_accident: 1/4 literal failures fixed (3 rewritten)']);
  });

  it('uses the console logger by default for the graph summary and the merge summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'literal-repair-'));
    const corpus = writeCorpus(dir);
    const mergedPath = join(dir, 'merged.json');
    writeFileSync(mergedPath, JSON.stringify(flightMerged()));
    const paths = CYPHER_GRAPHS.map((graph) => {
      const path = join(dir, `report-${graph}.json`);
      writeFileSync(path, JSON.stringify(graphReport(graph, TARGET_BY_GRAPH[graph], graph === 'nba' ? 24 : 0)));
      return path;
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCli(
        ['--graph', 'flight_accident', '--merged', mergedPath, '--corpus', corpus, '--out', join(dir, 'r.json')],
        { run: fakeRunner() },
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toBe('flight_accident: 1/4 literal failures fixed (3 rewritten)');
      await runCli(['--merge', paths.join(','), '--out', join(dir, 'merged-out.json')]);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[1]![0]).toContain('literal repair: fixed 24/190 literal failures');
    } finally {
      spy.mockRestore();
    }
  });

  it('closes an injected store after a graph stage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'literal-repair-'));
    const corpus = writeCorpus(dir);
    const mergedPath = join(dir, 'merged.json');
    writeFileSync(mergedPath, JSON.stringify(flightMerged()));
    let closed = 0;
    const code = await runCli(
      ['--graph', 'flight_accident', '--merged', mergedPath, '--corpus', corpus, '--out', join(dir, 'r.json')],
      {
        openStore: async () => ({ run: fakeRunner(), close: async () => { closed += 1; } }),
        log: () => undefined,
      },
    );
    expect(code).toBe(0);
    expect(closed).toBe(1);
  });

  it('refuses when no store is available', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'literal-repair-'));
    const corpus = writeCorpus(dir);
    const mergedPath = join(dir, 'merged.json');
    writeFileSync(mergedPath, JSON.stringify(flightMerged()));
    await expect(
      runCli(
        ['--graph', 'flight_accident', '--merged', mergedPath, '--corpus', corpus, '--out', join(dir, 'r.json')],
        { env: {}, log: () => undefined },
      ),
    ).rejects.toThrow(/no store: set NEO4J_PASSWORD/);
    await expect(
      runCli(
        ['--graph', 'flight_accident', '--merged', mergedPath, '--corpus', corpus, '--out', join(dir, 'r.json')],
        { openStore: async () => undefined, log: () => undefined },
      ),
    ).rejects.toThrow(/no store: set NEO4J_PASSWORD/);
  });

  it('merges seven graph reports and logs the pooled verdict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'literal-repair-'));
    const paths = CYPHER_GRAPHS.map((graph) => {
      const path = join(dir, `report-${graph}.json`);
      const report = graphReport(graph, TARGET_BY_GRAPH[graph], graph === 'nba' ? 24 : 0);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    const out = join(dir, 'merged.json');
    const lines: string[] = [];
    const code = await runCli(['--merge', paths.join(','), '--out', out], { log: (line) => lines.push(line) });
    expect(code).toBe(0);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { verdict: string; fixed: number };
    expect(merged.verdict).toBe('cleared');
    expect(merged.fixed).toBe(24);
    expect(lines[0]).toContain('literal repair: fixed 24/190 literal failures');
    expect(lines[0]).toContain('verdict cleared');
  });

  it('exposes main as the CLI entry point', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'literal-repair-'));
    const corpus = writeCorpus(dir);
    const mergedPath = join(dir, 'merged.json');
    writeFileSync(mergedPath, JSON.stringify(flightMerged()));
    const code = await main(
      ['--graph', 'flight_accident', '--merged', mergedPath, '--corpus', corpus, '--out', join(dir, 'r.json')],
      { run: fakeRunner(), log: () => undefined },
    );
    expect(code).toBe(0);
  });
});
