import { afterEach, describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { GraphSchema, OntologySchema } from '@agentix-e/nl2charts-spec';
import { cypherHttpPort, sparqlHttpPort } from '../src/graph-remote.js';
import type { FetchLike } from '../src/graph-remote.js';

const ONTOLOGY: OntologySchema = { name: 'triples', classes: ['City'], predicates: [] };
const GRAPH: GraphSchema = { name: 'graph', labels: ['City'], relationshipTypes: [], properties: [] };

interface Call {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** A transport that answers with a body, and records what it was asked. No socket, no server. */
function answering(body: string, status = 200): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  return { fetch, calls };
}

const SELECT = JSON.stringify({
  head: { vars: ['city', 'population'] },
  results: {
    bindings: [
      {
        city: { type: 'uri', value: 'http://ex/bj' },
        population: { type: 'literal', value: '2154', datatype: 'http://www.w3.org/2001/XMLSchema#integer' },
      },
      { city: { type: 'uri', value: 'http://ex/sh' } },
      { city: { type: 'literal', value: 'Beijing' }, population: { type: 'literal', value: 'NaN', datatype: 'http://www.w3.org/2001/XMLSchema#double' } },
      { city: { type: 'literal', value: 'true', datatype: 'http://www.w3.org/2001/XMLSchema#boolean' }, population: { type: 'literal', value: 'x' } },
    ],
  },
});

describe('sparqlHttpPort — a port over a protocol, not a driver for a server', () => {
  it('reads a SELECT table in the order the projection names, not the order the answer binds', async () => {
    const { fetch, calls } = answering(SELECT);
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    const envelope = await port.sparql('SELECT ?population ?city WHERE { ?city <http://ex/pop> ?population }');
    expect(envelope.columns).toEqual(['population', 'city']);
    expect(envelope.rows[0]).toEqual([2154, 'http://ex/bj']);
    // A solution omits a variable it leaves unbound: the cell is null, not a missing column.
    expect(envelope.rows[1]).toEqual([null, 'http://ex/sh']);
    expect(calls[0]?.headers['content-type']).toBe('application/sparql-query');
    expect(calls[0]?.headers.accept).toBe('application/sparql-results+json');
  });

  it('decodes the datatypes that decide whether a column is a measure', async () => {
    const { fetch } = answering(SELECT);
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    const envelope = await port.sparql('SELECT ?city ?population WHERE { ?city <http://ex/pop> ?population }');
    // `xsd:double` spells NaN as "NaN"; it is a number JSON cannot carry and no chart can draw, so
    // the cell reads as absent. A plain literal stays a string because that is what it is.
    expect(envelope.rows[2]).toEqual(['Beijing', null]);
    expect(envelope.rows[3]).toEqual([true, 'x']);
  });

  it('falls back to the head when the projection cannot be read', async () => {
    const { fetch } = answering(SELECT);
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    const envelope = await port.sparql('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }');
    // A CONSTRUCT asks for triples, so this answer is read as one — and an empty one is empty,
    // which is the head's business rather than the body's.
    expect(envelope.form).toBe('triples');
  });

  it('reads a CONSTRUCT answer as triples, literal objects included', async () => {
    const body = [
      '<http://ex/bj> <http://ex/label> "Beijing" .',
      '<http://ex/bj> <http://ex/pop> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .',
      '<http://ex/bj> <http://ex/partOf> <http://ex/cn> .',
      '',
      'not a triple',
    ].join('\n');
    const { fetch, calls } = answering(body);
    const port = sparqlHttpPort({ name: 'blazegraph', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    const envelope = await port.sparql('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }');
    expect(calls[0]?.headers.accept).toBe('application/n-triples');
    expect(envelope.form).toBe('triples');
    expect(envelope.triples).toEqual([
      ['http://ex/bj', 'http://ex/label', 'Beijing'],
      ['http://ex/bj', 'http://ex/pop', '2154'],
      ['http://ex/bj', 'http://ex/partOf', 'http://ex/cn'],
    ]);
  });

  it('reads an ASK answer as one boolean row', async () => {
    const { fetch } = answering('{"head":{},"boolean":true}');
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    const envelope = await port.sparql('ASK { ?s ?p ?o }');
    expect(envelope).toEqual({ form: 'rows', columns: ['ask'], rows: [[true]] });
  });

  it('refuses a write before the request is built', async () => {
    const { fetch, calls } = answering(SELECT);
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    await expect(port.sparql('DELETE WHERE { ?s ?p ?o }')).rejects.toMatchObject({ code: 'NL2C_E_GUARD_REJECTED' });
    // Zero traffic: a refused statement must not reach a server, which is a property a counter sees.
    expect(calls).toHaveLength(0);
  });

  it('names the status and quotes the server when the answer is not ok', async () => {
    const { fetch } = answering('parse error at line 1', 400);
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    expect.assertions(3);
    try {
      await port.sparql('SELECT * WHERE { ?s ?p ?o }');
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
      expect((error as { message: string }).message).toContain('fuseki answered 400');
      expect((error as { details?: { detail?: string } }).details?.detail).toContain('parse error');
    }
  });

  it('refuses an answer that is not JSON, and one that is JSON without a table', async () => {
    const html = answering('<html>not this endpoint</html>');
    const port = sparqlHttpPort({ name: 'wrong-port', url: 'http://store/', fetch: html.fetch, schema: ONTOLOGY });
    await expect(port.sparql('SELECT * WHERE { ?s ?p ?o }')).rejects.toMatchObject({ code: 'NL2C_E_ENGINE_FAILED' });

    const empty = answering('{"head":{"vars":["s"]}}');
    const second = sparqlHttpPort({ name: 'terse', url: 'http://store/', fetch: empty.fetch, schema: ONTOLOGY });
    expect.assertions(3);
    try {
      await second.sparql('SELECT ?s WHERE { ?s ?p ?o }');
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
      expect((error as { message: string }).message).toContain('without a result table');
    }
  });

  it('times out a store that never answers', async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    const port = sparqlHttpPort({ name: 'slow', url: 'http://store/', fetch, schema: ONTOLOGY, timeoutMs: 5 });
    await expect(port.sparql('SELECT * WHERE { ?s ?p ?o }')).rejects.toMatchObject({ code: 'NL2C_E_TIMEOUT' });
  });

  it('turns an unreachable host into a typed failure rather than a raw TypeError', async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
    const port = sparqlHttpPort({ name: 'down', url: 'http://store/', fetch, schema: ONTOLOGY });
    expect.assertions(2);
    try {
      await port.sparql('SELECT * WHERE { ?s ?p ?o }');
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
      expect((error as { message: string }).message).toContain('down could not be reached');
    }
  });

  it('sends the caller headers with the protocol ones', async () => {
    const { fetch, calls } = answering(SELECT);
    const port = sparqlHttpPort({
      name: 'neptune',
      url: 'https://neptune/sparql',
      fetch,
      headers: { authorization: 'Bearer t' },
      schema: ONTOLOGY,
    });
    await port.sparql('SELECT ?city WHERE { ?city ?p ?o }');
    expect(calls[0]?.headers.authorization).toBe('Bearer t');
    expect(calls[0]?.headers.accept).toBe('application/sparql-results+json');
  });
});

describe('cypherHttpPort — two answer shapes, read by shape rather than by server', () => {
  it('reads a column envelope', async () => {
    const { fetch, calls } = answering(JSON.stringify({ columns: ['name', 'n'], rows: [['Beijing', 1]] }));
    const port = cypherHttpPort({ name: 'memgraph', url: 'http://graph/tx', fetch, schema: GRAPH });
    const envelope = await port.cypher('MATCH (c:City) RETURN c.name AS name, count(*) AS n');
    expect(envelope).toEqual({ form: 'rows', columns: ['name', 'n'], rows: [['Beijing', 1]] });
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ query: 'MATCH (c:City) RETURN c.name AS name, count(*) AS n' });
  });

  it('reads the transactional shape a Bolt-over-HTTP server answers with', async () => {
    const body = JSON.stringify({ results: [{ columns: ['n'], data: [{ row: [3] }, { row: [4] }] }], errors: [] });
    const { fetch } = answering(body);
    const port = cypherHttpPort({ name: 'neo4j', url: 'http://neo4j/db/neo4j/tx/commit', fetch, schema: GRAPH });
    const envelope = await port.cypher('MATCH (n) RETURN count(n) AS n');
    expect(envelope.columns).toEqual(['n']);
    expect(envelope.rows).toEqual([[3], [4]]);
  });

  it('quotes the server error and refuses the answer', async () => {
    const body = JSON.stringify({ results: [], errors: [{ message: 'Variable `x` not defined' }] });
    const { fetch } = answering(body);
    const port = cypherHttpPort({ name: 'neo4j', url: 'http://neo4j/tx', fetch, schema: GRAPH });
    expect.assertions(2);
    try {
      await port.cypher('MATCH (n) RETURN x');
    } catch (error) {
      expect((error as { message: string }).message).toContain('Variable `x` not defined');
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
    }
  });

  it('refuses a write before the request is built', async () => {
    const { fetch, calls } = answering('{"columns":[],"rows":[]}');
    const port = cypherHttpPort({ name: 'memgraph', url: 'http://graph/tx', fetch, schema: GRAPH });
    await expect(port.cypher('MATCH (n) DETACH DELETE n')).rejects.toMatchObject({ code: 'NL2C_E_GUARD_REJECTED' });
    expect(calls).toHaveLength(0);
  });

  it('refuses an envelope with no columns or rows', async () => {
    const { fetch } = answering(JSON.stringify({ ok: true }));
    const port = cypherHttpPort({ name: 'odd', url: 'http://graph/tx', fetch, schema: GRAPH });
    await expect(port.cypher('MATCH (n) RETURN n')).rejects.toMatchObject({ code: 'NL2C_E_ENGINE_FAILED' });
  });

  it('does not apply the embedded engines multi-label refusal, which is a fact about them', async () => {
    // A server that reads `(:A:B)` as an intersection would be answering the question correctly;
    // refusing it here would be punishing a backend for another backend's bug.
    const { fetch } = answering(JSON.stringify({ columns: ['x'], rows: [[1]] }));
    const port = cypherHttpPort({ name: 'neo4j', url: 'http://neo4j/tx', fetch, schema: GRAPH });
    await expect(port.cypher('MATCH (c:City:Country) RETURN c')).resolves.toMatchObject({ columns: ['x'] });
  });
});

describe('the runtime fetch is used when the caller supplies none', () => {
  const original = (globalThis as { fetch?: unknown }).fetch;
  afterEach(() => {
    (globalThis as { fetch?: unknown }).fetch = original;
  });

  it('refuses when the runtime has no fetch at all', () => {
    (globalThis as { fetch?: unknown }).fetch = undefined;
    expect.assertions(2);
    try {
      sparqlHttpPort({ name: 'x', url: 'http://x/', schema: ONTOLOGY });
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { message: string }).message).toContain('pass one as options.fetch');
    }
  });

  it('uses the runtime fetch when there is one', async () => {
    const calls: string[] = [];
    (globalThis as { fetch?: unknown }).fetch = async (url: string) => {
      calls.push(url);
      return { ok: true, status: 200, text: async () => '{"head":{"vars":[]},"results":{"bindings":[]}}' };
    };
    const port = sparqlHttpPort({ name: 'x', url: 'http://x/sparql', schema: ONTOLOGY });
    const envelope = await port.sparql('SELECT ?s WHERE { ?s ?p ?o }');
    expect(envelope.rows).toEqual([]);
    expect(calls).toEqual(['http://x/sparql']);
  });
});

describe('answers a real server sends, including the terse ones', () => {
  it('takes the columns from the head when the query is `SELECT *`', async () => {
    const { fetch } = answering(JSON.stringify({ head: { vars: ['s', 'o'] }, results: { bindings: [{ s: { type: 'uri', value: 'a' }, o: { type: 'literal', value: 'b' } }] } }));
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    // `SELECT *` has no projection to read, so the answer's own head is the only place a column
    // name can come from — and an empty list here would make every `SELECT *` answer blank.
    const envelope = await port.sparql('SELECT * WHERE { ?s ?p ?o }');
    expect(envelope.columns).toEqual(['s', 'o']);
    expect(envelope.rows).toEqual([['a', 'b']]);
  });

  it('reports no columns at all when neither the projection nor the head names one', async () => {
    const { fetch } = answering('{"results":{"bindings":[]}}');
    const port = sparqlHttpPort({ name: 'terse', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    const envelope = await port.sparql('SELECT * WHERE { ?s ?p ?o }');
    expect(envelope).toEqual({ form: 'rows', columns: [], rows: [] });
  });

  it('reads `false` as false, not as a truthy string', async () => {
    const { fetch } = answering('{"head":{},"boolean":false}');
    const port = sparqlHttpPort({ name: 'fuseki', url: 'http://store/sparql', fetch, schema: ONTOLOGY });
    expect((await port.sparql('ASK { ?s ?p ?o }')).rows).toEqual([[false]]);
  });

  it('reads a transactional answer with no columns and no data', async () => {
    const body = JSON.stringify({ results: [{ data: [{ notRow: 1 }] }], errors: [] });
    const { fetch } = answering(body);
    const port = cypherHttpPort({ name: 'neo4j', url: 'http://neo4j/tx', fetch, schema: GRAPH });
    const envelope = await port.cypher('MATCH (n) RETURN n');
    expect(envelope.columns).toEqual([]);
    // A datum is `{row: [...]}`; anything else contributes no cells rather than a guess.
    expect(envelope.rows).toEqual([[]]);
  });

  it('says "no result" when a transactional answer carries neither a result nor an error', async () => {
    const { fetch } = answering('{"results":[],"errors":[]}');
    const port = cypherHttpPort({ name: 'neo4j', url: 'http://neo4j/tx', fetch, schema: GRAPH });
    expect.assertions(2);
    try {
      await port.cypher('MATCH (n) RETURN n');
    } catch (error) {
      expect((error as { message: string }).message).toContain('refused the statement: no result');
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_FAILED');
    }
  });
});
