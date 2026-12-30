import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, Runner } from '@agentix-e/nl2charts-core';
import { createMemoryConversationStore } from '@agentix-e/nl2charts-core/conversation';
import type { FollowUpResolver } from '@agentix-e/nl2charts-core/conversation';
import type { SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';
import { createCypherEngine, createSparqlEngine, cypherSchemaOf, envelopeOf, ontologySchemaOf } from '@agentix-e/nl2charts-node/graph';
import type { GraphDbPort, OntologyDbPort } from '@agentix-e/nl2charts-spec';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import { ASK_TOOL, ASK_CYPHER_TOOL, ASK_SPARQL_TOOL, SEMANTIC_TOOLS, askGraph, askQuestion, createMcpServer, runQueryMetric } from '../src/index.js';
import type { ToolFailure } from '../src/index.js';

/**
 * Session plumbing: a `sessionId` turns the tools into a fold over `ConversationStore` turns.
 *
 * The store is the real memory store from core; the engines are real SQLite, LadybugDB and
 * Oxigraph; the only scripted parts are the models, as in every other tool test here.
 */

const MODEL: SemanticModel = {
  name: 'shop',
  tables: [
    {
      name: 'orders',
      columns: [
        { name: 'order_id', type: 'string' },
        { name: 'region', type: 'string' },
        { name: 'amount', type: 'number' },
        { name: 'customer_id', type: 'string' },
      ],
    },
    {
      name: 'customers',
      columns: [
        { name: 'customer_id', type: 'string' },
        { name: 'segment', type: 'string' },
      ],
    },
  ],
  relationships: [
    { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
  ],
  dimensions: [
    { name: 'region', table: 'orders', column: 'region', kind: 'categorical' },
    { name: 'segment', table: 'customers', column: 'segment', kind: 'categorical' },
  ],
  metrics: [
    {
      name: 'revenue',
      kind: 'simple',
      table: 'orders',
      aggregation: 'sum',
      column: 'amount',
      grain: ['order_id'],
      additivity: 'additive',
    },
  ],
};

const SCHEMA = [
  {
    table: 'orders',
    columns: [
      { name: 'order_id', type: 'TEXT' },
      { name: 'region', type: 'TEXT' },
      { name: 'amount', type: 'REAL' },
      { name: 'customer_id', type: 'TEXT' },
    ],
  },
];

const FIXTURE = {
  nodes: [
    { id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154 } },
    { id: 'sh', labels: ['City'], props: { name: 'Shanghai', population: 2424 } },
  ],
  edges: [{ from: 'bj', to: 'sh', type: 'NEAR', props: {} }],
};

const TRIPLES = [
  '<http://ex/bj> <http://ex/population> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/sh> <http://ex/population> "2424"^^<http://www.w3.org/2001/XMLSchema#integer> .',
];

let sqlEngine: Engine;
let sqlRunner: Runner;
let graph: Engine;
let triples: Engine;
let cypher: GraphDbPort;
let sparql: OntologyDbPort;

beforeAll(async () => {
  sqlEngine = await createSqliteEngine({ path: ':memory:', readOnly: false });
  await sqlEngine.run('create table customers (customer_id text, segment text)');
  await sqlEngine.run("insert into customers values ('c1', 'smb'), ('c2', 'ent')");
  await sqlEngine.run('create table orders (order_id text, region text, amount real, customer_id text)');
  await sqlEngine.run("insert into orders values ('o1','north',10,'c1'), ('o2','north',20,'c2'), ('o3','south',5,'c1')");
  sqlRunner = createRunner({ engine: sqlEngine });
  graph = await createCypherEngine(FIXTURE);
  cypher = { name: 'ladybug', schema: cypherSchemaOf(FIXTURE), cypher: async (query: string) => envelopeOf(await graph.run(query)) };
  triples = await createSparqlEngine({ data: TRIPLES });
  sparql = {
    name: 'oxigraph',
    schema: ontologySchemaOf(['http://ex/population'], 'geo'),
    sparql: async (query: string) => envelopeOf(await triples.run(query)),
  };
});

afterAll(async () => {
  await sqlRunner.close();
  await graph.close();
  await triples.close();
});

function sqlProvider(): LlmProvider & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  return {
    id: 'scripted',
    model: 'scripted-1',
    requests,
    async complete(request: LlmRequest): Promise<LlmResponse> {
      requests.push(request);
      return { text: 'SELECT count(*) AS n FROM orders', model: 'scripted-1' };
    },
  };
}

function graphProvider(text = JSON.stringify({ query: 'MATCH (c:City) RETURN count(c) AS n', kind: 'SCALAR' })): LlmProvider & {
  requests: LlmRequest[];
} {
  const requests: LlmRequest[] = [];
  return {
    id: 'scripted',
    model: 'scripted-1',
    requests,
    async complete(request: LlmRequest): Promise<LlmResponse> {
      requests.push(request);
      return { text, model: 'scripted-1' };
    },
  };
}

function failureOf(value: unknown): ToolFailure {
  return value as ToolFailure;
}

async function askSession(
  context: Parameters<typeof askQuestion>[0],
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return (await askQuestion(context, args)) as Record<string, unknown>;
}

async function runMetric(
  context: Parameters<typeof runQueryMetric>[0],
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return (await runQueryMetric(context, args)) as Record<string, unknown>;
}

async function graphAsk(
  context: Parameters<typeof askGraph>[0],
  args: Record<string, unknown>,
  dialect: Parameters<typeof askGraph>[2],
): Promise<Record<string, unknown>> {
  return (await askGraph(context, args, dialect)) as Record<string, unknown>;
}

describe('session tool schemas', () => {
  it('declares an optional non-empty sessionId on every session-aware tool', () => {
    const ask = ASK_TOOL.inputSchema['properties'] as Record<string, unknown>;
    expect(ask['sessionId']).toMatchObject({ type: 'string', minLength: 1 });
    for (const tool of [ASK_SPARQL_TOOL, ASK_CYPHER_TOOL]) {
      const properties = tool.inputSchema['properties'] as Record<string, unknown>;
      expect(properties['sessionId']).toMatchObject({ type: 'string', minLength: 1 });
    }
    const metric = SEMANTIC_TOOLS.find((tool) => tool.name === 'query_metric');
    expect((metric?.inputSchema['properties'] as Record<string, unknown>)['sessionId']).toMatchObject({
      type: 'string',
      minLength: 1,
    });
  });
});

describe('ask_question sessions', () => {
  it('refuses a malformed sessionId as a caller error', async () => {
    const payload = await askSession(
      { runner: sqlRunner, ask: { provider: sqlProvider(), schema: SCHEMA } },
      { question: 'how many orders?', sessionId: '   ' },
    );
    expect(failureOf(payload).code).toBe(-32602);
    expect(failureOf(payload).message).toContain('sessionId must be a non-empty string');
    const numeric = await askSession(
      { runner: sqlRunner, ask: { provider: sqlProvider(), schema: SCHEMA } },
      { question: 'how many orders?', sessionId: 7 },
    );
    expect(failureOf(numeric).code).toBe(-32602);
  });

  it('refuses a sessionId when the server has no conversation store', async () => {
    const payload = await askSession(
      { runner: sqlRunner, ask: { provider: sqlProvider(), schema: SCHEMA } },
      { question: 'how many orders?', sessionId: 's1' },
    );
    expect(failureOf(payload).code).toBe(-32000);
    expect(failureOf(payload).message).toContain('NL2C_E_INVALID_INPUT');
    expect((failureOf(payload).data as Record<string, unknown>)['code']).toBe('SESSION_NOT_CONFIGURED');
  });

  it('records turns, answers a repeated question by rewrite with the card, and refuses an unresolved follow-up', async () => {
    const store = createMemoryConversationStore();
    const provider = sqlProvider();
    const context = { runner: sqlRunner, ask: { provider, schema: SCHEMA, conversation: { store } } };
    const first = await askSession(context, { question: 'How many orders?', sessionId: 's1' });
    expect(first['turnIndex']).toBe(0);
    expect(first['standaloneQuestion']).toBe('How many orders?');
    expect(first['resolvedBy']).toBe('standalone');
    expect(first['promptRecipe']).toBe('shipped-sql');
    expect(first['rowCount']).toBe(1);
    const turns = await store.load('s1');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.request.language).toBe('sql');
    expect(turns[0]?.outcome).toEqual({ status: 'ok', columns: [], rows: 0 });
    expect(turns[0]?.schemaDigest).toMatch(/^sha256-/);

    const second = await askSession(context, { question: 'same question', sessionId: 's1' });
    expect(second['turnIndex']).toBe(1);
    expect(second['resolvedBy']).toBe('rewrite');
    expect(second['standaloneQuestion']).toBe('How many orders?');
    // The shipped template has no dialogue slot, so the rewrite answered through the assembled recipe.
    expect(second['promptRecipe']).toBe('assembled');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.messages.map((message) => message.content).join('\n')).toContain('Resolved dialogue:');
    expect(await store.load('s1')).toHaveLength(2);

    const independent = await askSession(context, { question: 'count the orders', sessionId: 's1' });
    expect(independent['resolvedBy']).toBe('standalone');
    expect(independent['turnIndex']).toBe(2);
    expect(independent['promptRecipe']).toBe('shipped-sql');
    expect(await store.load('s1')).toHaveLength(3);

    const unresolved = await askSession(context, { question: 'and by region', sessionId: 's1' });
    expect(failureOf(unresolved).message).toContain('NL2C_E_INVALID_INPUT');
    expect((failureOf(unresolved).data as Record<string, unknown>)['code']).toBe('UNRESOLVED_FOLLOWUP');
    expect(await store.load('s1')).toHaveLength(3);
  });

  it('refuses a changed schema scope and leaves the session untouched', async () => {
    const store = createMemoryConversationStore();
    const provider = sqlProvider();
    const context = { runner: sqlRunner, ask: { provider, schema: SCHEMA, conversation: { store } } };
    await askSession(context, { question: 'How many orders?', sessionId: 'scope' });
    const base = SCHEMA[0] as { table: string; columns: { name: string; type: string }[] };
    const wider = [{ table: base.table, columns: [...base.columns, { name: 'status', type: 'TEXT' }] }];
    const payload = await askSession(
      { runner: sqlRunner, ask: { provider, schema: wider, conversation: { store } } },
      { question: 'How many orders?', sessionId: 'scope' },
    );
    expect((failureOf(payload).data as Record<string, unknown>)['code']).toBe('SESSION_SCOPE_CHANGED');
    expect((failureOf(payload).data as Record<string, unknown>)['expected']).toMatch(/^sha256-/);
    expect(await store.load('scope')).toHaveLength(1);
  });

  it('answers a stateless call without touching the store and applies a configured resolver edit as a named refusal', async () => {
    const store = createMemoryConversationStore();
    const provider = sqlProvider();
    const context = { runner: sqlRunner, ask: { provider, schema: SCHEMA, conversation: { store } } };
    const stateless = await askSession(context, { question: 'How many orders?' });
    expect(stateless['turnIndex']).toBeUndefined();
    expect(await store.load('s1')).toHaveLength(0);

    const edits: FollowUpResolver = {
      async resolve() {
        return { standalone: 'How many orders?', edit: { kind: 'setMetric', metric: 'revenue' } };
      },
    };
    await askSession(context, { question: 'How many orders?', sessionId: 'edit' });
    const refused = await askSession(
      { runner: sqlRunner, ask: { provider, schema: SCHEMA, conversation: { store, resolver: edits, depth: 1, maxChars: 200 } } },
      { question: 'revenue please', sessionId: 'edit' },
    );
    expect((failureOf(refused).data as Record<string, unknown>)['code']).toBe('EDIT_NOT_APPLICABLE');
  });

  it('passes the server-level conversation option through the MCP transport', async () => {
    const store = createMemoryConversationStore();
    const provider = sqlProvider();
    const server = createMcpServer({ runner: sqlRunner, ask: { provider, schema: SCHEMA }, conversation: { store } });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'How many orders?', sessionId: 'wire' } },
    });
    const result = response?.result as { content: { text: string }[] };
    expect(JSON.parse(result.content[0]?.text ?? '{}')['turnIndex']).toBe(0);
    expect(await store.load('wire')).toHaveLength(1);

    const bare = createMcpServer({ runner: sqlRunner, ask: { provider, schema: SCHEMA } });
    const refused = await bare.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'How many orders?', sessionId: 'wire' } },
    });
    expect(refused?.error?.data).toMatchObject({ code: 'SESSION_NOT_CONFIGURED' });
  });
});

describe('query_metric sessions', () => {
  const args = { model: MODEL, query: { metrics: ['revenue'] } };

  it('refuses a sessionId with no store and a malformed one', async () => {
    const refused = await runMetric({ runner: sqlRunner }, { ...args, sessionId: 'qm' });
    expect((failureOf(refused).data as Record<string, unknown>)['code']).toBe('SESSION_NOT_CONFIGURED');
    const malformed = await runMetric({ runner: sqlRunner, conversation: { store: createMemoryConversationStore() } }, {
      ...args,
      sessionId: '',
    });
    expect(failureOf(malformed).code).toBe(-32602);
  });

  it('records semantic turns with a scope digest and refuses a different model scope', async () => {
    const store = createMemoryConversationStore();
    const first = await runMetric({ runner: sqlRunner, conversation: { store } }, { ...args, sessionId: 'qm' });
    expect(first['turnIndex']).toBe(0);
    expect(first['rowCount']).toBe(1);
    const turns = await store.load('qm');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.request.language).toBe('semantic');
    expect(turns[0]?.outcome).toEqual({ status: 'ok', columns: ['revenue'], rows: 1 });
    expect(turns[0]?.standalone).toContain('revenue');

    const second = await runMetric({ runner: sqlRunner, conversation: { store } }, { ...args, sessionId: 'qm' });
    expect(second['turnIndex']).toBe(1);
    expect(await store.load('qm')).toHaveLength(2);

    const changed: SemanticModel = {
      ...MODEL,
      tables: MODEL.tables.map((table) =>
        table.name === 'customers'
          ? { ...table, columns: table.columns.map((column) => (column.name === 'segment' ? { ...column, type: 'number' as const } : column)) }
          : table,
      ),
    };
    const refused = await runMetric({ runner: sqlRunner, conversation: { store } }, {
      model: changed,
      query: { metrics: ['revenue'] },
      sessionId: 'qm',
    });
    expect((failureOf(refused).data as Record<string, unknown>)['code']).toBe('SESSION_SCOPE_CHANGED');
    expect(await store.load('qm')).toHaveLength(2);

    const stateless = await runMetric({ runner: sqlRunner, conversation: { store } }, args);
    expect(stateless['turnIndex']).toBeUndefined();
  });
});

describe('graph sessions', () => {
  it('refuses a sessionId with no store and a malformed one', async () => {
    const refused = await graphAsk({ ports: [cypher] }, { question: 'how many cities are there?', sessionId: 'g1' }, 'cypher');
    expect((failureOf(refused).data as Record<string, unknown>)['code']).toBe('SESSION_NOT_CONFIGURED');
    const malformed = await graphAsk(
      { ports: [cypher], conversation: { store: createMemoryConversationStore() } },
      { question: 'how many cities are there?', sessionId: '' },
      'cypher',
    );
    expect(failureOf(malformed).code).toBe(-32602);
    expect(failureOf(malformed).message).toContain('ask_cypher sessionId');
  });

  it('records a cypher turn, rewrites a repeated question with the dialogue card, and refuses an unresolved follow-up', async () => {
    const store = createMemoryConversationStore();
    const provider = graphProvider();
    const context = { ports: [cypher], provider, conversation: { store } };
    const first = await graphAsk(context, { question: 'how many cities are there?', sessionId: 'g1' }, 'cypher');
    expect(first['status']).toBe('OK');
    expect(first['turnIndex']).toBe(0);
    expect(first['resolvedBy']).toBe('standalone');
    const turns = await store.load('g1');
    expect(turns).toHaveLength(1);
    const request = turns[0]?.request;
    expect(request?.language).toBe('cypher');
    expect(request?.language === 'cypher' ? request.statement : '').toContain('MATCH');
    expect(turns[0]?.outcome).toEqual({ status: 'ok', columns: [], rows: 0 });
    expect(turns[0]?.schemaDigest).toMatch(/^sha256-/);

    const second = await graphAsk(context, { question: 'same question', sessionId: 'g1' }, 'cypher');
    expect(second['turnIndex']).toBe(1);
    expect(second['resolvedBy']).toBe('rewrite');
    expect(second['standaloneQuestion']).toBe('how many cities are there?');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.messages.map((message) => message.content).join('\n')).toContain('Resolved dialogue:');
    expect(await store.load('g1')).toHaveLength(2);

    const unresolved = await graphAsk(context, { question: 'and then?', sessionId: 'g1' }, 'cypher');
    expect((failureOf(unresolved).data as Record<string, unknown>)['code']).toBe('UNRESOLVED_FOLLOWUP');
    expect(await store.load('g1')).toHaveLength(2);
  });

  it('records a refused answer and treats an unknown or ambiguous backend scope from the registered ports', async () => {
    const store = createMemoryConversationStore();
    const invalid = graphProvider('not json at all');
    const refused = await graphAsk(
      { ports: [cypher], provider: invalid, conversation: { store } },
      { question: 'how many cities are there?', sessionId: 'bad' },
      'cypher',
    );
    expect(refused['status']).toBe('REJECTED');
    expect(refused['turnIndex']).toBe(0);
    const turns = await store.load('bad');
    expect(turns[0]?.outcome).toEqual({ status: 'refused', code: refused['errorCode'] });

    // Two ports speaking the same language with no backend named: the scope digest covers both.
    const second = { ...cypher, name: 'second' };
    const ambiguous = await graphAsk({ ports: [cypher, second], conversation: { store } }, { question: 'how many cities are there?', sessionId: 'two' }, 'cypher');
    expect(ambiguous['status']).toBe('REJECTED');
    expect(ambiguous['turnIndex']).toBe(0);
  });

  it('refuses an edit resolution and honours a rewrite resolution from a configured resolver', async () => {
    const store = createMemoryConversationStore();
    const provider = graphProvider();
    await graphAsk({ ports: [cypher], provider, conversation: { store } }, { question: 'how many cities are there?', sessionId: 'r1' }, 'cypher');
    const editing: FollowUpResolver = {
      async resolve() {
        return { standalone: 'how many cities are there?', edit: { kind: 'limit', limit: 1 } };
      },
    };
    const refused = await graphAsk(
      { ports: [cypher], provider, conversation: { store, resolver: editing } },
      { question: 'just one', sessionId: 'r1' },
      'cypher',
    );
    expect((failureOf(refused).data as Record<string, unknown>)['code']).toBe('EDIT_NOT_APPLICABLE');

    const empty: FollowUpResolver = {
      async resolve() {
        return { standalone: '   ' };
      },
    };
    const blank = await graphAsk(
      { ports: [cypher], provider, conversation: { store, resolver: empty } },
      { question: 'and then?', sessionId: 'r1' },
      'cypher',
    );
    expect((failureOf(blank).data as Record<string, unknown>)['code']).toBe('UNRESOLVED_FOLLOWUP');

    const rewriting: FollowUpResolver = {
      async resolve(input) {
        return { standalone: `${input.question} over all cities` };
      },
    };
    const rewritten = await graphAsk(
      { ports: [cypher], provider, conversation: { store, resolver: rewriting } },
      { question: 'and then?', sessionId: 'r1' },
      'cypher',
    );
    expect(rewritten['resolvedBy']).toBe('rewrite');
    expect(rewritten['standaloneQuestion']).toBe('and then? over all cities');
    expect(rewritten['turnIndex']).toBe(1);
  });

  it('refuses a changed graph schema scope and keeps the session', async () => {
    const store = createMemoryConversationStore();
    const provider = graphProvider();
    await graphAsk({ ports: [cypher], provider, conversation: { store } }, { question: 'how many cities are there?', sessionId: 'gs' }, 'cypher');
    const changed: GraphDbPort = { ...cypher, schema: { ...cypher.schema, name: 'other' } };
    const refused = await graphAsk(
      { ports: [changed], provider, conversation: { store } },
      { question: 'how many cities are there?', sessionId: 'gs' },
      'cypher',
    );
    expect((failureOf(refused).data as Record<string, unknown>)['code']).toBe('SESSION_SCOPE_CHANGED');
    expect(await store.load('gs')).toHaveLength(1);
  });

  it('keeps sparql sessions under the same fold and server option', async () => {
    const store = createMemoryConversationStore();
    const server = createMcpServer({ runner: sqlRunner, graph: { ports: [sparql] }, conversation: { store } });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_sparql', arguments: { question: 'how many population records are there?', sessionId: 'sp' } },
    });
    const result = response?.result as { content: { text: string }[] };
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
    expect(payload['status']).toBe('OK');
    expect(payload['turnIndex']).toBe(0);
    const turns = await store.load('sp');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.request.language).toBe('sparql');
    expect(turns[0]?.outcome).toEqual({ status: 'ok', columns: [], rows: 0 });

    // A stateless call on the same server leaves the session alone.
    const stateless = await server.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ask_sparql', arguments: { question: 'how many population records are there?' } },
    });
    expect((stateless?.result as { content: { text: string }[] }).content[0]?.text).not.toContain('turnIndex');
    expect(await store.load('sp')).toHaveLength(1);
  });
});
