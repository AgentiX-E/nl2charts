import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  createCypherEngine,
  envelopeOf,
  createSparqlEngine,
  cypherSchemaOf,
  inspectGraphStatement,
  normalizeValue,
  ontologySchemaOf,
  valueOwnersOf,
} from '../src/graph-engines.js';

// Real engines, real data, no mocks: the point of this file is that the adapters
// talk to Oxigraph and Kuzu and return the same shaped rows a SQL engine returns.

/** `GRAPH_GOLDEN_FIXTURE` (devkit), restated: four cities, one measure each, as triples. */
const GOLDEN_NT = [
  '<http://ex/bj> <http://ex/population> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/sh> <http://ex/population> "2487"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/sz> <http://ex/population> "1756"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/cd> <http://ex/population> "2094"^^<http://www.w3.org/2001/XMLSchema#integer> .',
];

const NT = [
  '<http://ex/bj> <http://ex/pop> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/bj> <http://ex/label> "Beijing" .',
  '<http://ex/sh> <http://ex/pop> "2424"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/sh> <http://ex/label> "Shanghai" .',
].join('\n');

// A fixture is data a caller wrote: their column names, their labels. Round 289 began with a probe
// that gave a node a property called `order` and got
//
//   Parser exception: mismatched input 'order' expecting PRIMARY (line: 1, offset: 61)
//   "CREATE NODE TABLE City(id STRING, name STRING, label STRING, order INT64, population INT64, PRIMARY KEY(id))"
//
// — a parser error on a column name, from a library whose whole promise is that the caller's schema
// is the vocabulary. These tests are the four ways that promise was broken.
describe('identifier quoting — the fixture is data, the grammar is not', () => {
  it('loads a fixture whose property is a grammar keyword, and answers a query over it', async () => {
    const engine = await createCypherEngine({
      nodes: [{ id: 'so-1', labels: ['Order'], props: { name: 'first', order: 7 } }],
      edges: [],
    });
    try {
      const envelope = envelopeOf(await engine.run('MATCH (n:`Order`) RETURN n.`order` AS `order`'));
      expect(envelope.columns).toEqual(['order']);
      expect(envelope.rows).toEqual([[7]]);
    } finally {
      await engine.close();
    }
  });

  it('loads a fixture whose property is called id, because the key the adapter adds is its own', async () => {
    // `id` used to be the fixture's node key — `edges` addressed nodes by it and the table declared
    // it as the primary key — so a property of the same name was two sources of truth for one word
    // and the load refused it with "Duplicated column name: id". LDBC spells its identifier `ID`
    // and a Text2Cypher corpus is full of `RETURN p.id`, so the refusal rejected the spelling real
    // fixtures arrive with. The adapter's key is `__key`, a name no data declares; the fixture's
    // `id` is a property like any other and reads back as the fixture wrote it.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'bj', labels: ['Person'], props: { id: 'p-1', name: 'Beijing' } },
        { id: 'sh', labels: ['Person'], props: { id: 'p-2', name: 'Shanghai' } },
      ],
      edges: [{ from: 'bj', to: 'sh', type: 'KNOWS' }],
    });
    try {
      const envelope = envelopeOf(await engine.run('MATCH (p:`Person`) RETURN p.id AS id ORDER BY p.id'));
      expect(envelope.rows).toEqual([['p-1'], ['p-2']]);
      // The address is still what an edge is built from, so the traversal is unaffected by the
      // rename — a key that moved and stopped addressing would be a worse defect than the one fixed.
      const edge = envelopeOf(await engine.run('MATCH (a:`Person`)-[:`KNOWS`]->(b:`Person`) RETURN b.id AS id'));
      expect(edge.rows).toEqual([['p-2']]);
    } finally {
      await engine.close();
    }
  });

  it('refuses the one name its own key owns, and names the node that wrote it', async () => {
    // The refusal that remains is the mirror of the one removed: a fixture that declares `__key`
    // collides with the adapter's key, and the sentence has to name the node — Kuzu's own answer
    // is "Duplicated column name: __key", which names the column the caller did write once.
    await expect(
      createCypherEngine({ nodes: [{ id: 'x', labels: ['City'], props: { __key: 'k', name: 'A' } }], edges: [] }),
    ).rejects.toThrow(/node x declares a property named __key/);
  });

  it('refuses an identifier a backtick cannot name, rather than emitting a different one', async () => {
    await expect(
      createCypherEngine({ nodes: [{ id: 'x', labels: ['We`ird'], props: { name: 'A' } }], edges: [] }),
    ).rejects.toThrow(/backtick/);
  });

  it('materializes a node under every label it declares', async () => {
    // It used to be inserted under `labels[0]` only, so the second table was created and left
    // empty: the fixture said the node was a Capital and `MATCH (n:Capital)` answered 0. A silent
    // data loss is the worst shape a fixture bug can take, because every downstream number is a
    // confident answer about a graph that does not exist.
    const engine = await createCypherEngine({
      nodes: [{ id: 'bj', labels: ['City', 'Capital'], props: { name: 'Beijing', population: 2154 } }],
      edges: [],
    });
    try {
      expect((await engine.run('MATCH (n:`City`) RETURN count(n) AS count')).rows).toEqual([{ count: 1 }]);
      expect((await engine.run('MATCH (n:`Capital`) RETURN count(n) AS count')).rows).toEqual([{ count: 1 }]);
    } finally {
      await engine.close();
    }
  });

  it('materializes a fixture whose nodes and edges cross the statement batch boundary', async () => {
    // The loader sends patterns in batches (200 nodes, 100 edges). A fixture larger than one batch
    // proves the comma-separated CREATE and MATCH/CREATE statements parse and that every pattern
    // after the first flush still lands in the store.
    const nodes = Array.from({ length: 250 }, (_, index) => ({
      id: `n${String(index)}`,
      labels: ['Item'],
      props: { name: `item-${String(index)}`, rank: index },
    }));
    const edges = Array.from({ length: 120 }, (_, index) => ({
      from: `n${String(index)}`,
      to: `n${String(index + 1 > 249 ? 0 : index + 1)}`,
      type: 'NEXT',
      props: { step: index },
    }));
    const engine = await createCypherEngine({ nodes, edges });
    try {
      expect((await engine.run('MATCH (n:`Item`) RETURN count(n) AS count')).rows).toEqual([{ count: 250 }]);
      expect(
        (await engine.run('MATCH (a:`Item`)-[r:`NEXT`]->(b:`Item`) RETURN count(r) AS count')).rows,
      ).toEqual([{ count: 120 }]);
      const last = (await engine.run("MATCH (n:`Item`) WHERE n.`name` = 'item-249' RETURN n.`rank` AS `rank`")).rows;
      expect(last).toEqual([{ rank: 249 }]);
    } finally {
      await engine.close();
    }
  });

  it('loads a column whose first row is null, and keeps the nulls that follow', async () => {
    // The embedded binding infers each parameter field's type from the first row of the list; a
    // null there became a vector of ANY and the load failed. The loader now leads every batch with
    // a typed placeholder row that the statement filters out, and the real rows keep their nulls
    // and values. The count check proves the placeholder was filtered, not stored.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['Thing'], props: { name: null, aliases: null, score: null } },
        { id: 'b', labels: ['Thing'], props: { name: 'B', aliases: ['x', 'y'], score: 1.5 } },
        { id: 'c', labels: ['Thing'], props: { name: null, aliases: [], score: null } },
      ],
      edges: [],
    });
    try {
      expect((await engine.run('MATCH (n:`Thing`) RETURN count(n) AS count')).rows).toEqual([{ count: 3 }]);
      const rows = (
        await engine.run('MATCH (n:`Thing`) RETURN n.`__key` AS k, n.`name` AS name, n.`aliases` AS aliases, n.`score` AS score ORDER BY k')
      ).rows;
      expect(rows).toEqual([
        { k: 'a', name: null, aliases: null, score: null },
        { k: 'b', name: 'B', aliases: ['x', 'y'], score: 1.5 },
        { k: 'c', name: null, aliases: null, score: null },
      ]);
    } finally {
      await engine.close();
    }
  });

  it('falls back to the pattern loader when an edge property is a list', async () => {
    // The relationship CSV loader encodes scalar columns only; a list property sends the fixture
    // through the batched pattern path instead, and the list survives that path.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['City'], props: { name: 'A' } },
        { id: 'b', labels: ['City'], props: { name: 'B' } },
      ],
      edges: [{ from: 'a', to: 'b', type: 'LINK', props: { tags: ['north', 'east'] } }],
    });
    try {
      const rows = (await engine.run('MATCH (:City)-[r:`LINK`]->(:City) RETURN r.`tags` AS tags')).rows;
      expect(rows).toEqual([{ tags: ['north', 'east'] }]);
    } finally {
      await engine.close();
    }
  });

  it('copies relationships for each endpoint pair of one type, preserving quotes and newlines', async () => {
    // One relationship type joining two label pairs needs a FROM/TO option per COPY pass; an edge
    // string carrying a comma, a quote and a newline exercises CSV quoting with PARALLEL=FALSE.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['Person'], props: { name: 'A' } },
        { id: 'b', labels: ['Person'], props: { name: 'B' } },
        { id: 'c', labels: ['Place'], props: { name: 'C' } },
      ],
      edges: [
        { from: 'a', to: 'b', type: 'KNOWS', props: { note: 'one, "two"\nthree' } },
        { from: 'a', to: 'c', type: 'KNOWS', props: { note: 'place' } },
      ],
    });
    try {
      const rows = (
        await engine.run('MATCH (a)-[r:`KNOWS`]->(b) RETURN a.`name` AS from, b.`name` AS to, r.`note` AS note ORDER BY to')
      ).rows;
      expect(rows).toEqual([
        { from: 'A', to: 'B', note: 'one, "two"\nthree' },
        { from: 'A', to: 'C', note: 'place' },
      ]);
    } finally {
      await engine.close();
    }
  });

  it('runs the batched fallback path across its batch boundaries and value forms', async () => {
    // An edge list property sends the fixture through the batched pattern fallback. More nodes and
    // edges than one batch exercise both flushes; a null, boolean and list property exercise the
    // literal encoder; an edge without properties and a ghost endpoint exercise both edge branches.
    const nodes = Array.from({ length: 210 }, (_, index) => ({
      id: `n${String(index)}`,
      labels: ['Row'],
      props: {
        name: index === 0 ? null : `row-${String(index)}`,
        flag: index % 2 === 0,
        rank: index,
        tags: index === 0 ? ['a', 'b'] : [],
      },
    }));
    const edges = Array.from({ length: 110 }, (_, index) => ({
      from: `n${String(index)}`,
      to: `n${String(index + 1 > 209 ? 0 : index + 1)}`,
      type: 'NEXT',
      ...(index === 0 ? {} : { props: { list: ['x'] } }),
    }));
    edges.push({ from: 'n0', to: 'ghost', type: 'NEXT', props: { list: ['y'] } });
    const engine = await createCypherEngine({ nodes, edges, driver: undefined });
    try {
      expect((await engine.run('MATCH (n:`Row`) RETURN count(n) AS count')).rows).toEqual([{ count: 210 }]);
      expect(
        (await engine.run('MATCH (a:`Row`)-[r:`NEXT`]->(b:`Row`) RETURN count(r) AS count')).rows,
      ).toEqual([{ count: 110 }]);
      const first = (await engine.run('MATCH (n:`Row`) WHERE n.`rank` = 0 RETURN n.`flag` AS flag, n.`tags` AS tags')).rows;
      expect(first).toEqual([{ flag: true, tags: ['a', 'b'] }]);
    } finally {
      await engine.close();
    }
  });

  it('drops a schema endpoint that is not a node', () => {
    const schema = cypherSchemaOf({
      nodes: [{ id: 'a', labels: ['City'], props: { name: 'A' } }],
      edges: [
        { from: 'a', to: 'ghost', type: 'NEAR' },
        { from: 'a', to: 'a', type: 'NEAR' },
      ],
    });
    expect(schema.relationshipEnds).toEqual([{ type: 'NEAR', from: 'City', to: 'City' }]);
  });

  it('quotes a relationship type and the properties an edge carries', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['Order'], props: { name: 'first', order: 1 } },
        { id: 'b', labels: ['Order'], props: { name: 'second', order: 2 } },
      ],
      edges: [{ from: 'a', to: 'b', type: 'FOLLOWS', props: { order: 1, weight: 0.5 } }],
    });
    try {
      const envelope = envelopeOf(await engine.run('MATCH (a:`Order`)-[r:`FOLLOWS`]->(b:`Order`) RETURN r.`order` AS `order`, r.`weight` AS `weight`'));
      expect(envelope.rows).toEqual([[1, 0.5]]);
    } finally {
      await engine.close();
    }
  });

  it('loads a value containing a quote and a backslash without changing either', async () => {
    // Values are data for the same reason names are, and the fixture escaped them as `''`, which is
    // the SQL convention. Kuzu's Cypher does not read it: `'a''b'` is "Parser exception: Invalid
    // input …", and a single backslash is a *character* escape, so `C:\temp` was stored as
    // `C:temp` — silently, with no error anywhere. The quote failed loudly; the backslash did not.
    const engine = await createCypherEngine({
      nodes: [{ id: 'p', labels: ['Place'], props: { name: "O'Brien", path: 'C:\\temp' } }],
      edges: [],
    });
    try {
      const envelope = envelopeOf(await engine.run('MATCH (n:`Place`) RETURN n.`name` AS `name`, n.`path` AS `path`'));
      expect(envelope.rows).toEqual([["O'Brien", 'C:\\temp']]);
    } finally {
      await engine.close();
    }
  });

  it('reports which labels each property appears on', () => {
    const schema = cypherSchemaOf({
      nodes: [
        { id: 'a', labels: ['Person'], props: { name: 'A', age: 3 } },
        { id: 'b', labels: ['Post'], props: { name: 'B' } },
      ],
      edges: [],
    });
    expect(schema.properties).toEqual([
      { name: 'name', numeric: false, labels: ['Person', 'Post'] },
      { name: 'age', numeric: true, labels: ['Person'] },
    ]);
  });

  it('keeps an edge endpoint readable, and it is the fixture s id rather than the address', async () => {
    // The address the fixture hands the adapter (`bj`, `sh`) is not data and is no longer spelled
    // `id`; the `id` a query reads is the column the caller wrote. Both facts in one traversal: the
    // edge joins the two nodes the fixture named, and the value it projects is the fixture's.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'bj', labels: ['City'], props: { id: 'c-1', name: 'Beijing' } },
        { id: 'sh', labels: ['City'], props: { id: 'c-2', name: 'Shanghai' } },
      ],
      edges: [{ from: 'bj', to: 'sh', type: 'NEAR' }],
    });
    try {
      expect((await engine.run('MATCH (a:`City`)-[r:`NEAR`]->(b:`City`) RETURN a.id AS from, b.id AS to')).rows).toEqual([
        { from: 'c-1', to: 'c-2' },
      ]);
    } finally {
      await engine.close();
    }
  });
});

describe('inspectGraphStatement — the read-only lexical guard', () => {
  it('accepts each read-only SPARQL head', () => {
    for (const head of ['SELECT ?s WHERE { ?s ?p ?o }', 'ASK { ?s ?p ?o }', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'DESCRIBE <http://ex/bj>']) {
      expect(inspectGraphStatement(head, 'sparql')).toEqual({ ok: true });
    }
  });

  it('accepts each read-only Cypher head', () => {
    for (const head of ['MATCH (n) RETURN n', 'OPTIONAL MATCH (n) RETURN n', 'UNWIND [1,2] AS x RETURN x', 'WITH 1 AS x RETURN x', 'RETURN 1']) {
      expect(inspectGraphStatement(head, 'cypher')).toEqual({ ok: true });
    }
  });

  it('refuses each SPARQL write word with a named reason', () => {
    const writes: [string, string][] = [
      ['INSERT DATA { <a> <b> <c> }', 'insert'],
      ['DELETE WHERE { ?s ?p ?o }', 'delete'],
      ['CLEAR ALL', 'clear'],
      ['DROP GRAPH <g>', 'drop'],
      ['CREATE GRAPH <g>', 'create'],
      ['LOAD <f>', 'load'],
    ];
    for (const [query, word] of writes) {
      expect(inspectGraphStatement(query, 'sparql')).toEqual({
        ok: false,
        reason: 'banned-keyword',
        detail: `banned word: ${word}`,
      });
    }
  });

  it('refuses each Cypher write word with a named reason', () => {
    const writes: [string, string][] = [
      ['CREATE (n:City) RETURN n', 'create'],
      ['MERGE (n:City) RETURN n', 'merge'],
      ['MATCH (n) DELETE n', 'delete'],
      ['MATCH (n) SET n.x = 1', 'set'],
      ['MATCH (n) REMOVE n.x', 'remove'],
      ['CALL db.labels()', 'call'],
    ];
    for (const [query, word] of writes) {
      expect(inspectGraphStatement(query, 'cypher')).toEqual({
        ok: false,
        reason: 'banned-keyword',
        detail: `banned word: ${word}`,
      });
    }
  });

  it('does not fire on a write word inside a string literal', () => {
    expect(inspectGraphStatement("MATCH (n) WHERE n.note = 'DELETE EVERYTHING' RETURN n", 'cypher')).toEqual({ ok: true });
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p "DROP TABLE" }', 'sparql')).toEqual({ ok: true });
  });

  it('does not fire on a write word inside an IRI', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s <http://ex/DELETE> ?o }', 'sparql')).toEqual({ ok: true });
  });

  it('refuses an empty statement', () => {
    expect(inspectGraphStatement('   ', 'sparql')).toEqual({ ok: false, reason: 'empty-statement' });
    // Cypher comments are `//`, not SQL's `--`: a line comment leaves no statement.
    expect(inspectGraphStatement('// just a comment', 'cypher')).toEqual({ ok: false, reason: 'empty-statement' });
  });

  it('refuses a write hidden behind a read in the same call', () => {
    // The invariant is per statement, not per call: a second statement is checked as strictly as
    // the first, so a read cannot smuggle an update past the guard.
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o }; DELETE WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: delete',
    });
    expect(inspectGraphStatement('MATCH (n) RETURN n; CREATE (m) RETURN m', 'cypher')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: create',
    });
  });

  it('accepts two reads in one call and classifies each head', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o }; SELECT ?s WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: true,
    });
    expect(inspectGraphStatement('MATCH (n) RETURN n; MATCH (m) RETURN m', 'cypher')).toEqual({ ok: true });
    expect(inspectGraphStatement('MATCH (n) RETURN n; EXPLAIN MATCH (m) RETURN m', 'cypher')).toEqual({
      ok: false,
      reason: 'unclassified-statement',
    });
  });

  it('refuses a statement whose head is not a read head', () => {
    expect(inspectGraphStatement('EXPLAIN SELECT ?s WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: false,
      reason: 'unclassified-statement',
    });
  });

  it('tolerates a trailing semicolon and a trailing comment', () => {
    expect(inspectGraphStatement('SELECT ?s WHERE { ?s ?p ?o };', 'sparql')).toEqual({ ok: true });
    expect(inspectGraphStatement('MATCH (n) RETURN n; // done', 'cypher')).toEqual({ ok: true });
  });

  it('blanks a block comment in the dialect that has one', () => {
    expect(inspectGraphStatement('MATCH (n) /* DROP it */ RETURN n', 'cypher')).toEqual({ ok: true });
  });

  it('does not read /* as a comment in SPARQL, which has none', () => {
    // SPARQL 1.1 comments are `#` only. In `?s /* … */` the `/` is a path operator followed by
    // the `*` quantifier, so `DROP` here is a real word and refusing it is correct.
    expect(inspectGraphStatement('SELECT ?s /* DROP it */ WHERE { ?s ?p ?o }', 'sparql')).toEqual({
      ok: false,
      reason: 'banned-keyword',
      detail: 'banned word: drop',
    });
  });

  it('blanks an escaped quote so the literal does not end early', () => {
    expect(inspectGraphStatement("MATCH (n) WHERE n.x = 'a\\'DELETE' RETURN n", 'cypher')).toEqual({ ok: true });
  });
});

describe('normalizeValue — BigInt and nested containers', () => {
  it('keeps a safe integer as a number', () => {
    expect(normalizeValue(42n)).toBe(42);
    expect(normalizeValue(0n)).toBe(0);
  });

  it('turns an unsafe integer into a decimal string', () => {
    expect(normalizeValue(9007199254740993n)).toBe('9007199254740993');
  });

  it('recurses through arrays and objects', () => {
    expect(normalizeValue([1n, [2n, 3n]])).toEqual([1, [2, 3]]);
    expect(normalizeValue({ a: 1n, b: { c: 2n } })).toEqual({ a: 1, b: { c: 2 } });
  });

  it('passes primitives through unchanged', () => {
    expect(normalizeValue('x')).toBe('x');
    expect(normalizeValue(null)).toBe(null);
    expect(normalizeValue(undefined)).toBe(undefined);
    expect(normalizeValue(true)).toBe(true);
  });
});

describe('createSparqlEngine — real Oxigraph execution', () => {
  it('runs a SELECT and returns projectable rows', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      const result = await engine.run('SELECT ?s ?o WHERE { ?s <http://ex/pop> ?o } ORDER BY DESC(?o)');
      expect(result.columns).toEqual(['s', 'o']);
      expect(result.rows.length).toBe(2);
      expect(result.rows[0]?.['o']).toBe('2424');
      expect(result.rows[1]?.['o']).toBe('2154');
    } finally {
      await engine.close();
    }
  });

  it('answers ASK with a boolean row', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      const result = await engine.run('ASK { <http://ex/bj> <http://ex/pop> ?o }');
      expect(result.rows.length).toBe(1);
      expect(result.rows[0]?.['ask']).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it('reports a parse error as a typed refusal, not a crash', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      expect.assertions(2);
      try {
        await engine.run('SELECT ?s WHERE { ?s ?p');
      } catch (error) {
        expect(isNl2ChartsError(error)).toBe(true);
        expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
      }
    } finally {
      await engine.close();
    }
  });

  it('is idempotent on close and refuses after it', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    await engine.close();
    await engine.close();
    expect.assertions(1);
    try {
      await engine.run('SELECT ?s WHERE { ?s ?p ?o }');
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_UNAVAILABLE');
    }
  });
});

describe('envelopeOf — records to tuples, once', () => {
  it('projects a real Cypher result onto the port envelope', async () => {
    const engine = await createCypherEngine({
      nodes: [{ id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154 } }],
      edges: [],
    });
    try {
      const envelope = envelopeOf(await engine.run('MATCH (c:City) RETURN c.name AS name, c.population AS population'));
      expect(envelope.form).toBe('rows');
      expect(envelope.columns).toEqual(['name', 'population']);
      expect(envelope.rows).toEqual([['Beijing', 2154]]);
    } finally {
      await engine.close();
    }
  });

  // The readings the golden set pins, taken from a real store rather than copied from a comment.
  // `devkit` cannot import an engine (PLT4) and this package cannot import the pipeline, so the
  // proof is two steps by construction: this test pins what Oxigraph returns for the statements
  // the generator emits over `GRAPH_GOLDEN_FIXTURE`, and the golden replay pins what the pipeline
  // makes of that envelope. Neither half can drift without a red test.
  it('reads the golden ASK case as one boolean cell', async () => {
    const engine = await createSparqlEngine({ data: GOLDEN_NT, format: 'nt' });
    try {
      const envelope = envelopeOf(await engine.run('ASK { ?s <http://ex/population> ?o }'));
      expect(envelope.columns).toEqual(['ask']);
      expect(envelope.rows).toEqual([[true]]);
    } finally {
      await engine.close();
    }
  });

  it('reads the golden property case as two columns over four rows', async () => {
    const engine = await createSparqlEngine({ data: GOLDEN_NT, format: 'nt' });
    try {
      const envelope = envelopeOf(await engine.run('SELECT ?s ?o WHERE { ?s <http://ex/population> ?o }'));
      expect(envelope.columns).toEqual(['s', 'o']);
      expect(envelope.rows.length).toBe(4);
    } finally {
      await engine.close();
    }
  });

  it('honours the declared format, so an N-Triples fixture cannot smuggle a named graph', async () => {
    // The option was declared and never read: every store loaded as N-Quads, which parses
    // N-Triples and quads alike. A caller asking for N-Triples was therefore given a parser that
    // accepts a fourth term, and a fixture that names a graph silently became a named graph.
    const quad = '<http://ex/bj> <http://ex/pop> "1"^^<http://www.w3.org/2001/XMLSchema#integer> <http://ex/g1> .';
    expect.assertions(3);
    try {
      await createSparqlEngine({ data: [quad], format: 'nt' });
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
    }
    const engine = await createSparqlEngine({ data: [quad], format: 'nq' });
    try {
      expect((await engine.run('SELECT ?s WHERE { GRAPH <http://ex/g1> { ?s ?p ?o } }')).rows.length).toBe(1);
    } finally {
      await engine.close();
    }
  });

  it('projects an ASK boolean to a single boolean cell', async () => {
    const engine = await createSparqlEngine({ data: ['<http://ex/bj> <http://ex/pop> "1"^^<http://www.w3.org/2001/XMLSchema#integer> .'] });
    try {
      const envelope = envelopeOf(await engine.run('ASK { ?s <http://ex/pop> ?o }'));
      expect(envelope.columns).toEqual(['ask']);
      expect(envelope.rows).toEqual([[true]]);
    } finally {
      await engine.close();
    }
  });

  it('keeps the engine column order and leaves an absent value undefined', () => {
    const envelope = envelopeOf({ columns: ['b', 'a'], rows: [{ a: 1 }] });
    expect(envelope.columns).toEqual(['b', 'a']);
    expect(envelope.rows).toEqual([[undefined, 1]]);
  });
});

describe('createCypherEngine — real Kuzu execution', () => {
  const fixture = {
    nodes: [
      { id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154 } },
      { id: 'sh', labels: ['City'], props: { name: 'Shanghai', population: 2424 } },
    ],
    edges: [{ from: 'bj', to: 'sh', type: 'NEAR', props: {} }],
  };

  it('runs a MATCH with an aggregate', async () => {
    const engine = await createCypherEngine(fixture);
    try {
      const result = await engine.run('MATCH (c:City) RETURN count(c) AS n, sum(c.population) AS total');
      expect(result.rows.length).toBe(1);
      expect(result.rows[0]?.['n']).toBe(2);
      expect(result.rows[0]?.['total']).toBe(4578);
    } finally {
      await engine.close();
    }
  });

  it('loads integral values into a DOUBLE column without bit-pattern corruption', async () => {
    // lbug 0.14.3 encodes an integral JS number as INT64 inside a DOUBLE parameter slot, so the
    // bulk UNWIND path stored 20 as 1e-322. The loader declines the bulk path for such a fixture
    // and the literal path stores the values intact.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['Reading'], props: { amount: 10.5 } },
        { id: 'b', labels: ['Reading'], props: { amount: 20 } },
        { id: 'c', labels: ['Reading'], props: { amount: 5 } },
      ],
      edges: [],
    });
    try {
      const result = await engine.run('MATCH (r:Reading) RETURN r.amount AS amount ORDER BY amount DESC');
      expect(result.rows.map((row) => row['amount'])).toEqual([20, 10.5, 5]);
    } finally {
      await engine.close();
    }
  });

  it('runs a relationship traversal', async () => {
    const engine = await createCypherEngine(fixture);
    try {
      const result = await engine.run('MATCH (a:City)-[:NEAR]->(b:City) RETURN a.name AS from, b.name AS to');
      expect(result.rows.length).toBe(1);
      expect(result.rows[0]).toMatchObject({ from: 'Beijing', to: 'Shanghai' });
    } finally {
      await engine.close();
    }
  });

  it('is idempotent on close and refuses after it', async () => {
    const engine = await createCypherEngine(fixture);
    await engine.close();
    await engine.close();
    expect.assertions(1);
    try {
      await engine.run('MATCH (c:City) RETURN c');
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_UNAVAILABLE');
    }
  });

  it('returns an empty result for a query that matches no row', async () => {
    const engine = await createCypherEngine(fixture);
    try {
      const result = await engine.run('MATCH (c:City) WHERE c.population > 999999 RETURN c.name AS n');
      expect(result.rows).toEqual([]);
      expect(result.columns).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it('reports a malformed statement as a typed failure, not a crash', async () => {
    const engine = await createCypherEngine(fixture);
    try {
      expect.assertions(2);
      try {
        await engine.run('MATCH (c:City RETURN');
      } catch (error) {
        expect(isNl2ChartsError(error)).toBe(true);
        expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
      }
    } finally {
      await engine.close();
    }
  });

  it('carries edge properties and multi-label nodes into the schema', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['City', 'Capital'], props: { name: 'A', population: 1, coastal: true } },
        { id: 'b', labels: ['City'], props: { name: 'B', population: 2.5 } },
      ],
      edges: [{ from: 'a', to: 'b', type: 'NEAR', props: { weight: 7 } }],
    });
    try {
      const result = await engine.run('MATCH (x:City)-[r:NEAR]->(y:City) RETURN r.weight AS w');
      expect(result.rows.length).toBe(1);
      expect(result.rows[0]?.['w']).toBe(7);
    } finally {
      await engine.close();
    }
  });

  it('skips a node with no label', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: [], props: { name: 'A' } },
        { id: 'b', labels: ['City'], props: { name: 'B' } },
      ],
      edges: [],
    });
    try {
      const result = await engine.run('MATCH (c:City) RETURN c.name AS n');
      expect(result.rows).toEqual([{ n: 'B' }]);
    } finally {
      await engine.close();
    }
  });

  it('carries null, boolean and non-integer properties without a type error', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['City'], props: { name: 'A', coastal: true, score: 1.5, note: null } },
        { id: 'b', labels: ['City'], props: { name: 'B', coastal: false, score: 2.25, note: 'keep' } },
      ],
      edges: [],
    });
    try {
      const result = await engine.run('MATCH (c:City) RETURN c.name AS n, c.coastal AS c ORDER BY c.name');
      expect(result.rows).toEqual([
        { n: 'A', c: true },
        { n: 'B', c: false },
      ]);
    } finally {
      await engine.close();
    }
  });

  it('declares a property whose every value is null as a string column', async () => {
    // A column with no defined value has no type to infer. `STRING` accepts null in every row,
    // which is what the fixture means; guessing `INT64` would make the load fail instead.
    const engine = await createCypherEngine({
      nodes: [
        { id: 'a', labels: ['City'], props: { name: 'A', motto: null } },
        { id: 'b', labels: ['City'], props: { name: 'B', motto: null } },
      ],
      edges: [],
    });
    try {
      const result = await engine.run('MATCH (c:City) RETURN c.name AS n, c.motto AS motto ORDER BY c.name');
      expect(result.rows).toEqual([
        { n: 'A', motto: null },
        { n: 'B', motto: null },
      ]);
    } finally {
      await engine.close();
    }
  });

  it('reads the last statement of a multi-statement query and releases the others', async () => {
    // Kuzu returns one result set per statement, as an array. Only the last one describes the
    // rows the caller asked for, and the rest are native handles that must still be closed.
    const engine = await createCypherEngine(fixture);
    try {
      const result = await engine.run('MATCH (c:City) RETURN count(c) AS n; MATCH (c:City) WHERE c.name = \'Beijing\' RETURN c.population AS p');
      expect(result.columns).toEqual(['p']);
      expect(result.rows).toEqual([{ p: 2154 }]);
    } finally {
      await engine.close();
    }
  });

  it('refuses a fixture whose identifiers collide, naming the load rather than the query', async () => {
    // Two nodes with one primary key is a fixture the database cannot hold. The refusal has to
    // point at the fixture: the question that is about to be asked against it is not at fault.
    expect.assertions(2);
    try {
      await createCypherEngine({
        nodes: [
          { id: 'a', labels: ['City'], props: { name: 'A' } },
          { id: 'a', labels: ['City'], props: { name: 'B' } },
        ],
        edges: [],
      });
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
    }
  });

  it('skips an edge whose endpoint is not in the fixture', async () => {
    const engine = await createCypherEngine({
      nodes: [{ id: 'a', labels: ['City'], props: { name: 'A' } }],
      edges: [
        { from: 'a', to: 'ghost', type: 'NEAR', props: {} },
        { from: 'a', to: 'a', type: 'NEAR', props: {} },
        { from: 'a', to: 'a', type: 'NEAR', props: {} },
      ],
    });
    try {
      const result = await engine.run('MATCH (x:City) RETURN x.name AS n');
      expect(result.rows).toEqual([{ n: 'A' }]);
    } finally {
      await engine.close();
    }
  });
});

describe('schema helpers', () => {
  const fixture = {
    nodes: [
      { id: 'a', labels: ['City'], props: { name: 'A', population: 10, coastal: true } },
      { id: 'b', labels: ['City'], props: { name: 'B', population: 20 } },
    ],
    edges: [{ from: 'a', to: 'b', type: 'NEAR', props: {} }],
  };

  it('derives a Cypher schema from a fixture', () => {
    const schema = cypherSchemaOf(fixture);
    expect(schema.labels).toEqual(['City']);
    expect(schema.relationshipTypes).toEqual(['NEAR']);
    const population = schema.properties.find((property) => property.name === 'population');
    expect(population?.numeric).toBe(true);
    const name = schema.properties.find((property) => property.name === 'name');
    expect(name?.numeric).toBe(false);
  });

  it('derives the ends of each relationship type from the nodes it joins', () => {
    // The DDL a prompt carries is a statement about the store, and the store knows this: the
    // adapter already builds one table per (type, from-label, to-label). Until round 292 the schema
    // dropped that and the prompt said every type ran between the first two labels of the schema.
    const mixed = {
      nodes: [
        { id: 'p1', labels: ['Person'], props: { name: 'A' } },
        { id: 'p2', labels: ['Person'], props: { name: 'B' } },
        { id: 'post', labels: ['Post'], props: { content: 'x' } },
      ],
      edges: [
        { from: 'p1', to: 'p2', type: 'KNOWS', props: {} },
        { from: 'post', to: 'p1', type: 'hasCreator', props: {} },
      ],
    };
    expect(cypherSchemaOf(mixed).relationshipEnds).toEqual([
      { type: 'KNOWS', from: 'Person', to: 'Person' },
      { type: 'hasCreator', from: 'Post', to: 'Person' },
    ]);
  });

  it('omits the ends when the fixture has no edges, rather than claiming there are none', () => {
    const none = { nodes: [{ id: 'a', labels: ['City'], props: { name: 'A' } }], edges: [] };
    expect(cypherSchemaOf(none)).not.toHaveProperty('relationshipEnds');
  });

  it('derives an ontology schema from predicates', () => {
    const schema = ontologySchemaOf(['http://ex/pop', 'http://ex/label']);
    expect(schema.predicates.map((predicate) => predicate.name)).toEqual(['http://ex/pop', 'http://ex/label']);
    expect(schema.predicates.every((predicate) => predicate.numeric === false)).toBe(true);
    // No classes unless the caller declares them: an empty list is a claim about the store.
    expect(schema.classes).toEqual([]);
  });

  it('takes a predicate with the classes it runs between, unchanged', () => {
    // The range is the store's knowledge, not the constructor's: a schema helper that dropped it
    // would make the prompt unable to say that a birth place is a city.
    const schema = ontologySchemaOf(['http://ex/name', { name: 'http://ex/birthPlace', numeric: false, from: ['Person'], to: ['City'] }]);
    expect(schema.predicates).toEqual([
      { name: 'http://ex/name', numeric: false },
      { name: 'http://ex/birthPlace', numeric: false, from: ['Person'], to: ['City'] },
    ]);
  });

  it('takes the classes an ontology declares', () => {
    const schema = ontologySchemaOf(['http://ex/pop'], 'geo', [], ['http://ex/City']);
    expect(schema.classes).toEqual(['http://ex/City']);
  });
});

describe('createSparqlEngine — failure and shape edges', () => {
  it('refuses an invalid fixture with a typed error', async () => {
    expect.assertions(2);
    try {
      await createSparqlEngine({ data: ['this is not a triple'], format: 'nt' });
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_INPUT');
    }
  });

  it('returns an empty table for a SELECT that matches nothing, with the column it projected', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      const result = await engine.run('SELECT ?s WHERE { ?s <http://ex/missing> ?o }');
      expect(result.rows).toEqual([]);
      // The projection names the column whether or not a row arrives. An empty result with no
      // columns cannot say what was asked for, and `classifyEnvelope` decides EMPTY from the row
      // count before it looks at the width, so this changes no kind.
      expect(result.columns).toEqual(['s']);
    } finally {
      await engine.close();
    }
  });
});

// The guard has to live inside `run`, not in a caller. The first version left it to "the caller
// has already gated" and no caller ever did: `CREATE` and `DETACH DELETE` ran against a real Kuzu
// database, which the probe in this round measured as a count going 1 -> 2 -> 0. These tests fail
// if the wiring is removed, and they assert the store is unchanged, not merely that a throw happened.
describe('the engines refuse a write at the door', () => {
  it('refuses a Cypher CREATE and leaves the graph unchanged', async () => {
    const engine = await createCypherEngine({
      nodes: [{ id: 'bj', labels: ['City'], props: { name: 'Beijing' } }],
      edges: [],
    });
    try {
      const before = await engine.run('MATCH (c:City) RETURN count(c) AS n');
      await expect(engine.run("CREATE (:City {id: 'sh'})")).rejects.toMatchObject({
        code: 'NL2C_E_GUARD_REJECTED',
      });
      const after = await engine.run('MATCH (c:City) RETURN count(c) AS n');
      expect(after.rows).toEqual(before.rows);
      expect(after.rows[0]?.['n']).toBe(before.rows[0]?.['n']);
    } finally {
      await engine.close();
    }
  });

  it('refuses a Cypher DETACH DELETE and keeps every node', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'bj', labels: ['City'], props: { name: 'Beijing' } },
        { id: 'sh', labels: ['City'], props: { name: 'Shanghai' } },
      ],
      edges: [],
    });
    try {
      await expect(engine.run('MATCH (c:City) DETACH DELETE c')).rejects.toMatchObject({
        code: 'NL2C_E_GUARD_REJECTED',
      });
      const after = await engine.run('MATCH (c:City) RETURN count(c) AS n');
      expect(after.rows[0]?.['n']).toBe(2);
    } finally {
      await engine.close();
    }
  });

  it('refuses a SPARQL INSERT with the guard code rather than an engine failure', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      await expect(engine.run('INSERT DATA { <http://ex/x> <http://ex/p> "v" }')).rejects.toMatchObject({
        code: 'NL2C_E_GUARD_REJECTED',
      });
      const after = await engine.run('SELECT ?s WHERE { ?s ?p ?o }');
      expect(after.rows.length).toBe(4);
    } finally {
      await engine.close();
    }
  });

  it('refuses a SPARQL DELETE with the guard code', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      await expect(engine.run('DELETE WHERE { ?s ?p ?o }')).rejects.toMatchObject({
        code: 'NL2C_E_GUARD_REJECTED',
      });
      const after = await engine.run('SELECT ?s WHERE { ?s ?p ?o }');
      expect(after.rows.length).toBe(4);
    } finally {
      await engine.close();
    }
  });

  it('names the reason on the thrown error so a caller can explain the refusal', async () => {
    const engine = await createCypherEngine({ nodes: [], edges: [] });
    try {
      await expect(engine.run('CREATE (:City)')).rejects.toMatchObject({
        code: 'NL2C_E_GUARD_REJECTED',
        message: expect.stringContaining('banned word: create'),
      });
    } finally {
      await engine.close();
    }
  });

  it('still runs a declared-prefix query end to end', async () => {
    const engine = await createSparqlEngine({ data: [NT], format: 'nt' });
    try {
      const result = await engine.run('PREFIX ex: <http://ex/>\nSELECT ?o WHERE { ex:bj ex:pop ?o }');
      expect(result.rows).toEqual([{ o: '2154' }]);
    } finally {
      await engine.close();
    }
  });
});

describe('the guard explains an unclassifiable head at the engine door', () => {
  it('refuses EXPLAIN with the reason in the message', async () => {
    const engine = await createCypherEngine({ nodes: [], edges: [] });
    try {
      await expect(engine.run('EXPLAIN MATCH (n) RETURN n')).rejects.toMatchObject({
        code: 'NL2C_E_GUARD_REJECTED',
        message: expect.stringContaining('unclassified-statement'),
      });
    } finally {
      await engine.close();
    }
  });
});

// A SPARQL solution omits a variable it leaves unbound, so "the columns are the keys of the
// first row" is a statement about row order, not about the projection. Measured before the
// fix: `SELECT ?s ?c … OPTIONAL { ?s <http://ex/country> ?c }` returned one column named `s`,
// and every row that *did* bind `c` lost it. The columns now come from the projection — read
// by the same lexer the guard uses — unioned with whatever the rows actually bound.
describe('the SPARQL column set comes from the projection, not from the first row', () => {
  const DATA = [
    '<http://ex/bj> <http://ex/label> "Beijing" .',
    '<http://ex/bj> <http://ex/pop> "2154" .',
    '<http://ex/sh> <http://ex/label> "Shanghai" .',
    '<http://ex/sh> <http://ex/pop> "2487" .',
    '<http://ex/cn> <http://ex/label> "China" .',
  ];

  it('keeps a projected column that no solution binds', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const result = await engine.run('SELECT ?s ?c WHERE { ?s <http://ex/label> ?n OPTIONAL { ?s <http://ex/nothing> ?c } }');
      expect(result.columns).toEqual(['s', 'c']);
      expect(result.rows.every((row) => row['c'] === null)).toBe(true);
      expect(result.rows.length).toBe(3);
    } finally {
      await engine.close();
    }
  });

  it('keeps a column that only the later solutions bind, in projection order', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      // `ORDER BY ?c` puts the unbound solutions first, which is the order that used to decide
      // the column set and silently drop `c` from every row that had it.
      const result = await engine.run(
        'SELECT ?s ?c WHERE { ?s <http://ex/label> ?n OPTIONAL { ?s <http://ex/pop> ?c } } ORDER BY ?c',
      );
      expect(result.columns).toEqual(['s', 'c']);
      expect(result.rows.map((row) => row['c'])).toEqual([null, '2154', '2487']);
    } finally {
      await engine.close();
    }
  });

  it('keeps an aggregate alias in the position the projection puts it', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const result = await engine.run(
        'SELECT ?s (COUNT(?n) AS ?labels) WHERE { ?s <http://ex/label> ?n } GROUP BY ?s',
      );
      expect(result.columns).toEqual(['s', 'labels']);
      expect(result.rows.length).toBe(3);
    } finally {
      await engine.close();
    }
  });

  it('takes every bound variable for SELECT *', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const result = await engine.run('SELECT * WHERE { ?s <http://ex/pop> ?o }');
      expect([...result.columns].sort()).toEqual(['o', 's']);
    } finally {
      await engine.close();
    }
  });
});

// `store.query` returns a binding table for SELECT/ASK and a quad list for CONSTRUCT/DESCRIBE.
// The adapter iterated every element as a binding map, so a CONSTRUCT threw
// `TypeError: binding.keys is not a function` — a raw JavaScript error escaping the typed error
// surface, in the one result shape the contract has a `triples` field for.
describe('CONSTRUCT and DESCRIBE produce triples rather than a TypeError', () => {
  const DATA = [
    '<http://ex/bj> <http://ex/label> "Beijing" .',
    '<http://ex/sh> <http://ex/label> "Shanghai" .',
  ];

  it('projects a CONSTRUCT as subject/predicate/object triples', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const result = await engine.run('CONSTRUCT { ?s <http://ex/name> ?n } WHERE { ?s <http://ex/label> ?n }');
      expect(result.rows).toEqual([]);
      // Quad order is the store's, not the query's: SPARQL promises a solution sequence only
      // for a SELECT with ORDER BY, and a CONSTRUCT is a set.
      expect([...(result.triples ?? [])].sort()).toEqual([
        ['http://ex/bj', 'http://ex/name', 'Beijing'],
        ['http://ex/sh', 'http://ex/name', 'Shanghai'],
      ]);
    } finally {
      await engine.close();
    }
  });

  it('projects a DESCRIBE as triples about the resource', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const result = await engine.run('DESCRIBE <http://ex/bj>');
      expect(result.triples).toEqual([['http://ex/bj', 'http://ex/label', 'Beijing']]);
    } finally {
      await engine.close();
    }
  });

  it('reports an empty CONSTRUCT as no triples rather than no columns', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const result = await engine.run('CONSTRUCT { ?s <http://ex/x> ?o } WHERE { ?s <http://ex/nothing> ?o }');
      expect(result.triples).toEqual([]);
      expect(result.columns).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it('hands the classifier a graph through envelopeOf', async () => {
    const engine = await createSparqlEngine({ data: DATA });
    try {
      const envelope = envelopeOf(await engine.run('CONSTRUCT { ?s <http://ex/name> ?n } WHERE { ?s <http://ex/label> ?n }'));
      expect(envelope.form).toBe('triples');
      expect(envelope.triples?.length).toBe(2);
      expect(envelope.rows).toEqual([]);
    } finally {
      await engine.close();
    }
  });
});

// Kuzu has no multi-label node pattern: it reads `(:City:Country)` as a union and returns a row
// for every node of either label. Measured: 5 rows where openCypher says 0 (no node carries both
// labels). A silently wrong answer is worse than a refusal, so the door refuses it by name.
describe('a multi-label pattern is refused instead of answered as a union', () => {
  it('refuses (:City:Country) and names both labels', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'bj', labels: ['City'], props: { name: 'Beijing' } },
        { id: 'cn', labels: ['Country'], props: { name: 'China' } },
      ],
      edges: [],
    });
    try {
      await expect(engine.run('MATCH (c:City:Country) RETURN c.id AS id')).rejects.toMatchObject({
        code: 'NL2C_E_NOT_SUPPORTED',
        message: expect.stringContaining('City'),
      });
    } finally {
      await engine.close();
    }
  });

  it('reads a backtick label as a label too', async () => {
    const engine = await createCypherEngine({
      nodes: [{ id: 'bj', labels: ['City'], props: {} }],
      edges: [],
    });
    try {
      await expect(engine.run('MATCH (c:`City`:`Country`) RETURN c.id AS id')).rejects.toMatchObject({
        code: 'NL2C_E_NOT_SUPPORTED',
      });
    } finally {
      await engine.close();
    }
  });

  it('does not read a map key as a label', async () => {
    // `{id: 'bj'}` carries a colon inside braces. That is a property key, and a check that cannot
    // tell it from a label would refuse the most common pattern in the language. Since round 298
    // `id` really is a property, so the pattern binds it rather than a key column the adapter added.
    const engine = await createCypherEngine({
      nodes: [{ id: 'bj', labels: ['City'], props: { id: 'bj', name: 'Beijing' } }],
      edges: [],
    });
    try {
      expect((await engine.run("MATCH (c:City {id: 'bj'}) RETURN c.name AS name")).rows).toEqual([
        { name: 'Beijing' },
      ]);
    } finally {
      await engine.close();
    }
  });

  it('still accepts one label and a relationship type alternation', async () => {
    const engine = await createCypherEngine({
      nodes: [
        { id: 'bj', labels: ['City'], props: { id: 'bj', name: 'Beijing' } },
        { id: 'sh', labels: ['City'], props: { id: 'sh', name: 'Shanghai' } },
      ],
      edges: [
        { from: 'bj', to: 'sh', type: 'NEAR' },
        { from: 'bj', to: 'sh', type: 'FAR' },
      ],
    });
    try {
      expect((await engine.run('MATCH (c:City) RETURN c.id AS id')).rows.length).toBe(2);
      // Alternation is a real union in openCypher, and Kuzu implements it as one, so it stays
      // accepted; only a multi-*label* node pattern is refused.
      expect((await engine.run('MATCH (a:City)-[:NEAR|FAR]->(b:City) RETURN a.id AS id')).rows).toEqual([
        { id: 'bj' },
        { id: 'bj' },
      ]);
    } finally {
      await engine.close();
    }
  });
});

// A relationship type is a name, and a name can join more than one pair of labels. `:WORKS_FOR` from
// a person and from an organisation is the ordinary way to model "employed by", and Cypher's own
// grammar allows it: `CREATE REL TABLE t(FROM A TO B, FROM C TO D)`.
//
// The adapter emitted one `CREATE REL TABLE` per (type, from, to) pair, so the second statement for
// one type was a second `CREATE` of a name Kuzu already had, and the whole fixture failed to load:
//
//   Binder exception: Table bornIn already exists.
//
// It was found by building the cinema fixture, whose `bornIn` runs from an `Actor` and from a
// `Director`. Everything else already described the graph correctly — `relationshipEnds` is a list
// and the prompt renders one line per pair — so the loader was the only thing that disagreed, and
// it disagreed by refusing a legal graph.
describe('a relationship type that joins two label pairs', () => {
  const fixture = {
    nodes: [
      { id: 'p1', labels: ['Person'], props: { name: 'Ada' } },
      { id: 'o1', labels: ['Org'], props: { name: 'Analytical Engines' } },
      { id: 'c1', labels: ['Country'], props: { name: 'England' } },
    ],
    edges: [
      { from: 'p1', to: 'o1', type: 'affiliatedWith' },
      { from: 'o1', to: 'c1', type: 'affiliatedWith' },
    ],
  } as const;

  it('loads, and both pairs answer as the same type', async () => {
    const engine = await createCypherEngine({ nodes: [...fixture.nodes], edges: [...fixture.edges] });
    try {
      expect((await engine.run('MATCH (p:Person)-[:affiliatedWith]->(o:Org) RETURN o.name AS name')).rows).toEqual([
        { name: 'Analytical Engines' },
      ]);
      expect((await engine.run('MATCH (o:Org)-[:affiliatedWith]->(c:Country) RETURN c.name AS name')).rows).toEqual([
        { name: 'England' },
      ]);
      // One type, two pairs: an untyped pattern must find both edges, which is the property a
      // per-pair table would have split in two.
      expect((await engine.run('MATCH ()-[r:affiliatedWith]->() RETURN count(r) AS edges')).rows).toEqual([{ edges: 2 }]);
    } finally {
      await engine.close();
    }
  });

  it('reports both ends in the schema it derives', () => {
    const schema = cypherSchemaOf({ nodes: [...fixture.nodes], edges: [...fixture.edges] });
    const ends = (schema.relationshipEnds ?? []).filter((end) => end.type === 'affiliatedWith');
    expect(ends.map((end) => `${end.from}->${end.to}`).sort()).toEqual(['Org->Country', 'Person->Org']);
  });

  it('loads two property sets for one type as their union, because the released corpora are built that way', async () => {
    // The earlier rule refused this shape. It was wrong for real data rather than merely strict:
    // CypherBench's archive carries `playsFor` edges that declare `start_year` and edges that
    // declare nothing, under one type. A table wide enough for both, written per edge, is the
    // faithful reading — the edge without the property says null, not "column missing".
    const engine = await createCypherEngine({
      nodes: [...fixture.nodes],
      edges: [
        { from: 'p1', to: 'o1', type: 'affiliatedWith', props: { since: 1843 } },
        { from: 'o1', to: 'c1', type: 'affiliatedWith', props: { office: 'London' } },
      ],
    });
    try {
      expect((await engine.run('MATCH ()-[r:affiliatedWith]->() RETURN count(r) AS edges')).rows)
        .toEqual([{ edges: 2 }]);
      const rows = (await engine.run('MATCH ()-[r:affiliatedWith]->() RETURN r.since AS since, r.office AS office'))
        .rows as { since: unknown; office: unknown }[];
      expect(rows).toHaveLength(2);
      const pairs = rows
        .map((row) => [row.since ?? null, row.office ?? null] as const)
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      expect(pairs).toEqual([[1843, null], [null, 'London']]);
    } finally {
      await engine.close();
    }
  });
});

// The values a text column holds, read once and answered from memory. This is the half of a schema
// a prompt cannot carry, and round 308 measured what its absence costs: a name that belongs to a
// `Director` was written against an `Actor` in fifteen of fifteen samples.
describe('valueOwnersOf — what the store says about a value', () => {
  const fixture = {
    nodes: [
      { id: 'd1', labels: ['Director'], props: { code: 1, fullName: 'Mira Kestrel', birthYear: 1961 } },
      { id: 'a1', labels: ['Actor'], props: { code: 2, stageName: 'Hana Okada', birthYear: 1990 } },
      // One name, two roles: the case no index may resolve by picking a label.
      { id: 'a2', labels: ['Actor'], props: { code: 3, stageName: 'Ruth Calder', birthYear: 1975 } },
      { id: 'd2', labels: ['Director'], props: { code: 4, fullName: 'Ruth Calder', birthYear: 1975 } },
    ],
    edges: [],
  } as const;

  it('answers which label and column hold a value, and leaves numeric columns out', async () => {
    const engine = await createCypherEngine({ nodes: [...fixture.nodes], edges: [...fixture.edges] });
    try {
      const owners = await valueOwnersOf(engine, cypherSchemaOf({ nodes: [...fixture.nodes], edges: [...fixture.edges] }));
      expect(owners.capped.size).toBe(0);
      expect(owners.at.get('Mira Kestrel')).toEqual([{ label: 'Director', property: 'fullName' }]);
      expect(owners.at.get('Hana Okada')).toEqual([{ label: 'Actor', property: 'stageName' }]);
      // Two roles, one name: both are reported, and the repair refuses rather than choosing.
      expect(owners.at.get('Ruth Calder')).toEqual([
        { label: 'Director', property: 'fullName' },
        { label: 'Actor', property: 'stageName' },
      ]);
      // A number names no entity, so it is not indexed at all — not as a value, and not as a column
      // that failed to hold one.
      expect(owners.at.has('1961')).toBe(false);
      expect(owners.at.has('1990')).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it('keys the same scan by fold, so a question\'s capitalisation can be answered', async () => {
    const engine = await createCypherEngine({ nodes: [...fixture.nodes], edges: [...fixture.edges] });
    try {
      const owners = await valueOwnersOf(engine, cypherSchemaOf({ nodes: [...fixture.nodes], edges: [...fixture.edges] }));
      // The store's spelling, not the question's: what a caller writes back has to be a value the
      // database compares equal, and only the store knows how it spells it.
      expect(owners.spelled.get('mira kestrel')).toEqual(['Mira Kestrel']);
      expect(owners.spelled.get('ruth calder')).toEqual(['Ruth Calder']);
    } finally {
      await engine.close();
    }
  });

  it('keeps two spellings under one fold apart, because they are two values', async () => {
    const mixed = {
      nodes: [
        { id: 'x1', labels: ['Thing'], props: { label: 'Apple' } },
        { id: 'x2', labels: ['Thing'], props: { label: 'apple' } },
      ],
      edges: [],
    } as const;
    const engine = await createCypherEngine({ nodes: [...mixed.nodes], edges: [...mixed.edges] });
    try {
      const owners = await valueOwnersOf(engine, cypherSchemaOf({ nodes: [...mixed.nodes], edges: [...mixed.edges] }));
      // A caller that saw one of these would be choosing a value rather than finding one — the same
      // rule the owner index follows when a name sits on two labels.
      // The order is the store's, so the assertion is on the set: what matters is that both texts
      // are present, which is what makes the count one of the two facts a caller may act on.
      expect([...(owners.spelled.get('apple') ?? [])].sort()).toEqual(['Apple', 'apple']);
    } finally {
      await engine.close();
    }
  });

  it('leaves a capped column out of the fold index too', async () => {
    const engine = await createCypherEngine({ nodes: [...fixture.nodes], edges: [...fixture.edges] });
    try {
      const owners = await valueOwnersOf(engine, cypherSchemaOf({ nodes: [...fixture.nodes], edges: [...fixture.edges] }), {
        limit: 1,
      });
      // The part of a column that was read is not evidence about the whole column, in either index.
      expect(owners.spelled.size).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it('marks a column whose scan hit the limit as capped, and does not index what it did read', async () => {
    // A partial column is not evidence of absence, so its values are left out entirely. Indexing the
    // part that was read would let a caller conclude "only one owner" from a scan that stopped.
    const engine = await createCypherEngine({ nodes: [...fixture.nodes], edges: [...fixture.edges] });
    try {
      const owners = await valueOwnersOf(engine, cypherSchemaOf({ nodes: [...fixture.nodes], edges: [...fixture.edges] }), {
        limit: 1,
      });
      // Two surnames and two stage names: both columns reach a limit of one.
      expect([...owners.capped].sort()).toEqual(['Actor.stageName', 'Director.fullName']);
      expect(owners.at.size).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it('reads a graph with no text columns as an empty index rather than a complete one', async () => {
    // Nothing to say is not the same as "this column holds nothing". A schema of numbers alone
    // produces no entries, which the repair reads as no candidates — the same answer as "I cannot
    // tell", and the honest one for a graph with no names in it.
    const numericOnly = {
      nodes: [
        { id: 'x1', labels: ['Thing'], props: { code: 1, weight: 3 } },
        { id: 'x2', labels: ['Thing'], props: { code: 2, weight: 4 } },
      ],
      edges: [],
    } as const;
    const engine = await createCypherEngine({ nodes: [...numericOnly.nodes], edges: [...numericOnly.edges] });
    try {
      const owners = await valueOwnersOf(engine, cypherSchemaOf({ nodes: [...numericOnly.nodes], edges: [...numericOnly.edges] }));
      expect(owners.at.size).toBe(0);
      expect(owners.capped.size).toBe(0);
    } finally {
      await engine.close();
    }
  });
});
