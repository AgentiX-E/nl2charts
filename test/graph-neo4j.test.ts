/**
 * The Neo4j transport: one HTTP call, one statement, the rows it returned.
 *
 * The released execution accuracy is defined against Neo4j, so the client is deliberately dumb:
 * it sends the statement the pipeline wrote, unaltered, and reports either the rows or the error
 * code Neo4j gave. Anything smarter here — rewriting, retrying, fixing — would be a second,
 * undocumented scorer sitting between the measurement and the engine.
 */
import { describe, expect, it, vi } from 'vitest';
import { createNeo4jClient, Neo4jError } from '../eval/graph/neo4j.js';

const options = { url: 'http://127.0.0.1:7474', password: 'secret' };

function responder(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
}

describe('createNeo4jClient — the request', () => {
  it('posts to the transactional endpoint of the default database, signed with basic auth', async () => {
    const fetch = responder({ results: [{ columns: [], data: [] }], errors: [] });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await client.run('RETURN 1');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:7474/db/neo4j/tx/commit');
    expect((init.headers as Record<string, string>).authorization)
      .toBe(`Basic ${Buffer.from('neo4j:secret').toString('base64')}`);
    expect(JSON.parse(String(init.body))).toEqual({
      statements: [{ statement: 'RETURN 1', parameters: {}, resultDataContents: ['row'] }],
      // An explicit transaction is not wanted: one statement, one implicit transaction, so a
      // write that fails does not leave the next statement in the same transaction.
    });
  });

  it('names another database when asked, and passes parameters through', async () => {
    const fetch = responder({ results: [{ columns: [], data: [] }], errors: [] });
    const client = createNeo4jClient({ ...options, database: 'bench', fetch: fetch as unknown as typeof globalThis.fetch });
    await client.run('MATCH (n {id:$id}) RETURN n', { id: 'p1' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:7474/db/bench/tx/commit');
    expect(JSON.parse(String(init.body)).statements[0].parameters).toEqual({ id: 'p1' });
  });
});

describe('createNeo4jClient — the answer', () => {
  it('returns the columns and the cells of every row, in the engine\'s order', async () => {
    const fetch = responder({
      results: [{ columns: ['n.name', 'count'], data: [{ row: ['A', 3] }, { row: ['B', 1] }] }],
      errors: [],
    });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    const rows = await client.run('MATCH (n) RETURN n.name, count(*)');
    expect(rows).toEqual([
      { columns: ['n.name', 'count'], cells: ['A', 3] },
      { columns: ['n.name', 'count'], cells: ['B', 1] },
    ]);
  });

  it('turns a query error into a refusal carrying the engine\'s own code', async () => {
    const fetch = responder({
      results: [],
      errors: [{ code: 'Neo.ClientError.Statement.SyntaxError', message: 'Invalid input' }],
    });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.run('MATCH (')).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Neo4jError);
      expect((error as Neo4jError).code).toBe('Neo.ClientError.Statement.SyntaxError');
      expect((error as Neo4jError).message).toContain('Invalid input');
      return true;
    });
  });

  it('reports an unreachable server as unavailability rather than as a syntax error', async () => {
    // The two must not share a code: one is "this question cannot be answered on this store", the
    // other is "there is no store", and a reading that folds them loses the distinction.
    const fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:7474');
    });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.run('RETURN 1')).rejects.toSatisfy((error: unknown) => {
      expect((error as Neo4jError).code).toBe('NL2C_E_ENGINE_UNREACHABLE');
      expect((error as Neo4jError).message).toContain('ECONNREFUSED');
      return true;
    });
  });

  it('reports a statement timeout as an engine timeout rather than a missing store', async () => {
    const fetch = vi.fn(async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.run('MATCH (n)-[*]-(m) RETURN n')).rejects.toSatisfy((error: unknown) => {
      expect((error as Neo4jError).code).toBe('NL2C_E_ENGINE_TIMEOUT');
      expect((error as Neo4jError).message).toContain('did not answer');
      return true;
    });
  });

  it('refuses a body that is not a result, instead of reading it as zero rows', async () => {
    const fetch = responder({ hello: 'world' });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.run('RETURN 1')).rejects.toThrow(/results/);
  });
});

describe('createNeo4jClient — the bodies that are not a transaction', () => {
  it('reports an HTML error page as unreachable, quoting enough of it to identify', async () => {
    const fetch = vi.fn(async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.run('RETURN 1')).rejects.toSatisfy((error: unknown) => {
      expect((error as Neo4jError).code).toBe('NL2C_E_ENGINE_UNREACHABLE');
      expect((error as Neo4jError).message).toContain('502');
      return true;
    });
  });

  it('fills in a code and a message when the engine names neither', async () => {
    const fetch = responder({ results: [], errors: [{}] });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.run('RETURN 1')).rejects.toSatisfy((error: unknown) => {
      expect((error as Neo4jError).code).toBe('Neo.ClientError.General.UnknownError');
      expect((error as Neo4jError).message).toBe('the store refused the statement');
      return true;
    });
  });

  it('reads a row with no cells as an empty row rather than as a missing one', async () => {
    const fetch = responder({ results: [{ columns: ['x'], data: [{}, { row: [1] }] }], errors: [] });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await client.run('RETURN 1')).toEqual([
      { columns: ['x'], cells: [] },
      { columns: ['x'], cells: [1] },
    ]);
  });
});

describe('createNeo4jClient — a result with no columns and no data', () => {
  it('reads an empty result as zero rows rather than as an error', async () => {
    const fetch = responder({ results: [{}], errors: [] });
    const client = createNeo4jClient({ ...options, fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await client.run('RETURN 1')).toEqual([]);
  });
});
