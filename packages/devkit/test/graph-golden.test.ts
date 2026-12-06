import { describe, expect, it } from 'vitest';
import type { GraphDbPort, OntologyDbPort, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import {
  GRAPH_GOLDEN_CASES,
  formatGoldenReport,
  goldenProblems,
  graphGoldenHash,
  runGraphGolden,
  uncoveredRules,
} from '../src/graph-golden.js';
import type { GraphGoldenCase, GraphGoldenReading } from '../src/graph-golden.js';

// The envelopes below are the readings the real engines returned for `GRAPH_GOLDEN_FIXTURE` in
// `packages/node/test/graph-engines.test.ts`: four cities, two NEAR edges, four pop triples.
// Replaying them here keeps `devkit` free of a driver (PLT4) while still asserting that the
// shipped expectations are the ones the pipeline produces for that corpus.

const CITY_TUPLES = [
  ['Beijing', 2154],
  ['Shanghai', 2487],
  ['Shenzhen', 1756],
  ['Chengdu', 2094],
];

const CITY_MEASURES = [
  ['Beijing', 2154, 16410],
  ['Shanghai', 2487, 6340],
  ['Shenzhen', 1756, 1997],
  ['Chengdu', 2094, 14335],
];

const ENTITY_TUPLES = [
  ['City', 'Beijing', 2154],
  ['City', 'Shanghai', 2487],
  ['City', 'Shenzhen', 1756],
  ['City', 'Chengdu', 2094],
];

const RECORDED: Readonly<Record<string, ResultEnvelope>> = {
  'is there population data for cities?': { form: 'rows', columns: ['ask'], rows: [[true]] },
  'show population of each city': {
    form: 'rows',
    columns: ['s', 'o'],
    rows: [
      ['http://ex/bj', '2154'],
      ['http://ex/sh', '2487'],
      ['http://ex/sz', '1756'],
      ['http://ex/cd', '2094'],
    ],
  },
  cities: { form: 'rows', columns: ['label', 'name', 'population'], rows: ENTITY_TUPLES },
  'show each city population': { form: 'rows', columns: ['category', 'value'], rows: CITY_TUPLES },
  'list city name, population and area': { form: 'rows', columns: ['name', 'population', 'area'], rows: CITY_MEASURES },
  'how many cities are there?': { form: 'rows', columns: ['count'], rows: [[4]] },
  'what is the total population of cities?': { form: 'rows', columns: ['total'], rows: [[8491]] },
  'is there a near relationship between cities?': { form: 'rows', columns: ['present'], rows: [[true]] },
};

const GRAPH_SCHEMA = {
  name: 'city',
  labels: ['City'],
  relationshipTypes: ['NEAR'],
  properties: [
    { name: 'name', numeric: false },
    { name: 'population', numeric: true },
    { name: 'area', numeric: true },
  ],
};

function cypherPort(name: string, envelope: ResultEnvelope): GraphDbPort {
  return { name, schema: GRAPH_SCHEMA, cypher: async () => envelope };
}

const EMPTY_ENVELOPE: ResultEnvelope = { form: 'rows', columns: ['category', 'value'], rows: [] };

/** One port per case: the empty control asks the series question against an empty corpus. */
function portFor(golden: GraphGoldenCase): GraphDbPort | OntologyDbPort | undefined {
  if (golden.id === 'cypher-empty-refusal') return cypherPort('kuzu-empty', EMPTY_ENVELOPE);
  if (golden.dialect === 'sparql') {
    return {
      name: 'oxigraph',
      schema: {
        name: 'geo',
        classes: ['City'],
        predicates: [{ name: 'http://ex/population', numeric: false }],
      },
      sparql: async () => RECORDED[golden.question] ?? { form: 'rows', columns: ['count'], rows: [[4]] },
    };
  }
  return cypherPort('kuzu', RECORDED[golden.question] ?? EMPTY_ENVELOPE);
}

describe('graphGoldenHash — the specification has a fingerprint', () => {
  it('is an eight-digit hex digest and is stable across calls', () => {
    const hash = graphGoldenHash();
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    expect(graphGoldenHash()).toBe(hash);
  });

  it('changes when an expectation changes', () => {
    const edited = GRAPH_GOLDEN_CASES.map((golden) =>
      golden.id === 'cypher-scalar-count' ? { ...golden, expect: { ...golden.expect, text: 'The answer is 5.' } } : golden,
    );
    expect(graphGoldenHash(edited)).not.toBe(graphGoldenHash());
  });

  it('changes when a question changes, so a renamed case is a reviewed change', () => {
    const edited = GRAPH_GOLDEN_CASES.map((golden) =>
      golden.id === 'cypher-scalar-count' ? { ...golden, question: 'how many towns are there?' } : golden,
    );
    expect(graphGoldenHash(edited)).not.toBe(graphGoldenHash());
  });
});

describe('GRAPH_GOLDEN_CASES — the set itself', () => {
  it('has unique ids', () => {
    const ids = GRAPH_GOLDEN_CASES.map((golden) => golden.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('covers both dialects and both deliberate negative controls', () => {
    expect(GRAPH_GOLDEN_CASES.some((golden) => golden.dialect === 'cypher')).toBe(true);
    expect(GRAPH_GOLDEN_CASES.some((golden) => golden.dialect === 'sparql')).toBe(true);
    expect(GRAPH_GOLDEN_CASES.filter((golden) => golden.expect.status === 'REJECTED').map((golden) => golden.expect.errorCode)).toEqual([
      'NL2C_E_EMPTY_RESULT',
      'NL2C_E_UNSUPPORTED_QUESTION',
    ]);
  });

  it('pins a query fragment for every executable case', () => {
    for (const golden of GRAPH_GOLDEN_CASES) {
      if (golden.expect.status !== 'OK') continue;
      expect(golden.expect.queryContains).toBeTruthy();
    }
  });
});

// Coverage percentages cannot see a rule that no question ever reaches: an unreachable rule is a
// line that never runs, and a rule that runs for every question looks identical to one that runs
// for the right ones. Round 287 shipped a catch-all whose declaration disagreed with its own
// observation on every call it received, and it received none — 9,261 green tests, four coverage
// dimensions at 99.59% or better, and a rule nobody had asked.
describe('uncoveredRules — every generator rule must be asked by at least one case', () => {
  it('finds no uncovered rule in the shipped set', () => {
    expect(uncoveredRules()).toEqual([]);
  });

  it('names a rule whose only case was removed', () => {
    const without = GRAPH_GOLDEN_CASES.filter((golden) => golden.id !== 'cypher-boolean-relation');
    expect(uncoveredRules(without)).toEqual([{ dialect: 'cypher', rule: 'ASK_RELATIONSHIP' }]);
  });

  it('names every rule of a dialect that lost all of its cases, in the order the generator tries them', () => {
    const cypherOnly = GRAPH_GOLDEN_CASES.filter((golden) => golden.dialect === 'cypher');
    expect(uncoveredRules(cypherOnly)).toEqual([
      { dialect: 'sparql', rule: 'ASK_PREDICATE' },
      { dialect: 'sparql', rule: 'COUNT_CLASS' },
      { dialect: 'sparql', rule: 'PROPERTY_QUERY' },
    ]);
  });

  it('counts a case that reached a rule and was refused for an empty result as coverage', () => {
    // The empty control never answers, but it did generate a plan through SERIES_SINGLE_MEASURE.
    // A gate that counted only answered cases would demand a second case for a rule that is
    // already exercised, which is how a gate teaches people to add cases nobody reads.
    const withoutSeriesAnswer = GRAPH_GOLDEN_CASES.filter((golden) => golden.id !== 'cypher-series-population');
    expect(uncoveredRules(withoutSeriesAnswer)).toEqual([]);
  });
});

describe('runGraphGolden — the shipped expectations are what the pipeline produces', () => {
  it('matches every case when the readings come from the fixture corpus', async () => {
    const readings = await runGraphGolden(portFor);
    expect(goldenProblems(readings)).toEqual([]);
    expect(formatGoldenReport(readings, [])).toBe('graph golden: 11/11 cases match');
  });

  it('reads each case through the dialect its port speaks', async () => {
    const readings = await runGraphGolden(portFor);
    expect(readings.map((reading) => reading.id)).toEqual(GRAPH_GOLDEN_CASES.map((golden) => golden.id));
    expect(readings.every((reading) => reading.status !== 'SKIPPED')).toBe(true);
  });

  it('skips the cases a single-language deployment cannot run', async () => {
    const onlyCypher = [cypherPort('kuzu', RECORDED['how many cities are there?'] as ResultEnvelope)];
    const readings = await runGraphGolden(onlyCypher);
    const skipped = readings.filter((reading) => reading.status === 'SKIPPED');
    expect(skipped.map((reading) => reading.id)).toEqual(
      GRAPH_GOLDEN_CASES.filter((golden) => golden.dialect === 'sparql').map((golden) => golden.id),
    );
    expect(goldenProblems(readings)).toContain('sparql-scalar-count: no sparql port registered');
  });
});

describe('goldenProblems — drift is reported with the case that drifted', () => {
  const one = (id: string): GraphGoldenCase[] => [GRAPH_GOLDEN_CASES.find((golden) => golden.id === id) as GraphGoldenCase];

  it('names a kind drift', () => {
    const problems = goldenProblems(
      [
        {
          id: 'cypher-series-population',
          status: 'OK',
          intent: 'SERIES_SINGLE_MEASURE',
          kind: 'TABLE',
          text: 'Chart of 4 points across category and value.',
          query: 'MATCH (n:`City`) RETURN n.`category` AS `category`, n.`population` AS `value`',
        },
      ],
      one('cypher-series-population'),
    );
    expect(problems).toEqual(['cypher-series-population: kind expected SERIES, got TABLE']);
  });

  it('names a status drift and stops there', () => {
    const problems = goldenProblems([{ id: 'cypher-unsupported', status: 'OK', kind: 'TABLE', text: 'x' }], one('cypher-unsupported'));
    expect(problems).toEqual(['cypher-unsupported: status expected REJECTED, got OK']);
  });

  it('names an error-code drift', () => {
    const problems = goldenProblems(
      [
        {
          id: 'cypher-empty-refusal',
          status: 'REJECTED',
          intent: 'SERIES_SINGLE_MEASURE',
          kind: 'EMPTY',
          errorCode: 'NL2C_E_NOT_SUPPORTED',
        },
      ],
      one('cypher-empty-refusal'),
    );
    expect(problems).toEqual(['cypher-empty-refusal: errorCode expected NL2C_E_EMPTY_RESULT, got NL2C_E_NOT_SUPPORTED']);
  });

  it('names a text drift with both strings', () => {
    const problems = goldenProblems(
      [
        {
          id: 'cypher-scalar-count',
          status: 'OK',
          intent: 'COUNT_CLASS',
          kind: 'SCALAR',
          text: 'The answer is 5.',
          query: 'MATCH (n:City) RETURN count(n) AS count',
        },
      ],
      one('cypher-scalar-count'),
    );
    expect(problems).toEqual(['cypher-scalar-count: text expected "The answer is 4.", got "The answer is 5."']);
  });

  it('names the rule that actually answered, when it is not the rule the case pins', () => {
    // The case still passes status, kind, text and query; only the rule differs. That is exactly
    // how a case silently stops testing what it was written for — a rule reordered above it takes
    // the question, the expectation still holds, and the rule it was written for is never tried.
    const problems = goldenProblems(
      [
        {
          id: 'cypher-scalar-count',
          status: 'OK',
          kind: 'SCALAR',
          text: 'The answer is 4.',
          query: 'MATCH (n:City) RETURN count(n) AS count',
          intent: 'PROPERTY_QUERY',
        },
      ],
      one('cypher-scalar-count'),
    );
    expect(problems).toEqual(['cypher-scalar-count: intent expected COUNT_CLASS, answered by PROPERTY_QUERY']);
  });

  it('names a case that produced no rule at all', () => {
    const problems = goldenProblems(
      [{ id: 'cypher-scalar-count', status: 'OK', kind: 'SCALAR', text: 'The answer is 4.', query: 'MATCH (n:City) RETURN count(n) AS count' }],
      one('cypher-scalar-count'),
    );
    expect(problems).toEqual(['cypher-scalar-count: intent expected COUNT_CLASS, answered by no rule']);
  });

  it('names a missing query fragment', () => {
    const problems = goldenProblems(
      [
        {
          id: 'cypher-scalar-count',
          status: 'OK',
          intent: 'COUNT_CLASS',
          kind: 'SCALAR',
          text: 'The answer is 4.',
          query: 'MATCH (c:Town) RETURN count(c) AS count',
        },
      ],
      one('cypher-scalar-count'),
    );
    expect(problems).toEqual(['cypher-scalar-count: query does not contain "count(n)"']);
  });

  it('names a reading with no query at all', () => {
    const problems = goldenProblems(
      [{ id: 'cypher-scalar-count', status: 'OK', intent: 'COUNT_CLASS', kind: 'SCALAR', text: 'The answer is 4.' }],
      one('cypher-scalar-count'),
    );
    expect(problems).toEqual(['cypher-scalar-count: query does not contain "count(n)"']);
  });

  it('reports a case with no reading at all', () => {
    expect(goldenProblems([], one('cypher-series-population'))).toEqual(['cypher-series-population: no reading']);
  });

  it('tolerates a case that pins no text, and a kindless reading', () => {
    const cases: GraphGoldenCase[] = [
      { id: 'loose', question: 'anything', dialect: 'cypher', expect: { status: 'REJECTED', errorCode: 'NL2C_E_UNSUPPORTED_QUESTION' } },
    ];
    const reading: GraphGoldenReading[] = [{ id: 'loose', status: 'REJECTED', errorCode: 'NL2C_E_UNSUPPORTED_QUESTION' }];
    expect(goldenProblems(reading, cases)).toEqual([]);
  });

  it('reports a single problem in the singular', () => {
    const report = formatGoldenReport([{ id: 'cypher-scalar-count', status: 'OK', kind: 'TABLE', text: 'x' }], ['a: b']);
    expect(report).toBe('graph golden: 1 problem in 1/1 cases\n  a: b');
  });

  it('formats a failing report with one line per problem', () => {
    const report = formatGoldenReport(
      [{ id: 'cypher-scalar-count', status: 'OK', kind: 'TABLE', text: 'x' }],
      ['cypher-scalar-count: a', 'cypher-scalar-count: b'],
    );
    expect(report).toBe('graph golden: 2 problems in 1/1 cases\n  cypher-scalar-count: a\n  cypher-scalar-count: b');
  });

  it('excludes skipped cases from the denominator of a failing run', () => {
    const report = formatGoldenReport(
      [
        { id: 'cypher-scalar-count', status: 'OK' },
        { id: 'sparql-scalar-count', status: 'SKIPPED' },
      ],
      ['cypher-scalar-count: a'],
    );
    expect(report).toBe('graph golden: 1 problem in 1/2 cases\n  cypher-scalar-count: a');
  });

  it('says "none" when a reading has no kind, no code and no text', () => {
    const cases: GraphGoldenCase[] = [
      { id: 'x', question: 'q', dialect: 'cypher', expect: { status: 'OK', kind: 'SERIES', errorCode: 'NL2C_E_EMPTY_RESULT', text: 'T' } },
    ];
    expect(goldenProblems([{ id: 'x', status: 'OK' }], cases)).toEqual([
      'x: kind expected SERIES, got none',
      'x: errorCode expected NL2C_E_EMPTY_RESULT, got none',
      'x: text expected "T", got ""',
    ]);
  });
});
