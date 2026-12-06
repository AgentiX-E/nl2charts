import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { GraphSchema, OntologySchema } from '@agentix-e/nl2charts-spec';
import { generateCypherPlan, generateSparqlPlan } from '../src/graph-generate.js';

const GRAPH: GraphSchema = {
  name: 'city',
  labels: ['City'],
  relationshipTypes: ['NEAR'],
  properties: [
    { name: 'name', numeric: false },
    { name: 'population', numeric: true },
  ],
};

const ONTO: OntologySchema = {
  name: 'geo',
  classes: ['City'],
  predicates: [
    { name: 'http://ex/population', numeric: true },
    { name: 'http://ex/name', numeric: false },
  ],
};

describe('generateCypherPlan — schema-driven generation', () => {
  it('counts a label when the question asks how many', () => {
    const plan = generateCypherPlan('how many cities are there?', GRAPH);
    expect(plan.dialect).toBe('cypher');
    expect(plan.intent).toBe('COUNT_CLASS');
    expect(plan.query).toContain('MATCH (n:City)');
    expect(plan.query).toContain('count(');
    expect(plan.expectedKind).toBe('SCALAR');
  });

  it('sums a numeric property when the question asks for a total', () => {
    const plan = generateCypherPlan('what is the total population of cities?', GRAPH);
    expect(plan.intent).toBe('SUM_PROPERTY');
    expect(plan.query).toContain('sum(n.population)');
    expect(plan.expectedKind).toBe('SCALAR');
  });

  it('lists a property as a series when the question names a measure', () => {
    const plan = generateCypherPlan('show each city population', GRAPH);
    expect(plan.intent).toBe('SERIES_SINGLE_MEASURE');
    expect(plan.query).toContain('n.name');
    expect(plan.query).toContain('n.population');
    expect(plan.expectedKind).toBe('SERIES');
  });

  it('returns a three-column table when the schema offers two measures', () => {
    const measured: GraphSchema = {
      ...GRAPH,
      properties: [...GRAPH.properties, { name: 'area', numeric: true }],
    };
    const plan = generateCypherPlan('list city name, population and area', measured);
    expect(plan.intent).toBe('TABLE_MULTI_MEASURE');
    expect(plan.expectedKind).toBe('TABLE');
    expect(plan.query).toBe('MATCH (n:City) RETURN n.name AS name, n.population AS population, n.area AS area');
  });

  it('answers a single measure as a series, because two columns are a series by observation', () => {
    // The declared kind has to agree with what the result will be classified as. Emitting
    // `name` plus one measure and calling it a table produced a TABLE declaration that was
    // observed as a SERIES on every call — a disagreement, not a table.
    const plan = generateCypherPlan('list city name and population', GRAPH);
    expect(plan.intent).toBe('SERIES_SINGLE_MEASURE');
    expect(plan.expectedKind).toBe('SERIES');
  });

  it('answers a boolean question about a relationship', () => {
    const plan = generateCypherPlan('is there a near relationship between cities?', GRAPH);
    expect(plan.intent).toBe('ASK_RELATIONSHIP');
    expect(plan.dialect).toBe('cypher');
    expect(plan.expectedKind).toBe('BOOLEAN');
  });

  it('refuses a question whose vocabulary is not in the schema', () => {
    expect.assertions(2);
    try {
      generateCypherPlan('how many galaxies are there?', GRAPH);
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_NOT_SUPPORTED');
    }
  });

  it('uses only vocabulary from the schema', () => {
    const renamed: GraphSchema = {
      name: 'town',
      labels: ['Town'],
      relationshipTypes: ['ADJACENT'],
      properties: [{ name: 'headcount', numeric: true }],
    };
    const plan = generateCypherPlan('how many towns are there?', renamed);
    expect(plan.query).toContain('Town');
    expect(plan.query).not.toContain('City');
  });
});

/** The code a refusing generator throws, or the plan it returned when it did not. */
function refusalOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(isNl2ChartsError(error)).toBe(true);
    return (error as { code: string }).code;
  }
  throw new Error('expected the generator to refuse');
}

describe('generateCypherPlan — degenerate schemas refuse rather than fabricate', () => {
  it('refuses a relationship question when the schema declares no relationship type', () => {
    const noRelations: GraphSchema = { ...GRAPH, relationshipTypes: [] };
    expect(refusalOf(() => generateCypherPlan('is there a near relationship between cities?', noRelations))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('refuses a total when the schema declares no numeric property', () => {
    const noNumbers: GraphSchema = { ...GRAPH, properties: [{ name: 'name', numeric: false }] };
    expect(refusalOf(() => generateCypherPlan('what is the total population of cities?', noNumbers))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('refuses a table when the schema declares no non-numeric property', () => {
    const onlyMeasures: GraphSchema = {
      ...GRAPH,
      properties: [{ name: 'population', numeric: true }, { name: 'area', numeric: true }],
    };
    expect(refusalOf(() => generateCypherPlan('list city name, population and area', onlyMeasures))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('refuses a series when the schema declares no non-numeric property', () => {
    const onlyMeasures: GraphSchema = { ...GRAPH, properties: [{ name: 'population', numeric: true }] };
    expect(refusalOf(() => generateCypherPlan('show each city population', onlyMeasures))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('refuses a series when the schema declares no numeric property', () => {
    const noNumbers: GraphSchema = { ...GRAPH, properties: [{ name: 'name', numeric: false }] };
    expect(refusalOf(() => generateCypherPlan('show each city population', noNumbers))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('refuses a property query whose label is not in the schema', () => {
    expect(refusalOf(() => generateCypherPlan('describe the galaxies', GRAPH))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('answers a question with no intent word with a fixed-width entity table', () => {
    // The catch-all used to return the node and declare GRAPH. Measured through the adapter,
    // `MATCH (n:City) RETURN n` observes one column of engine structs and classifies as TABLE:
    // the declaration was false and the cells were `{ _id, _label, … }`. A graph also needs
    // edges, which a node dump has none of.
    const plan = generateCypherPlan('describe the city', GRAPH);
    expect(plan.intent).toBe('PROPERTY_QUERY');
    expect(plan.query).toBe('MATCH (n:City) RETURN labels(n) AS label, n.name AS name, n.population AS population');
    expect(plan.expectedKind).toBe('TABLE');
    expect(plan.slots).toEqual({ label: 'City', name: 'name', measure: 'population' });
  });

  it('refuses an entity table when the schema declares no measure to fill its third column', () => {
    // Three columns is how a rule guarantees TABLE: one column with one row is a SCALAR and one
    // column with many rows is a TABLE, so a rule that wants a fixed kind needs a fixed width.
    const namesOnly: GraphSchema = { ...GRAPH, properties: [{ name: 'name', numeric: false }] };
    expect(refusalOf(() => generateCypherPlan('describe the city', namesOnly))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('falls back to the first numeric property when the question names none', () => {
    const plan = generateCypherPlan('what is the total of cities?', GRAPH);
    expect(plan.intent).toBe('SUM_PROPERTY');
    expect(plan.query).toContain('sum(n.population)');
  });

  it('refuses a relationship question whose label is not in the schema', () => {
    expect(refusalOf(() => generateCypherPlan('is there a near relationship between galaxies?', GRAPH))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('refuses a total whose label is not in the schema', () => {
    expect(refusalOf(() => generateCypherPlan('what is the total population of galaxies?', GRAPH))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('refuses a table whose label is not in the schema', () => {
    const measured: GraphSchema = { ...GRAPH, properties: [...GRAPH.properties, { name: 'area', numeric: true }] };
    expect(refusalOf(() => generateCypherPlan('list galaxy name, population and area', measured))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('refuses a series whose label is not in the schema', () => {
    expect(refusalOf(() => generateCypherPlan('show each galaxy population', GRAPH))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('does not read a bare conjunction as a multi-measure table', () => {
    const plan = generateCypherPlan('describe the city and the town', GRAPH);
    expect(plan.intent).toBe('PROPERTY_QUERY');
  });

  it('keeps a count question a count even when it names a conjunction', () => {
    const plan = generateCypherPlan('how many cities and towns are there?', GRAPH);
    expect(plan.intent).toBe('COUNT_CLASS');
    expect(plan.query).toBe('MATCH (n:City) RETURN count(n) AS count');
  });
});

describe('generateSparqlPlan — schema-driven generation', () => {
  it('counts subjects that carry the named predicate', () => {
    const plan = generateSparqlPlan('how many population records are there?', ONTO);
    expect(plan.dialect).toBe('sparql');
    expect(plan.intent).toBe('COUNT_CLASS');
    expect(plan.query).toContain('COUNT');
    expect(plan.query).toContain('http://ex/population');
    expect(plan.expectedKind).toBe('SCALAR');
  });

  it('asks a boolean question', () => {
    const plan = generateSparqlPlan('is there any population data?', ONTO);
    expect(plan.intent).toBe('ASK_CAPITAL');
    expect(plan.query.startsWith('ASK')).toBe(true);
    expect(plan.expectedKind).toBe('BOOLEAN');
  });

  it('declares a two-column subject/object query a series, matching the classifier', () => {
    const plan = generateSparqlPlan('list the population of every record', ONTO);
    expect(plan.intent).toBe('PROPERTY_QUERY');
    expect(plan.query).toContain('http://ex/population');
    expect(plan.expectedKind).toBe('SERIES');
  });

  it('refuses a question with no schema vocabulary', () => {
    expect.assertions(2);
    try {
      generateSparqlPlan('how many dragons live here?', ONTO);
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_NOT_SUPPORTED');
    }
  });

  it('uses only schema predicates', () => {
    const plan = generateSparqlPlan('list the population of every record', ONTO);
    expect(plan.query).toContain('http://ex/population');
    expect(plan.query).not.toContain('http://ex/unknown');
  });

  it('refuses a property question whose predicate is not in the schema', () => {
    expect(refusalOf(() => generateSparqlPlan('describe the dragons', ONTO))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('refuses an ask whose predicate is not in the schema', () => {
    expect(refusalOf(() => generateSparqlPlan('is there any dragon data?', ONTO))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('refuses a count whose predicate is not in the schema', () => {
    expect(refusalOf(() => generateSparqlPlan('how many dragons are there?', ONTO))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('queries a property without an intent word', () => {
    const plan = generateSparqlPlan('describe the population', ONTO);
    expect(plan.intent).toBe('PROPERTY_QUERY');
    expect(plan.query).toBe('SELECT ?s ?o WHERE { ?s <http://ex/population> ?o }');
    expect(plan.expectedKind).toBe('SERIES');
  });

  it('matches a predicate declared as a bare local name', () => {
    const bare: OntologySchema = {
      name: 'geo',
      classes: ['City'],
      predicates: [{ name: 'population', numeric: true }],
    };
    const plan = generateSparqlPlan('list the population of every record', bare);
    expect(plan.intent).toBe('PROPERTY_QUERY');
    expect(plan.query).toContain('<population>');
  });
});
