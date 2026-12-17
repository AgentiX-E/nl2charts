import { describe, expect, it } from 'vitest';
import {
  applyClauseRewrites,
  extractDateYear,
  flipSchemaArrows,
  graphSchemaOfVocabulary,
  guardOptionalMatch,
  liftDistinctGrain,
  rewriteListComparisons,
  rewriteTopKCompare,
  unwindListProjection,
} from '../eval/graph/clause-rewrite.js';
import type { SchemaVocabulary } from '../eval/graph/clause-ceiling.js';

const VOCAB: SchemaVocabulary = {
  listProps: new Set(['tags', 'official_language']),
  dateProps: new Set(['born']),
  relationEnds: new Map<string, { readonly from: string; readonly to: string }>([
    ['locatedIn', { from: 'City', to: 'Country' }],
    ['knows', { from: 'Person', to: 'Person' }],
  ]),
};

const EMPTY: SchemaVocabulary = {
  listProps: new Set(),
  dateProps: new Set(),
  relationEnds: new Map(),
};

describe('flipSchemaArrows — a contradicting arrow is reversed, a declared one is not', () => {
  it('reverses a relationship-variable pattern that runs against the schema', () => {
    const query = 'MATCH (n:`Country`)-[r0:`locatedIn`]->(c:`City`) RETURN c.name';
    expect(flipSchemaArrows(query, VOCAB)).toBe('MATCH (c:`City`)-[r0:`locatedIn`]->(n:`Country`) RETURN c.name');
  });

  it('leaves the declared direction and a symmetric type alone', () => {
    expect(flipSchemaArrows('MATCH (c:City)-[r0:locatedIn]->(n:Country) RETURN n.name', VOCAB)).toBeUndefined();
    expect(flipSchemaArrows('MATCH (a:Person)-[:knows]->(b:Person) RETURN b.name', VOCAB)).toBeUndefined();
  });

  it('does nothing without a schema vocabulary', () => {
    expect(flipSchemaArrows('MATCH (c:City)-[:locatedIn]->(n:Country) RETURN c.name', EMPTY)).toBeUndefined();
  });
});

describe('extractDateYear — a date column in the projection becomes its year', () => {
  it('appends .year inside an aggregate when the question asks for a year', () => {
    const query = 'MATCH (n:Person) RETURN max(n.`born`)';
    expect(extractDateYear(query, 'What is the latest birth year?', VOCAB))
      .toBe('MATCH (n:Person) RETURN max(n.`born`.year)');
  });

  it('leaves a column that already has .year untouched', () => {
    expect(extractDateYear('MATCH (n:Person) RETURN max(n.born.year)', 'latest year', VOCAB)).toBeUndefined();
  });

  it('never touches a date column in WHERE, and needs a year in the question', () => {
    expect(extractDateYear('MATCH (n:Person) WHERE n.born < 2000 RETURN n.name', 'born year', VOCAB))
      .toBeUndefined();
    expect(extractDateYear('MATCH (n:Person) RETURN max(n.born)', 'latest birth date', VOCAB)).toBeUndefined();
  });

  it('returns undefined without date columns or without a projection', () => {
    expect(extractDateYear('MATCH (n:Person) RETURN max(n.born)', 'year', EMPTY)).toBeUndefined();
    expect(extractDateYear('MATCH (n:Person) WHERE n.born = 1', 'year', VOCAB)).toBeUndefined();
  });
});

describe('rewriteListComparisons — a list column is compared with IN', () => {
  it('rewrites =, <> and CONTAINS on a schema list column', () => {
    expect(rewriteListComparisons("MATCH (n:Person) WHERE n.tags = 'x' RETURN n.name", VOCAB))
      .toBe("MATCH (n:Person) WHERE 'x' IN n.tags RETURN n.name");
    expect(rewriteListComparisons("MATCH (n:Person) WHERE n.tags <> 'x' RETURN n.name", VOCAB))
      .toBe("MATCH (n:Person) WHERE NOT 'x' IN n.tags RETURN n.name");
    expect(rewriteListComparisons("MATCH (n:Person) WHERE NOT n.tags CONTAINS 'x' RETURN n.name", VOCAB))
      .toBe("MATCH (n:Person) WHERE NOT 'x' IN n.tags RETURN n.name");
  });

  it('leaves scalar columns, unbound variables and non-literal operands alone', () => {
    expect(rewriteListComparisons("MATCH (n:Person) WHERE n.name = 'x' RETURN n.name", VOCAB)).toBeUndefined();
    expect(rewriteListComparisons("MATCH (n:Person) WHERE n.tags = 'x' RETURN n.name", EMPTY)).toBeUndefined();
    expect(rewriteListComparisons("MATCH (n:Person) WHERE m.tags = 'x' RETURN n.name", VOCAB)).toBeUndefined();
    expect(rewriteListComparisons('MATCH (n:Person) WHERE n.tags = m.other RETURN n.name', VOCAB)).toBeUndefined();
    expect(rewriteListComparisons('MATCH (n:Person) WHERE n.tags =', VOCAB)).toBeUndefined();
    expect(rewriteListComparisons("MATCH (n:Person) WHERE n.tags = 'unterminated", VOCAB)).toBeUndefined();
    expect(rewriteListComparisons("MATCH (n:Person) WHERE n.tags = 'a\\'b' RETURN n.name", VOCAB))
      .toBe("MATCH (n:Person) WHERE 'a\\'b' IN n.tags RETURN n.name");
    expect(rewriteListComparisons('MATCH (n:Person) WHERE n.tags = "x" RETURN n.name', VOCAB))
      .toBe('MATCH (n:Person) WHERE "x" IN n.tags RETURN n.name');
  });
});

describe('unwindListProjection — one row per element of a projected list', () => {
  it('flattens a single RETURN DISTINCT list column', () => {
    const rewritten = unwindListProjection('MATCH (n:Country) RETURN DISTINCT n.`official_language`', VOCAB);
    expect(rewritten).toContain('UNWIND n.`official_language` AS _u');
    expect(rewritten).toContain('RETURN DISTINCT _u');
  });

  it('does not touch a scalar projection or a schema without lists', () => {
    expect(unwindListProjection('MATCH (n:Country) RETURN DISTINCT n.name', VOCAB)).toBeUndefined();
    expect(unwindListProjection('MATCH (n:Country) RETURN DISTINCT n.official_language', EMPTY)).toBeUndefined();
  });
});

describe('liftDistinctGrain — RETURN DISTINCT x.p becomes WITH DISTINCT x RETURN x.p', () => {
  it('lifts a scalar distinct projection when the question does not ask for unique values', () => {
    expect(liftDistinctGrain('MATCH (c:Character) RETURN DISTINCT c.name', 'What are the names of characters?', VOCAB))
      .toBe('MATCH (c:Character) WITH DISTINCT c RETURN c.name');
  });

  it('keeps RETURN DISTINCT when the question asks for unique or distinct values', () => {
    expect(liftDistinctGrain('MATCH (c:Character) RETURN DISTINCT c.name', 'unique names', VOCAB)).toBeUndefined();
    expect(liftDistinctGrain('MATCH (c:Character) RETURN DISTINCT c.name', 'different names', VOCAB)).toBeUndefined();
  });

  it('refuses list columns, non-simple items, unions, missing RETURN and unbound aliases', () => {
    expect(liftDistinctGrain('MATCH (n:Country) RETURN DISTINCT n.tags', 'names', VOCAB)).toBeUndefined();
    expect(liftDistinctGrain('MATCH (n) RETURN DISTINCT count(n)', 'names', VOCAB)).toBeUndefined();
    expect(liftDistinctGrain('MATCH (n) RETURN n.name UNION MATCH (m) RETURN m.name', 'names', VOCAB)).toBeUndefined();
    expect(liftDistinctGrain('MATCH (n)', 'names', VOCAB)).toBeUndefined();
    expect(liftDistinctGrain('MATCH (n) RETURN n.name', 'names', VOCAB)).toBeUndefined();
    expect(liftDistinctGrain('MATCH (n) RETURN DISTINCT m.name', 'names', VOCAB)).toBeUndefined();
  });

  it('accepts an alias on the projected item', () => {
    expect(liftDistinctGrain('MATCH (c:Character) RETURN DISTINCT c.name AS label', 'names', VOCAB))
      .toBe('MATCH (c:Character) WITH DISTINCT c RETURN c.name AS label');
  });
});

describe('rewriteTopKCompare — a two-literal IN list ordered LIMIT 1 becomes CASE WHEN', () => {
  const base = "MATCH (o:`Ocean`) WHERE o.`name` IN ['Southern Ocean', 'Indian Ocean'] "
    + 'RETURN o.`name`, o.`area_km2` ORDER BY o.`area_km2` DESC LIMIT 1';

  it('rewrites the descending form to a > comparison with a single answer column', () => {
    expect(rewriteTopKCompare(base)).toBe(
      "MATCH (_k1:`Ocean` {`name`: 'Southern Ocean'}), (_k2:`Ocean` {`name`: 'Indian Ocean'}) "
      + 'RETURN CASE WHEN _k1.`area_km2` > _k2.`area_km2` THEN _k1.`name` ELSE _k2.`name` END AS answer',
    );
  });

  it('uses < for an ascending order and accepts aliases on both projected items', () => {
    const ascending = "MATCH (o:Ocean) WHERE o.name IN ['A', 'B'] "
      + 'RETURN o.name AS name, o.area AS area ORDER BY o.area ASC LIMIT 1';
    expect(rewriteTopKCompare(ascending)).toContain('_k1.area < _k2.area');
  });

  it('refuses shapes it cannot rewrite exactly', () => {
    expect(rewriteTopKCompare('MATCH (o:Ocean) RETURN o.name')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B','C'] "
      + 'RETURN o.name, o.area ORDER BY o.area DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name ORDER BY o.area DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name, o.area ORDER BY other.area DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name, o.other ORDER BY o.area DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN p.name, o.area ORDER BY o.area DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name, p.area ORDER BY o.area DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name, o.area ORDER BY o.name DESC LIMIT 1')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name, o.area ORDER BY o.area DESC LIMIT 2')).toBeUndefined();
    expect(rewriteTopKCompare("MATCH (o:Ocean) WHERE o.name IN ['A','B'] "
      + 'RETURN o.name, o.area ORDER BY area DESC LIMIT 1')).toBeUndefined();
  });
});

describe('guardOptionalMatch — a second MATCH that feeds a count keeps zero-match rows', () => {
  it('rewrites the second MATCH to OPTIONAL MATCH', () => {
    const query = 'MATCH (m:Movie)-[:directedBy]->(p:Person) WITH DISTINCT m '
      + 'MATCH (m)-[:writtenBy]->(w:Person) RETURN m.name, count(DISTINCT w)';
    expect(guardOptionalMatch(query, 'How many writers does each movie have?'))
      .toBe('MATCH (m:Movie)-[:directedBy]->(p:Person) WITH DISTINCT m '
        + 'OPTIONAL MATCH (m)-[:writtenBy]->(w:Person) RETURN m.name, count(DISTINCT w)');
  });

  it('accepts a plain WITH without DISTINCT', () => {
    const query = 'MATCH (m) WITH m MATCH (m)-[:r]->(w) RETURN m.name, count(w)';
    expect(guardOptionalMatch(query, 'how many')).toBe(
      'MATCH (m) WITH m OPTIONAL MATCH (m)-[:r]->(w) RETURN m.name, count(w)',
    );
  });

  it('needs a counting question, a count projection, a RETURN and a WITH-MATCH pair', () => {
    const query = 'MATCH (m) WITH DISTINCT m MATCH (m)-[:r]->(w) RETURN m.name, count(w)';
    expect(guardOptionalMatch(query, 'What are the writers?')).toBeUndefined();
    expect(guardOptionalMatch('MATCH (m) WITH m MATCH (m)-[:r]->(w) RETURN m.name', 'how many')).toBeUndefined();
    expect(guardOptionalMatch('MATCH (m) RETURN count(m)', 'how many')).toBeUndefined();
    expect(guardOptionalMatch('MATCH (m) MATCH (m)-[:r]->(w) RETURN count(w)', 'how many')).toBeUndefined();
    expect(guardOptionalMatch('MATCH (m) WITH m MATCH (m)-[:r]->(w)', 'how many')).toBeUndefined();
  });
});

describe('applyClauseRewrites — the registered pipeline', () => {
  it('names every rule that fires, in order, and leaves an untouched statement alone', () => {
    const query = "MATCH (o:`Ocean`) WHERE o.`name` IN ['Southern Ocean', 'Indian Ocean'] "
      + 'RETURN o.`name`, o.`area_km2` ORDER BY o.`area_km2` DESC LIMIT 1';
    const rewritten = applyClauseRewrites(query, 'Which ocean is larger?', VOCAB);
    expect(rewritten.rules).toEqual(['top-k-case-compare']);
    expect(rewritten.query).toContain('CASE WHEN');

    const untouched = applyClauseRewrites('MATCH (n:Person) RETURN n.name', 'names', VOCAB);
    expect(untouched.rules).toEqual([]);
    expect(untouched.query).toBe('MATCH (n:Person) RETURN n.name');
  });

  it('builds a graph schema with the declared ends and list columns', () => {
    const schema = graphSchemaOfVocabulary(VOCAB);
    expect(schema.relationshipEnds).toEqual([
      { type: 'locatedIn', from: 'City', to: 'Country' },
      { type: 'knows', from: 'Person', to: 'Person' },
    ]);
    expect(schema.properties?.map((property) => property.name)).toEqual(['tags', 'official_language']);
  });
});
