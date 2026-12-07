import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { GraphSchema, OntologySchema } from '@agentix-e/nl2charts-spec';
import { generateCypherPlan, generateSparqlPlan, graphGeneratorRules } from '../src/graph-generate.js';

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
    expect(plan.query).toContain('MATCH (n:`City`)');
    expect(plan.query).toContain('count(');
    expect(plan.expectedKind).toBe('SCALAR');
  });

  it('sums a numeric property when the question asks for a total', () => {
    const plan = generateCypherPlan('what is the total population of cities?', GRAPH);
    expect(plan.intent).toBe('SUM_PROPERTY');
    expect(plan.query).toContain('sum(n.`population`)');
    expect(plan.expectedKind).toBe('SCALAR');
  });

  it('lists a property as a series when the question names a measure', () => {
    const plan = generateCypherPlan('show each city population', GRAPH);
    expect(plan.intent).toBe('SERIES_SINGLE_MEASURE');
    expect(plan.query).toContain('n.`name`');
    expect(plan.query).toContain('n.`population`');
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
    expect(plan.query).toBe('MATCH (n:`City`) RETURN n.`name` AS `name`, n.`population` AS `population`, n.`area` AS `area`');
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
    expect(plan.query).toBe('MATCH (n:`City`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`population` AS `population`');
    expect(plan.expectedKind).toBe('TABLE');
    expect(plan.slots).toEqual({ label: 'City', name: 'name', measure: 'population' });
  });

  it('refuses an entity table when the schema declares no measure to fill its third column', () => {
    // Three columns is how a rule guarantees TABLE: one column with one row is a SCALAR and one
    // column with many rows is a TABLE, so a rule that wants a fixed kind needs a fixed width.
    const namesOnly: GraphSchema = { ...GRAPH, properties: [{ name: 'name', numeric: false }] };
    expect(refusalOf(() => generateCypherPlan('describe the city', namesOnly))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('refuses a total when the question names no numeric property', () => {
    // Round 290 removed the fallback: "total of cities" names no measure, and answering with the
    // first numeric column is a number about a column nobody asked about. The refusal is the only
    // answer that is about the question.
    expect(refusalOf(() => generateCypherPlan('what is the total of cities?', GRAPH))).toBe('NL2C_E_NOT_SUPPORTED');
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
    expect(plan.query).toBe('MATCH (n:`City`) RETURN count(n) AS `count`');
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
    expect(plan.intent).toBe('ASK_PREDICATE');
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

  it('matches a predicate declared with a fragment, where the local name follows #', () => {
    // Splitting on `/` alone leaves `onto#population` as the word to look for, so a vocabulary
    // written in the fragment form is unnameable and every question about it refuses.
    const fragmented: OntologySchema = {
      name: 'onto',
      classes: [],
      predicates: [{ name: 'http://example.org/onto#population', numeric: true }],
    };
    const plan = generateSparqlPlan('describe the population', fragmented);
    expect(plan.intent).toBe('PROPERTY_QUERY');
    expect(plan.query).toContain('http://example.org/onto#population');
  });
});

// A schema word is matched as a word. Until round 288 the match began with `includes`, so
// "velocity" reached the label `City` (v-e-l-o-**city**) and a question about speed was answered
// with a table of cities: no refusal, no empty result, a confident answer to a different question.
// The docstring above `namesWord` already promised whole-word matching; the code did not keep it,
// and no test asked.
describe('schema vocabulary — a word matches a word, not a substring', () => {
  it('does not read "velocity" as the label City', () => {
    expect(refusalOf(() => generateCypherPlan('what is the velocity of each item', GRAPH))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('does not read "capability" as the label Cap', () => {
    const caps: GraphSchema = { ...GRAPH, labels: ['Cap'] };
    expect(refusalOf(() => generateCypherPlan('what is the capability of the system', caps))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('does not read "popular" as the predicate population', () => {
    expect(refusalOf(() => generateSparqlPlan('how many popular records are there?', ONTO))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('does not read "popularity" as the measure pop', () => {
    // A substring match read `pop` inside "popularity" and summed a column the question never
    // named. A word match names neither measure, and since round 290 that is a refusal rather than
    // a fallback to the first one — the failure the substring test used to hide behind.
    const measured: GraphSchema = {
      ...GRAPH,
      properties: [
        { name: 'name', numeric: false },
        { name: 'area', numeric: true },
        { name: 'pop', numeric: true },
      ],
    };
    expect(refusalOf(() => generateCypherPlan('what is the total popularity of cities?', measured))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('still reads a regular plural, a y→ies plural and an exact word', () => {
    expect(generateCypherPlan('how many cities are there?', GRAPH).intent).toBe('COUNT_CLASS');
    expect(generateCypherPlan('how many city records are there?', GRAPH).intent).toBe('COUNT_CLASS');
    expect(generateCypherPlan('what is the total population of cities?', GRAPH).query).toContain('sum(n.`population`)');
    const city: GraphSchema = { ...GRAPH, labels: ['City'], properties: [{ name: 'name', numeric: false }, { name: 'pop', numeric: true }] };
    expect(generateCypherPlan('what is the total pop of cities?', city).query).toContain('sum(n.`pop`)');
  });
});

// The list the golden gate reads. It is pinned as a literal because adding a rule is a change to
// the capability's surface: a new intent must arrive with a case that exercises it, and this line
// is where that requirement becomes visible instead of being discovered by reading `matches`.
describe('graphGeneratorRules — the intents a generator can emit', () => {
  it('names every Cypher rule, in the order it is tried', () => {
    expect(graphGeneratorRules('cypher')).toEqual([
      'ASK_RELATIONSHIP',
      'COUNT_CLASS',
      'SUM_PROPERTY',
      'TABLE_MULTI_MEASURE',
      'SERIES_SINGLE_MEASURE',
      'PROPERTY_QUERY',
    ]);
  });

  it('names every SPARQL rule, in the order it is tried', () => {
    expect(graphGeneratorRules('sparql')).toEqual(['ASK_PREDICATE', 'COUNT_CLASS', 'PROPERTY_QUERY']);
  });

  it('ends each list with the catch-all, so the last rule claims every remaining question', () => {
    for (const dialect of ['cypher', 'sparql'] as const) {
      const rules = graphGeneratorRules(dialect);
      expect(rules[rules.length - 1]).toBe('PROPERTY_QUERY');
    }
  });
});

// The generator writes grammar around words it took from a schema. Those words are data: a caller
// may have a table called `Order`, a column called `order`, or a column called `label` — and the
// query has to stay the query the caller's vocabulary describes.
describe('identifiers — a schema word is data, never syntax', () => {
  const orderSchema: GraphSchema = {
    name: 'shop',
    labels: ['Order'],
    relationshipTypes: ['CONTAINS'],
    properties: [
      { name: 'name', numeric: false },
      { name: 'order', numeric: true },
    ],
  };

  it('quotes a label the grammar reserves', () => {
    // `MATCH (n:Order)` is a parser error, not a query: measured against Kuzu 0.11.3 it yields
    // "Parser exception: mismatched input 'order' expecting PRIMARY" while building the fixture.
    expect(generateCypherPlan('how many orders are there?', orderSchema).query).toBe(
      'MATCH (n:`Order`) RETURN count(n) AS `count`',
    );
  });

  it('quotes a property and the alias it is projected under', () => {
    expect(generateCypherPlan('what is the total order?', orderSchema).query).toBe(
      'MATCH (n:`Order`) RETURN sum(n.`order`) AS `total`',
    );
  });

  it('keeps result aliases distinct when the schema itself has a property called label', () => {
    // The catch-all derives a column `label` from `labels(n)`; a schema with a non-numeric property
    // named `label` then projected two columns with one name, and Kuzu answers "Binder exception:
    // Multiple result column with the same name label are not supported" — on every call, for a
    // schema that is perfectly legal.
    const labelled: GraphSchema = {
      name: 'geo',
      labels: ['City'],
      relationshipTypes: ['NEAR'],
      properties: [
        { name: 'label', numeric: false },
        { name: 'population', numeric: true },
      ],
    };
    const plan = generateCypherPlan('city facts', labelled);
    expect(plan.intent).toBe('PROPERTY_QUERY');
    const aliases = [...plan.query.matchAll(/ AS `([^`]+)`/g)].map((match) => match[1]);
    expect(aliases).toEqual(['label_1', 'label', 'population']);
    expect(new Set(aliases).size).toBe(aliases.length);
  });

  it('takes the next free alias when the first candidate is a property too', () => {
    // The suffix search is a loop, so the second iteration is a case: a schema whose measure is
    // called `label_1` projects that name too, and the derived column must skip past it as well.
    const crowded: GraphSchema = {
      name: 'geo',
      labels: ['City'],
      relationshipTypes: ['NEAR'],
      properties: [
        { name: 'label', numeric: false },
        { name: 'label_1', numeric: true },
      ],
    };
    const plan = generateCypherPlan('city facts', crowded);
    expect(plan.query).toContain('labels(n) AS `label_2`');
  });

  it('leaves a schema with no collision on the plain alias, so an answer keeps its column names', () => {
    const plain: GraphSchema = {
      name: 'geo',
      labels: ['City'],
      relationshipTypes: ['NEAR'],
      properties: [
        { name: 'name', numeric: false },
        { name: 'population', numeric: true },
      ],
    };
    expect(generateCypherPlan('city facts', plain).query).toBe(
      'MATCH (n:`City`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`population` AS `population`',
    );
  });
});

describe('an unnamed measure is not guessed', () => {
  const MEASURED: GraphSchema = {
    ...GRAPH,
    properties: [...GRAPH.properties, { name: 'area', numeric: true }],
  };

  it('refuses a sum when the question names no numeric property', () => {
    // The first version fell back to the schema's first measure, which answers "total of what?"
    // with a number about a column the question never mentioned — a silent wrong answer of exactly
    // the kind a schema-driven generator exists to avoid.
    expect(() => generateCypherPlan('what is the total of cities?', MEASURED)).toThrow(/has no numeric property/);
  });

  it('refuses a series when the question names no numeric property', () => {
    expect(() => generateCypherPlan('show each city', MEASURED)).toThrow(/has no/);
  });

  it('refuses a multi-measure table when only one measure is named', () => {
    expect(() => generateCypherPlan('list city name and area', MEASURED)).toThrow(/has no/);
  });

  it('projects the measures the question names, and only those', () => {
    const plan = generateCypherPlan('list city name, area and population', MEASURED);
    expect(plan.intent).toBe('TABLE_MULTI_MEASURE');
    expect(plan.query).toContain('n.`area`');
    expect(plan.query).toContain('n.`population`');
  });
});

// A property belongs to a label. The schema said so from round 289 (`SchemaProperty.labels`), and
// the rules did not read it: they projected the store's first non-numeric column onto whichever
// label the question named. On the LDBC fixture that produced, for seven of twenty questions,
//
//     MATCH (n:`Post`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`pid` AS `pid`
//
// and Kuzu answered "Binder exception: Cannot find property name for n." — every time. A statement
// the store cannot bind is not a near miss; it is a query about a table that does not exist,
// presented as an answer, and it is worse than a refusal because it costs a round trip to discover.
describe('a property is read from the label that carries it', () => {
  const STORE: GraphSchema = {
    name: 'ldbc',
    labels: ['Person', 'Post', 'City'],
    relationshipTypes: ['knows'],
    properties: [
      { name: 'pid', numeric: true, labels: ['Person', 'Post', 'City'] },
      { name: 'firstName', numeric: false, labels: ['Person'] },
      { name: 'lastName', numeric: false, labels: ['Person'] },
      { name: 'content', numeric: false, labels: ['Post'] },
      { name: 'length', numeric: true, labels: ['Post'] },
      { name: 'name', numeric: false, labels: ['City'] },
    ],
  };

  it('refuses a question about a label with no single name, instead of a column it does not have', () => {
    // Three non-numeric columns and none of them called `name`: "which persons" has no
    // single-column answer, and `firstName` is a different question returned as rows.
    expect(refusalOf(() => generateCypherPlan('describe the persons', STORE))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('refuses when the label carries none of the columns the table needs', () => {
    const noNumeric: GraphSchema = {
      ...STORE,
      properties: [
        { name: 'name', numeric: false, labels: ['City'] },
        { name: 'firstName', numeric: false, labels: ['Person'] },
      ],
    };
    expect(refusalOf(() => generateCypherPlan('describe the city', noNumeric))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('names a label by its `name` column when it has one', () => {
    const plan = generateCypherPlan('describe the city', STORE);
    expect(plan.query).toBe('MATCH (n:`City`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`pid` AS `pid`');
  });

  it('names a label by its only non-numeric column', () => {
    const plan = generateCypherPlan('describe the post', STORE);
    expect(plan.slots).toEqual({ label: 'Post', name: 'content', measure: 'pid' });
  });

  it('refuses a total whose measure belongs to another label', () => {
    // `length` is Post's column. A sum of it over cities is a sum of a column City does not have.
    expect(refusalOf(() => generateCypherPlan('what is the total length of cities?', STORE))).toBe(
      'NL2C_E_NOT_SUPPORTED',
    );
  });

  it('sums the measure of the label the question names', () => {
    const plan = generateCypherPlan('what is the total length of posts?', STORE);
    expect(plan.query).toBe('MATCH (n:`Post`) RETURN sum(n.`length`) AS `total`');
  });

  it('reads a property that names no label as shared, because a hand-written schema states no dataset', () => {
    // `properties` without `labels` is a vocabulary, not a table: the absence of `labels` means "not
    // stated", and reading it as "no table has it" would refuse every question a user-written
    // schema can answer.
    const shared: GraphSchema = {
      name: 'geo',
      labels: ['City'],
      relationshipTypes: [],
      properties: [
        { name: 'name', numeric: false },
        { name: 'population', numeric: true },
      ],
    };
    expect(generateCypherPlan('describe the city', shared).query).toBe(
      'MATCH (n:`City`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`population` AS `population`',
    );
  });

  it('does not read one label’s measure into another label’s table', () => {
    // `length` is Post's. A City question that names it gets an answer about City's own measure, or
    // no answer — never a column City does not have.
    const plan = generateCypherPlan('list city name, length and pid', STORE);
    expect(plan.query).not.toContain('length');
    expect(plan.query).toContain('n.`pid`');
  });
});
