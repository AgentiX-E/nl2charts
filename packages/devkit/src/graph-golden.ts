/**
 * The graph-query golden set: what the pipeline is expected to read, frozen.
 *
 * A golden here is not a snapshot of a string. It is a *reading* — status, observed kind,
 * named refusal, answer text, and a fragment of the query that must appear — so a change in
 * the generator, the classifier or the text card shows up as a diff with a name attached to
 * it. `graphGoldenHash` covers the set itself: editing an expectation without meaning to is
 * a change to the specification, and the hash makes that visible in review.
 *
 * The fixture is shipped as data rather than as an engine, because `devkit` may not import
 * `node` (PLT4). A host feeds the same nodes and triples to whatever engine it runs; the
 * expectations below are the readings that fixture produces.
 */
import { createGraphAsk } from '@agentix-e/nl2charts-ai/graph';
import type { GraphDbPort, OntologyDbPort, ResultKind } from '@agentix-e/nl2charts-spec';

export type GraphGoldenDialect = 'sparql' | 'cypher';

/**
 * The fixture the expectations are written against: four cities with two measures each (a
 * table needs three columns to be observed as a table), two proximity edges, and the same
 * population values as triples. A host that runs a different corpus can still use
 * the cases — the structural fields are what travel; `text` is only compared when the case
 * states it, which is a statement about this data.
 */
export const GRAPH_GOLDEN_FIXTURE = {
  nodes: [
    { id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154, area: 16410 } },
    { id: 'sh', labels: ['City'], props: { name: 'Shanghai', population: 2487, area: 6340 } },
    { id: 'sz', labels: ['City'], props: { name: 'Shenzhen', population: 1756, area: 1997 } },
    { id: 'cd', labels: ['City'], props: { name: 'Chengdu', population: 2094, area: 14335 } },
  ],
  edges: [
    { from: 'bj', to: 'sh', type: 'NEAR', props: {} },
    { from: 'sh', to: 'sz', type: 'NEAR', props: {} },
  ],
  triples: [
    '<http://ex/bj> <http://ex/pop> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .',
    '<http://ex/sh> <http://ex/pop> "2487"^^<http://www.w3.org/2001/XMLSchema#integer> .',
    '<http://ex/sz> <http://ex/pop> "1756"^^<http://www.w3.org/2001/XMLSchema#integer> .',
    '<http://ex/cd> <http://ex/pop> "2094"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  ],
} as const;

export interface GraphGoldenExpectation {
  readonly status: 'OK' | 'REJECTED';
  /** The observed kind. Absent means the case expects a refusal before execution. */
  readonly kind?: ResultKind;
  readonly errorCode?: string;
  /** Compared only when present: a statement about `GRAPH_GOLDEN_FIXTURE`, not about data. */
  readonly text?: string;
  /** A fragment the generated query must contain, so the case also pins the vocabulary. */
  readonly queryContains?: string;
}

export interface GraphGoldenCase {
  readonly id: string;
  readonly question: string;
  readonly dialect: GraphGoldenDialect;
  readonly expect: GraphGoldenExpectation;
}

/**
 * Nine cases, of which two are deliberate negative controls.
 *
 * The controls matter more than the positive cases: a pipeline that answers "nothing" for an
 * empty result and a fabricated table for a question it cannot place would pass every positive
 * case in this list.
 *
 * The ninth case is the catch-all rule. It had no case until round 287, and it was wrong in the
 * one way a golden set exists to catch: `PROPERTY_QUERY` declared `GRAPH` while `RETURN n`
 * observes a one-column table of engine structs, so `declaredKind` and `kindFromObservation`
 * disagreed on every question that reached it — the disagreement the pipeline records and calls a
 * defect, invisible because no case ever asked.
 */
export const GRAPH_GOLDEN_CASES: readonly GraphGoldenCase[] = [
  {
    id: 'cypher-series-population',
    question: 'show each city population',
    dialect: 'cypher',
    expect: {
      status: 'OK',
      kind: 'SERIES',
      text: 'Chart of 4 points across category and value.',
      queryContains: 'n.population AS value',
    },
  },
  {
    id: 'cypher-table-two-measures',
    question: 'list city name, population and area',
    dialect: 'cypher',
    expect: {
      status: 'OK',
      kind: 'TABLE',
      text: 'Table of 4 rows and 3 columns: name, population, area.',
      queryContains: 'n.name AS name',
    },
  },
  {
    id: 'cypher-scalar-count',
    question: 'how many cities are there?',
    dialect: 'cypher',
    expect: { status: 'OK', kind: 'SCALAR', text: 'The answer is 4.', queryContains: 'count(n)' },
  },
  {
    id: 'cypher-scalar-sum',
    question: 'what is the total population of cities?',
    dialect: 'cypher',
    expect: { status: 'OK', kind: 'SCALAR', text: 'The answer is 8491.', queryContains: 'sum(n.population)' },
  },
  {
    id: 'cypher-boolean-relation',
    question: 'is there a near relationship between cities?',
    dialect: 'cypher',
    expect: { status: 'OK', kind: 'BOOLEAN', text: 'The answer is yes.', queryContains: 'count(r) > 0' },
  },
  {
    id: 'cypher-empty-refusal',
    question: 'show each city population',
    dialect: 'cypher',
    expect: { status: 'REJECTED', kind: 'EMPTY', errorCode: 'NL2C_E_EMPTY_RESULT' },
  },
  {
    id: 'cypher-unsupported',
    question: 'tell me a joke',
    dialect: 'cypher',
    expect: { status: 'REJECTED', errorCode: 'NL2C_E_UNSUPPORTED_QUESTION' },
  },
  {
    id: 'cypher-entity-table',
    question: 'cities',
    dialect: 'cypher',
    // The catch-all: no intent word, no measure word. Three columns of fixed width, so the
    // observation is TABLE whatever the schema declares beyond the first name and measure.
    expect: {
      status: 'OK',
      kind: 'TABLE',
      text: 'Table of 4 rows and 3 columns: label, name, population.',
      queryContains: 'labels(n) AS label',
    },
  },
  {
    id: 'sparql-scalar-count',
    question: 'how many population records are there?',
    dialect: 'sparql',
    expect: { status: 'OK', kind: 'SCALAR', text: 'The answer is 4.', queryContains: 'http://ex/pop' },
  },
];

/**
 * A stable 32-bit FNV-1a over the canonical form of the cases.
 *
 * Canonical, not `JSON.stringify(cases)`: key order in an object literal is a property of the
 * source file, so a hash over the source form would change when a field is moved and stay the
 * same when one is edited in place. Here the fields are emitted in a fixed order.
 */
export function graphGoldenHash(cases: readonly GraphGoldenCase[] = GRAPH_GOLDEN_CASES): string {
  const canonical = cases
    .map((golden) =>
      [
        golden.id,
        golden.dialect,
        golden.question,
        golden.expect.status,
        golden.expect.kind ?? '',
        golden.expect.errorCode ?? '',
        golden.expect.text ?? '',
        golden.expect.queryContains ?? '',
      ].join('\u0000'),
    )
    .join('\u0001');
  let hash = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** One case's reading, in the shape a report can diff. */
export interface GraphGoldenReading {
  readonly id: string;
  readonly status: 'OK' | 'REJECTED' | 'SKIPPED';
  readonly kind?: ResultKind;
  readonly errorCode?: string;
  readonly text?: string;
  readonly query?: string;
}

function speaks(port: GraphDbPort | OntologyDbPort, dialect: GraphGoldenDialect): boolean {
  return dialect === 'cypher'
    ? typeof (port as GraphDbPort).cypher === 'function'
    : typeof (port as OntologyDbPort).sparql === 'function';
}

/**
 * Where the readings come from: one port per dialect, or one port per case.
 *
 * The list form suits a deployment with one engine per language. The function form exists for
 * the case a list cannot express — the same question read against two different corpora (a
 * populated graph and an empty one), which is exactly the pair the empty-result control needs.
 */
export type GraphGoldenPorts =
  | readonly (GraphDbPort | OntologyDbPort)[]
  | ((golden: GraphGoldenCase) => GraphDbPort | OntologyDbPort | undefined);

/**
 * Run every case and record how the pipeline read it.
 *
 * A case whose dialect has no port is `SKIPPED` rather than failed: a host that only speaks
 * Cypher is not wrong about a SPARQL case, and a suite that reddened for it would teach people
 * to ignore the suite.
 */
export async function runGraphGolden(
  ports: GraphGoldenPorts,
  cases: readonly GraphGoldenCase[] = GRAPH_GOLDEN_CASES,
): Promise<readonly GraphGoldenReading[]> {
  const readings: GraphGoldenReading[] = [];
  for (const golden of cases) {
    const port = typeof ports === 'function' ? ports(golden) : ports.find((candidate) => speaks(candidate, golden.dialect));
    if (port === undefined) {
      readings.push({ id: golden.id, status: 'SKIPPED' });
      continue;
    }
    const ask = createGraphAsk({ ports: [port] });
    const answer = await ask.ask(golden.question);
    readings.push({
      id: golden.id,
      status: answer.status,
      ...(answer.kind === undefined ? {} : { kind: answer.kind }),
      ...(answer.status === 'REJECTED' ? { errorCode: answer.errorCode } : {}),
      text: answer.text,
      ...(answer.query === undefined ? {} : { query: answer.query }),
    });
  }
  return readings;
}

/** Everything a reading got wrong, as sentences a report can print. */
export function goldenProblems(
  readings: readonly GraphGoldenReading[],
  cases: readonly GraphGoldenCase[] = GRAPH_GOLDEN_CASES,
): readonly string[] {
  const byId = new Map(readings.map((reading) => [reading.id, reading]));
  const problems: string[] = [];
  for (const golden of cases) {
    const reading = byId.get(golden.id);
    if (reading === undefined) {
      problems.push(`${golden.id}: no reading`);
      continue;
    }
    if (reading.status === 'SKIPPED') {
      problems.push(`${golden.id}: no ${golden.dialect} port registered`);
      continue;
    }
    if (reading.status !== golden.expect.status) {
      problems.push(`${golden.id}: status expected ${golden.expect.status}, got ${reading.status}`);
      continue;
    }
    if (golden.expect.kind !== undefined && reading.kind !== golden.expect.kind) {
      problems.push(`${golden.id}: kind expected ${golden.expect.kind}, got ${reading.kind ?? 'none'}`);
    }
    if (golden.expect.errorCode !== undefined && reading.errorCode !== golden.expect.errorCode) {
      problems.push(`${golden.id}: errorCode expected ${golden.expect.errorCode}, got ${reading.errorCode ?? 'none'}`);
    }
    if (golden.expect.text !== undefined && reading.text !== golden.expect.text) {
      problems.push(`${golden.id}: text expected "${golden.expect.text}", got "${reading.text ?? ''}"`);
    }
    if (golden.expect.queryContains !== undefined && reading.query?.includes(golden.expect.queryContains) !== true) {
      problems.push(`${golden.id}: query does not contain "${golden.expect.queryContains}"`);
    }
  }
  return problems;
}

/**
 * A report for a CI log: how many cases matched, and one line per problem.
 *
 * It counts *problems*, not cases. An earlier version subtracted the number of problem
 * sentences from the number of cases and reported `-1/1` when one case drifted in three ways;
 * the honest shape is "three problems", because that is what the reader has to fix.
 */
export function formatGoldenReport(readings: readonly GraphGoldenReading[], problems: readonly string[]): string {
  const skipped = readings.filter((reading) => reading.status === 'SKIPPED').length;
  const ran = readings.length - skipped;
  const head =
    problems.length === 0
      ? `graph golden: ${ran}/${readings.length} cases match`
      : `graph golden: ${problems.length} problem${problems.length === 1 ? '' : 's'} in ${ran}/${readings.length} cases`;

  return problems.length === 0 ? head : `${head}\n${problems.map((problem) => `  ${problem}`).join('\n')}`;
}
