/**
 * The Text2Sparql instrument, checked against the graph it claims to measure.
 *
 * Same argument as the Cypher corpus's tests, and one addition that only applies here: a SPARQL
 * fixture can name a predicate that the ontology does not declare and an entity that the data does
 * not hold, and both failures look identical from the outside — an empty result, which a
 * comparison then calls a wrong answer rather than a broken question. So the tests below hold the
 * corpus to the fixture: every IRI a gold query writes is either a declared predicate or a subject
 * the fixture actually carries.
 *
 * Nothing here pins a score. The rule arm's reading is a measurement and belongs in the report; a
 * number in a test is a number nobody can improve without editing the test.
 */
import { describe, expect, it } from 'vitest';
import { createSparqlEngine, envelopeOf, ontologySchemaOf } from '@agentix-e/nl2charts-node/graph';
import { SPARQL_BENCH_CASES } from '../eval/graph/sparql-corpus.js';
import {
  EX,
  RDF_TYPE,
  SPARQL_CLASS_IRIS,
  SPARQL_ENTITIES,
  SPARQL_FIXTURE,
  SPARQL_PREDICATE_IRIS,
  SPARQL_PREDICATE_SCHEMA,
  predicateSchemaOf,
} from '../eval/graph/sparql-fixture.js';
import { openSuite, parseArmArgs, resolverOf, runArm } from '../eval/graph/run.js';

const CATEGORIES = ['exact', 'aggregation', 'boolean', 'multi-hop'] as const;

/** Every IRIs an expression names, without the angle brackets the syntax requires. */
function exIrisIn(text: string): readonly string[] {
  return [...text.matchAll(/<(http:\/\/ex\/[^>]*)>/gu)].map((match) => match[1] as string);
}

/** The subjects the fixture declares, read from the first term of each line, unbracketed. */
function fixtureSubjects(): ReadonlySet<string> {
  return new Set(SPARQL_FIXTURE.map((line) => line.slice(1, line.indexOf('>'))));
}

describe('the SPARQL corpus is a corpus', () => {
  it('has twenty unique ids, five in each category', () => {
    const ids = SPARQL_BENCH_CASES.map((bench) => bench.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
    for (const category of CATEGORIES) {
      expect(SPARQL_BENCH_CASES.filter((bench) => bench.category === category), category).toHaveLength(5);
    }
  });

  it('names only predicates the ontology declares, classes it declares, and subjects the fixture holds', async () => {
    const declared = new Set([...SPARQL_PREDICATE_IRIS, ...SPARQL_CLASS_IRIS]);
    const subjects = fixtureSubjects();
    for (const bench of SPARQL_BENCH_CASES) {
      const named = exIrisIn(bench.gold);
      expect(named.length, bench.id).toBeGreaterThan(0);
      for (const iri of named) {
        // A term that is neither declared nor held is a typo, and a typo here is invisible: the
        // query still runs, still returns nothing, and the reading blames the generator.
        if (!declared.has(iri) && !subjects.has(iri)) {
          throw new Error(`${bench.id} names ${iri}, which is neither a predicate nor a fixture subject`);
        }
      }
    }
  });

  it('every gold query runs, and none of them is silently empty', async () => {
    const engine = await createSparqlEngine({ data: SPARQL_FIXTURE });
    try {
      for (const bench of SPARQL_BENCH_CASES) {
        const result = envelopeOf(await engine.run(bench.gold));
        // A boolean answer arrives as one row holding the truth, so only row-shaped questions can
        // be asked whether their gold returned anything.
        if (bench.yesNo !== true) expect(result.rows.length, bench.id).toBeGreaterThan(0);
      }
    } finally {
      await engine.close();
    }
  });

  it('derives the range of every predicate from the triples, not from a table beside them', () => {
    const byName = new Map(SPARQL_PREDICATE_SCHEMA.map((predicate) => [predicate.name, predicate]));
    // The chain the model got wrong: a person's birth place is a city, and the country is one hop
    // further. Both halves are in the schema now.
    expect(byName.get(`${EX}birthPlace`)).toMatchObject({ from: ['Person'], to: ['City'] });
    expect(byName.get(`${EX}country`)).toMatchObject({ from: ['City'], to: ['Country'] });
    expect(byName.get(`${EX}director`)).toMatchObject({ from: ['Film'], to: ['Person'] });
    // A literal-valued predicate reaches no individual, so it has no `to`.
    expect(byName.get(`${EX}population`)?.to).toBeUndefined();
    expect(byName.get(`${EX}population`)?.numeric).toBe(true);
    // Every predicate the ontology declares is derived from at least one triple.
    for (const predicate of SPARQL_PREDICATE_SCHEMA) expect(predicate.from?.length ?? 0).toBeGreaterThan(0);
  });

  it('reads a range off any triple set, including the shapes the fixture does not contain', () => {
    const typed = `<${EX}f1> <${RDF_TYPE}> <${EX}Film> .`;
    const untyped = `<${EX}u1> <${EX}name> "Unknown"@en .`;
    const literal = `<${EX}f1> <${EX}releaseYear> "2010"^^<http://www.w3.org/2001/XMLSchema#integer> .`;
    const iriObject = `<${EX}f1> <${EX}director> <${EX}p1> .`;
    const person = `<${EX}p1> <${RDF_TYPE}> <${EX}Person> .`;
    const malformed = 'this is not a triple';
    const schema = predicateSchemaOf([typed, person, untyped, literal, iriObject, malformed]);
    const byName = new Map(schema.map((predicate) => [predicate.name, predicate]));
    // An IRI object names its class; a literal one names none, and the predicate's own `to` stays
    // absent rather than naming a class the store does not have.
    expect(byName.get(`${EX}director`)?.to).toEqual(['Person']);
    expect(byName.get(`${EX}releaseYear`)?.to).toBeUndefined();
    expect(byName.get(`${EX}releaseYear`)?.from).toEqual(['Film']);
    // An untyped subject still declares the predicate, and says nothing about what it is on.
    expect(byName.get(`${EX}name`)).toEqual({ name: `${EX}name`, numeric: false });
    // A line this reader does not understand is skipped, not guessed at.
    expect(byName.get(`${EX}birthPlace`)).toEqual({ name: `${EX}birthPlace`, numeric: false });
    // A class outside this fixture's namespace keeps its full IRI: a local name is a shorthand for
    // one namespace, and shortening another one's would be a range pointing at nothing.
    const foreign = predicateSchemaOf([
      `<${EX}f1> <${RDF_TYPE}> <http://other/Film> .`,
      `<${EX}f1> <${EX}director> <${EX}p1> .`,
      `<${EX}p1> <${RDF_TYPE}> <http://other/Person> .`,
    ]);
    expect(foreign.find((predicate) => predicate.name === `${EX}director`)?.to).toEqual(['http://other/Person']);
  });

  it('counts a class through the assertion, not through a proxy column', async () => {
    const bench = SPARQL_BENCH_CASES.find((candidate) => candidate.id === 'count-all-films');
    expect(bench).toBeDefined();
    const engine = await createSparqlEngine({ data: SPARQL_FIXTURE });
    try {
      const result = envelopeOf(await engine.run((bench as { gold: string }).gold));
      const typed = SPARQL_FIXTURE.filter(
        (line) => line.includes(RDF_TYPE) && line.includes(`<${EX}Film>`),
      ).length;
      // The count is the number of films the fixture types as films — not a constant, and not the
      // number of individuals, which is what the model answered when the prompt could not say
      // "film" at all.
      // A SPARQL literal is a string with a datatype, so the cell is its lexical form: `16`, not
      // the number 16. Both sides of a comparison go through the same adapter, which is why the
      // reading is unaffected — but a test that expected a number here would be asserting a
      // contract the store never made.
      expect(result.rows[0]?.[0]).toBe(String(typed));
      expect(typed).toBeLessThan(SPARQL_ENTITIES.length);
    } finally {
      await engine.close();
    }
  });

  it('carries both answers among the yes/no questions', async () => {
    const engine = await createSparqlEngine({ data: SPARQL_FIXTURE });
    const truths: boolean[] = [];
    try {
      for (const bench of SPARQL_BENCH_CASES.filter((candidate) => candidate.yesNo === true)) {
        const result = envelopeOf(await engine.run(bench.gold));
        truths.push(result.rows[0]?.[0] === true);
      }
    } finally {
      await engine.close();
    }
    // A suite of only "yes" questions is passed by a generator that answers "yes", which is the
    // constant baseline a corpus exists to defeat.
    expect(truths.filter(Boolean).length).toBeGreaterThanOrEqual(2);
    expect(truths.filter((truth) => !truth).length).toBeGreaterThanOrEqual(2);
  });

});

describe('openSuite', () => {
  it('opens the SPARQL suite with the ontology its fixture declares', async () => {
    const { engine, port, cases } = await openSuite('sparql');
    try {
      expect(port).toHaveProperty('sparql');
      expect(port.schema).toEqual(
        ontologySchemaOf(SPARQL_PREDICATE_SCHEMA, 'films-ontology', SPARQL_ENTITIES, SPARQL_CLASS_IRIS),
      );
      // The classes are the same kind of fact as the individuals: without them "how many films"
      // has no expression, and the reading before round 292 answered it about every individual.
      expect(port.schema).toHaveProperty('classes');
      // The reading that made this necessary refused five of twenty questions as empty because the
      // prompt listed predicates and no individuals; a schema without them is the same defect,
      // quieter.
      expect(port.schema).toHaveProperty('entities');
      expect(cases).toBe(SPARQL_BENCH_CASES);
      expect(port.name).toBe('films-ontology');
    } finally {
      await engine.close();
    }
  });

  it('opens the Cypher suite by default, unchanged', async () => {
    const { engine, port, cases } = await openSuite('cypher');
    try {
      expect(port).toHaveProperty('cypher');
      expect(port.name).toBe('ldbc');
      expect(cases).toHaveLength(20);
    } finally {
      await engine.close();
    }
  });

  it('quotes the namespace it was built for, not one it invented', () => {
    expect(EX).toBe('http://ex/');
    expect(SPARQL_PREDICATE_IRIS.every((iri) => iri.startsWith(EX))).toBe(true);
  });

  it('resolves an individual from the vocabulary it declared, and nothing from a vocabulary it did not', async () => {
    const sparql = await openSuite('sparql');
    const cypher = await openSuite('cypher');
    try {
      const resolve = resolverOf(sparql.port.schema);
      expect(resolve?.(`${EX}film_Hero`)).toBe('Hero');
      expect(resolve?.('Hero')).toBe('Hero');
      // A Cypher schema has no individuals to resolve, so the comparison there stays literal —
      // which is right: `p.firstName` is already the value a person would name.
      expect(resolverOf(cypher.port.schema)).toBeUndefined();
    } finally {
      await sparql.engine.close();
      await cypher.engine.close();
    }
  });
});

describe('the runner over the SPARQL suite', () => {
  it('runs every question without the engine refusing a single gold statement', async () => {
    const reading = await runArm('rules', { suite: 'sparql' });
    expect(reading.suite).toBe('sparql');
    expect(reading.total).toBe(20);
    // `unexecutable` means the pipeline produced a statement the engine would not run. Over a
    // corpus whose gold statements all run, that outcome can only come from the generator — but a
    // gold statement that did not run would be scored the same way, which is why the count is
    // asserted here rather than left to be inferred from the score.
    expect(reading.cases.filter((entry) => entry.outcome === 'unexecutable')).toHaveLength(0);
    expect(reading.passed).toBeLessThanOrEqual(20);
    expect(reading.promptTokens).toBe(0);
  });

  it('says which suite a reading belongs to, so two JSON files cannot be confused', async () => {
    const cypher = await runArm('rules', { suite: 'cypher' });
    expect(cypher.suite).toBe('cypher');
    expect(cypher.total).toBe(20);
  });
});

describe('parseArmArgs and the suite flag', () => {
  it('defaults to the Cypher suite, because that is the reading that exists', () => {
    expect(parseArmArgs([])).toEqual({ arm: 'rules', suite: 'cypher', live: false, samples: 1 });
  });

  it('takes a suite by name', () => {
    expect(parseArmArgs(['--arm', 'llm', '--suite', 'sparql', '--live'])).toEqual({
      arm: 'llm',
      suite: 'sparql',
      live: true,
      samples: 1,
    });
  });

  it('refuses a suite it does not have a corpus for', () => {
    expect(() => parseArmArgs(['--suite', 'sql'])).toThrow(/--suite takes cypher, sparql, cinema/);
  });
});
