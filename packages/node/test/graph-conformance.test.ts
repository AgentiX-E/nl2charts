import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  createCypherEngine,
  createSparqlEngine,
  envelopeOf,
  type GraphEngine,
} from '../src/graph-engines.js';
import {
  CONFORMANCE_CASES,
  CONFORMANCE_FIXTURE,
  conformanceCounts,
  type ConformanceCase,
} from './conformance/corpus.js';

// The conformance run is one test per dialect rather than one per case, because a Kuzu engine
// materialises a database per construction: 45 cases × a fresh database is 45 setups of the same
// fixture. The fixture is read-only by contract, so one engine per dialect is the honest shape —
// and the corpus's own write statements are refused before they reach it, which the sentinel at
// the end of each run proves rather than assumes.

/** The fixture as one document: the default graph's triples, then the quad that names a graph. */
const SPARQL_DATA = [...CONFORMANCE_FIXTURE.triples, ...CONFORMANCE_FIXTURE.quads];

interface Mismatch {
  readonly id: string;
  readonly expected: string;
  readonly observed: string;
}

function mismatch(id: string, expected: string, observed: string): Mismatch {
  return { id, expected, observed };
}

/** What a thrown value looks like in one line, without assuming it is an `Error`. */
function describeFailure(value: unknown): string {
  if (isNl2ChartsError(value)) return `a typed error ${value.code}: ${value.message}`;
  if (value instanceof Error) return `a raw ${value.name}: ${value.message}`;
  return `a thrown ${typeof value}`;
}

/**
 * Run one case and say what went wrong, or nothing.
 *
 * The verdict is checked in both directions: a case promised an answer must not throw, and a case
 * promised a refusal must not answer. Checking only one direction is how a gate that is never
 * called passes its own tests — the refusal cases would all "pass" by being unreachable.
 */
async function check(engine: GraphEngine, item: ConformanceCase): Promise<Mismatch | undefined> {
  let result: Awaited<ReturnType<GraphEngine['run']>> | undefined;
  try {
    result = await engine.run(item.statement);
  } catch (error) {
    if (item.verdict === 'answers') return mismatch(item.id, 'an answer', describeFailure(error));
    if (!isNl2ChartsError(error)) return mismatch(item.id, `a typed error ${item.code}`, describeFailure(error));
    if (item.verdict === 'refused') {
      const expected = `NL2C_E_GUARD_REJECTED with reason ${item.code}`;
      const observed = `${error.code} with reason ${String(error.details.reason)}: ${error.message}`;
      return error.code === 'NL2C_E_GUARD_REJECTED' && error.details.reason === item.code
        ? undefined
        : mismatch(item.id, expected, observed);
    }
    if (error.code !== item.code) return mismatch(item.id, item.code ?? 'a code', `${error.code}: ${error.message}`);
    return undefined;
  }

  if (item.verdict !== 'answers') {
    return mismatch(item.id, item.verdict, `answered with ${result.rows.length} rows`);
  }
  if (item.triples !== undefined && (result.triples?.length ?? -1) !== item.triples) {
    return mismatch(item.id, `${item.triples} triples`, `${result.triples?.length ?? 'none'} triples`);
  }
  if (result.rows.length !== item.rows) {
    return mismatch(item.id, `${item.rows} rows`, `${result.rows.length} rows`);
  }
  // A cell that is `undefined` disappears from JSON and from a tuple projection, so it is a
  // column that looks empty for one row and missing for another. Every cell must survive a
  // round trip through the wire.
  const cells = result.rows.flatMap((row) => Object.values(row));
  if (cells.some((cell) => cell === undefined)) return mismatch(item.id, 'no undefined cell', 'an undefined cell');
  const roundTrip = JSON.parse(JSON.stringify(result.rows)) as unknown[];
  if (roundTrip.length !== result.rows.length) return mismatch(item.id, 'JSON-safe rows', 'a row was lost in JSON');
  return undefined;
}

function report(mismatches: readonly Mismatch[]): string {
  return mismatches.map((item) => `${item.id}: expected ${item.expected}, observed ${item.observed}`).join('\n');
}

function casesFor(dialect: 'sparql' | 'cypher'): readonly ConformanceCase[] {
  return CONFORMANCE_CASES.filter((item) => item.dialect === dialect);
}

// The sentinels: what the store must still hold after every refused statement has been tried on
// it. A guard that is documented but not called passes every refusal test in this file by making
// the refusal unreachable, and the only way to see that is to look at the data afterwards.
// The whole store, not just the default graph: the fixture now carries one quad in a named graph,
// so a sentinel that counted the default graph alone would not see a write that landed in one.
const SPARQL_SENTINEL = 'SELECT (COUNT(*) AS ?n) WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }';
const SPARQL_TRIPLE_COUNT = 24;
const CYPHER_SENTINEL = 'MATCH (c:City) RETURN count(c) AS cities';
const CYPHER_CITY_COUNT = 3;

describe('SPARQL conformance', () => {
  it('answers, refuses or rejects every case exactly as the corpus says', async () => {
    const engine = await createSparqlEngine({ data: SPARQL_DATA, format: 'nq' });
    try {
      const mismatches: Mismatch[] = [];
      for (const item of casesFor('sparql')) {
        const found = await check(engine, item);
        if (found !== undefined) mismatches.push(found);
      }
      expect(report(mismatches)).toBe('');
    } finally {
      await engine.close();
    }
  });

  it('leaves the store untouched after every refused statement', async () => {
    const engine = await createSparqlEngine({ data: SPARQL_DATA, format: 'nq' });
    try {
      for (const item of casesFor('sparql')) await check(engine, item);
      const after = await engine.run(SPARQL_SENTINEL);
      expect(after.rows[0]?.['n']).toBe(String(SPARQL_TRIPLE_COUNT));
    } finally {
      await engine.close();
    }
  });
});

describe('Cypher conformance', () => {
  it('answers, refuses or rejects every case exactly as the corpus says', async () => {
    const engine = await createCypherEngine({ nodes: CONFORMANCE_FIXTURE.nodes, edges: CONFORMANCE_FIXTURE.edges });
    try {
      const mismatches: Mismatch[] = [];
      for (const item of casesFor('cypher')) {
        const found = await check(engine, item);
        if (found !== undefined) mismatches.push(found);
      }
      expect(report(mismatches)).toBe('');
    } finally {
      await engine.close();
    }
  });

  it('leaves the graph untouched after every refused statement', async () => {
    const engine = await createCypherEngine({ nodes: CONFORMANCE_FIXTURE.nodes, edges: CONFORMANCE_FIXTURE.edges });
    try {
      for (const item of casesFor('cypher')) await check(engine, item);
      const after = await engine.run(CYPHER_SENTINEL);
      expect(after.rows[0]?.['cities']).toBe(CYPHER_CITY_COUNT);
    } finally {
      await engine.close();
    }
  });
});

describe('the corpus itself', () => {
  it('names every case once and covers all four verdicts', () => {
    const ids = CONFORMANCE_CASES.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    const counts = conformanceCounts();
    // Floors, not equalities: a corpus may grow without editing this test, but losing cases —
    // the way a table of claims quietly shrinks when one stops holding — fails it.
    expect(counts.answers).toBeGreaterThanOrEqual(75);
    expect(counts.refused).toBeGreaterThanOrEqual(15);
    expect(counts.error).toBeGreaterThanOrEqual(3);
    expect(counts.unsupported).toBeGreaterThanOrEqual(1);
    for (const dialect of ['sparql', 'cypher'] as const) {
      expect(CONFORMANCE_CASES.filter((item) => item.dialect === dialect && item.verdict === 'answers').length)
        .toBeGreaterThanOrEqual(35);
    }
  });

  it('names where every form comes from', () => {
    for (const item of CONFORMANCE_CASES) expect(item.source.length).toBeGreaterThan(8);
  });

  it('gives the five forms the last report left blank a verdict of their own', () => {
    // The round-287 report listed these as uncovered and said they should be marked "not
    // applicable rather than left empty". Measuring them was better than marking them: four of the
    // five run, and the fifth fails in the engine with a typed error rather than a blank.
    const ids = new Set(CONFORMANCE_CASES.map((item) => item.id));
    for (const id of ['sparql/from', 'sparql/from-named', 'sparql/graph', 'sparql/service', 'sparql/with']) {
      expect(ids.has(id)).toBe(true);
    }
  });
});

// Three constructs run and answer something openCypher would not. They are pinned here rather than
// in the corpus because the corpus asserts a row count, and what makes these dangerous is the
// *value*: nothing throws, nothing is empty, and the answer looks like data. If Kuzu ever changes
// one of them this test fails, which is the point — the documentation says these are differences,
// and documentation that nobody re-measures is a rumour.
describe('the three silent differences from openCypher, pinned', () => {
  it('counts substring from 1, where openCypher counts from 0', async () => {
    const engine = await createCypherEngine({ nodes: CONFORMANCE_FIXTURE.nodes, edges: CONFORMANCE_FIXTURE.edges });
    try {
      expect((await engine.run('RETURN substring("Beijing", 0, 3) AS s')).rows[0]?.['s']).toBe('');
      expect((await engine.run('RETURN substring("Beijing", 1, 3) AS s')).rows[0]?.['s']).toBe('Bei');
    } finally {
      await engine.close();
    }
  });

  it('returns an internal offset from id(), not the fixture property', async () => {
    const engine = await createCypherEngine({ nodes: CONFORMANCE_FIXTURE.nodes, edges: CONFORMANCE_FIXTURE.edges });
    try {
      const value = (await engine.run('MATCH (c:City) RETURN id(c) AS i')).rows[0]?.['i'];
      expect(value).toMatchObject({ offset: expect.any(Number), table: expect.any(Number) });
    } finally {
      await engine.close();
    }
  });

  it('projects a bare relationship as the engine internal structure', async () => {
    const engine = await createCypherEngine({ nodes: CONFORMANCE_FIXTURE.nodes, edges: CONFORMANCE_FIXTURE.edges });
    try {
      const value = (await engine.run('MATCH (a:City)-[r:SISTER]->(b:City) RETURN r AS r')).rows[0]?.['r'];
      // The four internal fields, plus the edge's own properties: the whole struct is Kuzu's
      // representation, not a value a question could have asked for.
      expect(Object.keys(value as object)).toEqual(expect.arrayContaining(['_src', '_dst', '_label', '_id']));
    } finally {
      await engine.close();
    }
  });

  it('still reports a graph through envelopeOf for the shapes that are triples', async () => {
    const engine = await createSparqlEngine({ data: SPARQL_DATA, format: 'nq' });
    try {
      const envelope = envelopeOf(await engine.run('CONSTRUCT { ?s <http://ex/name2> ?n } WHERE { ?s <http://ex/name> ?n }'));
      expect(envelope.form).toBe('triples');
      expect(envelope.triples?.length).toBe(5);
    } finally {
      await engine.close();
    }
  });
});
