import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine } from '@agentix-e/nl2charts-core';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';
import { createCypherEngine, createSparqlEngine, cypherSchemaOf, envelopeOf, ontologySchemaOf } from '@agentix-e/nl2charts-node/graph';
import type { GraphDbPort, OntologyDbPort, ValueOwners } from '@agentix-e/nl2charts-spec';
import { GRAPH_RECIPE, shippedGraphOptions } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import { ASK_CYPHER_TOOL, ASK_SPARQL_TOOL, askGraph, createMcpServer, graphToolsFor } from '../src/index.js';
import { graphAskOptionsFor, graphGeneratorOptions } from '../src/graph-tools.js';
import type { GraphToolOptions } from '../src/graph-tools.js';

// Real Kuzu and real Oxigraph behind the tools, and a real SQLite runner for the tools the
// graph side does not use: a fixture that answers from a script would prove the plumbing and
// nothing about whether a generated Cypher statement actually executes.

const FIXTURE = {
  nodes: [
    { id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154 } },
    { id: 'sh', labels: ['City'], props: { name: 'Shanghai', population: 2424 } },
  ],
  edges: [{ from: 'bj', to: 'sh', type: 'NEAR', props: {} }],
};

// The predicate is spelled the way the questions ask for it. It used to be `pop`, and the two
// questions below said "population" — they matched because the generator searched for `pop` inside
// `population`, which is the same rule that read "velocity" as the label `City` (round 288).
const TRIPLES = [
  '<http://ex/bj> <http://ex/population> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<http://ex/sh> <http://ex/population> "2424"^^<http://www.w3.org/2001/XMLSchema#integer> .',
];

let graph: Engine;
let triples: Engine;
let sqlEngine: Engine;
let cypher: GraphDbPort;
let sparql: OntologyDbPort;

beforeAll(async () => {
  graph = await createCypherEngine(FIXTURE);
  cypher = { name: 'kuzu', schema: cypherSchemaOf(FIXTURE), cypher: async (query: string) => envelopeOf(await graph.run(query)) };
  triples = await createSparqlEngine({ data: TRIPLES });
  sparql = {
    name: 'oxigraph',
    schema: ontologySchemaOf(['http://ex/population'], 'geo'),
    sparql: async (query: string) => envelopeOf(await triples.run(query)),
  };
  sqlEngine = await createSqliteEngine({ path: ':memory:', readOnly: false });
});

afterAll(async () => {
  await graph.close();
  await triples.close();
  await sqlEngine.close();
});

function server(
  options: { ports?: readonly (GraphDbPort | OntologyDbPort)[]; graph?: Partial<GraphToolOptions> } = {},
) {
  const graph =
    options.ports === undefined && options.graph === undefined
      ? undefined
      : { ports: options.ports ?? [], ...(options.graph ?? {}) };
  return createMcpServer({
    runner: createRunner({ engine: sqlEngine }),
    ...(graph === undefined ? {} : { graph }),
  });
}

async function call(target: ReturnType<typeof server>, name: string, args: Record<string, unknown>) {
  const response = await target.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const result = response?.result as { content: { text: string }[]; isError?: boolean } | undefined;
  return { response, result, payload: result === undefined ? undefined : JSON.parse(result.content[0]?.text ?? '{}') };
}

describe('graphToolsFor — a tool is listed only when it can run', () => {
  it('lists the SPARQL tool only, for an ontology port', () => {
    expect(graphToolsFor([sparql]).map((tool) => tool.name)).toEqual(['ask_sparql']);
  });

  it('lists the Cypher tool only, for a graph port', () => {
    expect(graphToolsFor([cypher]).map((tool) => tool.name)).toEqual(['ask_cypher']);
  });

  it('lists both, in a stable order, when both languages are registered', () => {
    expect(graphToolsFor([cypher, sparql]).map((tool) => tool.name)).toEqual(['ask_sparql', 'ask_cypher']);
  });

  it('lists nothing for a deployment with no ports', () => {
    expect(graphToolsFor([])).toEqual([]);
  });

  it('describes each tool without naming a backend', () => {
    for (const tool of [ASK_SPARQL_TOOL, ASK_CYPHER_TOOL]) {
      expect(tool.description).not.toMatch(/oxigraph|kuzu|neo4j/i);
      expect(tool.inputSchema['required']).toEqual(['question']);
    }
  });
});

describe('toolsFor — the list is derived from the same options the dispatcher reads', () => {
  it('adds no graph tool when no backend is registered', () => {
    expect(server().tools.map((tool) => tool.name)).toEqual(['run_sql', 'engine_info', 'query_metric', 'explain_metric', 'describe_model']);
  });

  it('adds both graph tools after the SQL tools when both languages are registered', () => {
    expect(server({ ports: [cypher, sparql] }).tools.map((tool) => tool.name)).toEqual([
      'run_sql',
      'engine_info',
      'query_metric',
      'explain_metric',
      'describe_model',
      'ask_sparql',
      'ask_cypher',
    ]);
  });
});

describe('ask_cypher — a question in, an answered query out', () => {
  it('answers a count over a real graph', async () => {
    const { result, payload } = await call(server({ ports: [cypher] }), 'ask_cypher', {
      question: 'how many cities are there?',
    });
    expect(result?.isError).toBe(false);
    expect(payload.status).toBe('OK');
    expect(payload.kind).toBe('SCALAR');
    expect(payload.text).toBe('The answer is 2.');
    expect(payload.query).toContain('MATCH (n:`City`)');
    expect(payload.backend).toBe('kuzu');
    expect(payload.evidence.intent).toBe('COUNT_CLASS');
    expect(payload.evidence.classifyRule).toBe('scalar-cell');
  });

  it('answers a series with two real rows', async () => {
    const { payload } = await call(server({ ports: [cypher] }), 'ask_cypher', {
      question: 'show each city population',
    });
    expect(payload.kind).toBe('SERIES');
    expect(payload.text).toBe('Chart of 2 points across category and value.');
    expect(payload.evidence.rowCount).toBe(2);
  });

  it('answers a boolean relationship question as a boolean, not as a scalar', async () => {
    const { payload } = await call(server({ ports: [cypher] }), 'ask_cypher', {
      question: 'is there a near relationship between cities?',
    });
    expect(payload.kind).toBe('BOOLEAN');
    expect(payload.text).toBe('The answer is yes.');
    expect(payload.evidence.kindFromObservation).toBe('BOOLEAN');
  });

  it('returns a refusal as content rather than as a broken call', async () => {
    const { result, payload } = await call(server({ ports: [cypher] }), 'ask_cypher', { question: 'tell me a joke' });
    expect(result?.isError).toBe(false);
    expect(payload.status).toBe('REJECTED');
    expect(payload.errorCode).toBe('NL2C_E_UNSUPPORTED_QUESTION');
    expect(payload.query).toBeUndefined();
  });

  it('refuses an empty result with its own code', async () => {
    const emptyCypher: GraphDbPort = { ...cypher, name: 'kuzu-empty', cypher: async () => ({ form: 'rows', columns: ['a', 'b'], rows: [] }) };
    const { payload } = await call(server({ ports: [emptyCypher] }), 'ask_cypher', { question: 'show each city population' });
    expect(payload.status).toBe('REJECTED');
    expect(payload.errorCode).toBe('NL2C_E_EMPTY_RESULT');
    expect(payload.kind).toBe('EMPTY');
  });

  it('reports an engine failure as a named code inside the content', async () => {
    const broken: GraphDbPort = { ...cypher, cypher: async () => Promise.reject(new Error('bolt closed')) };
    const { payload } = await call(server({ ports: [broken] }), 'ask_cypher', { question: 'how many cities are there?' });
    expect(payload.status).toBe('REJECTED');
    expect(payload.errorCode).toBe('NL2C_E_ENGINE_FAILED');
    expect(payload.text).toContain('bolt closed');
  });

  it('routes by name when two backends speak the same language', async () => {
    const second: GraphDbPort = { ...cypher, name: 'kuzu-2' };
    const { payload } = await call(server({ ports: [cypher, second] }), 'ask_cypher', {
      question: 'how many cities are there?',
      backend: 'kuzu-2',
    });
    expect(payload.backend).toBe('kuzu-2');
  });

  it('refuses an ambiguous call with two backends and no name', async () => {
    const second: GraphDbPort = { ...cypher, name: 'kuzu-2' };
    const { payload } = await call(server({ ports: [cypher, second] }), 'ask_cypher', {
      question: 'how many cities are there?',
    });
    expect(payload.errorCode).toBe('NL2C_E_INVALID_INPUT');
  });

  it('rejects a call with no question at the argument boundary', async () => {
    const { response } = await call(server({ ports: [cypher] }), 'ask_cypher', {});
    expect(response?.error?.code).toBe(-32602);
    expect(response?.error?.message).toContain('needs a question');
  });

  it('rejects a blank question too', async () => {
    const { response } = await call(server({ ports: [cypher] }), 'ask_cypher', { question: '   ' });
    expect(response?.error?.code).toBe(-32602);
  });

  it('reports a missing graph backend to a client that calls the tool unlisted', async () => {
    const { response } = await call(server(), 'ask_cypher', { question: 'how many cities?' });
    expect(response?.error?.code).toBe(-32602);
    expect(response?.error?.message).toContain('registered graph backend');
  });
});

describe('ask_sparql — the same pipeline over an ontology', () => {
  it('answers a count through Oxigraph', async () => {
    const { payload } = await call(server({ ports: [sparql] }), 'ask_sparql', {
      question: 'how many population records are there?',
    });
    expect(payload.status).toBe('OK');
    expect(payload.kind).toBe('SCALAR');
    expect(payload.text).toBe('The answer is 2.');
    expect(payload.query).toContain('COUNT');
    expect(payload.query).toContain('http://ex/pop');
  });

  it('answers an ASK as a boolean', async () => {
    const { payload } = await call(server({ ports: [sparql] }), 'ask_sparql', { question: 'is there any population data?' });
    expect(payload.kind).toBe('BOOLEAN');
    expect(payload.text).toBe('The answer is yes.');
    expect(payload.evidence.classifyRule).toBe('boolean-cell');
  });

  it('refuses a question the ontology cannot place', async () => {
    const { payload } = await call(server({ ports: [sparql] }), 'ask_sparql', { question: 'describe the dragons' });
    expect(payload.status).toBe('REJECTED');
    expect(payload.errorCode).toBe('NL2C_E_UNSUPPORTED_QUESTION');
  });

  it('reports the absence of a SPARQL backend rather than the absence of a question', async () => {
    const { response } = await call(server({ ports: [cypher] }), 'ask_sparql', { question: 'how many?' });
    expect(response?.error?.code).toBe(-32602);
    expect(response?.error?.message).toContain('no sparql backend');
  });
});

describe('askGraph — the handler on its own', () => {
  it('passes the row cap through to the pipeline', async () => {
    const payload = (await askGraph({ ports: [cypher], maxRows: 1 }, { question: 'show each city population' }, 'cypher')) as Record<string, unknown>;
    expect(payload['text']).toBe('Chart of 1 point across category and value.');
    expect((payload['evidence'] as { truncated: boolean }).truncated).toBe(true);
  });

  it('draws an image when the host injected a renderer', async () => {
    const payload = (await askGraph(
      { ports: [cypher], render: { render: (kind) => `<svg data-kind="${kind}"/>` } },
      { question: 'show each city population' },
      'cypher',
    )) as Record<string, unknown>;
    expect(payload['image']).toBe('<svg data-kind="SERIES"/>');
  });
});

// The generator writes the query; the fixture wrote the tables. Nothing checked that the two agreed
// on how a name is spelled, so round 289 could quote only one of them and stay green — the query
// would name `City` and the table would be `City`, until a caller's word was `Order` or `order`.
describe('identifiers — the generator and the fixture name things the same way', () => {
  const KEYWORD_FIXTURE = {
    nodes: [{ id: 'so-1', labels: ['Order'], props: { name: 'first', order: 7 } }],
    edges: [],
  };

  it('answers a question about a schema whose label and property are grammar keywords', async () => {
    const engine = await createCypherEngine(KEYWORD_FIXTURE);
    try {
      const port: GraphDbPort = {
        name: 'kuzu',
        schema: cypherSchemaOf(KEYWORD_FIXTURE),
        cypher: async (query: string) => envelopeOf(await engine.run(query)),
      };
      const { result, payload } = await call(server({ ports: [port] }), 'ask_cypher', {
        question: 'what is the total order?',
      });
      expect(result?.isError).toBe(false);
      expect(payload.status).toBe('OK');
      expect(payload.text).toBe('The answer is 7.');
      expect(payload.evidence.intent).toBe('SUM_PROPERTY');
    } finally {
      await engine.close();
    }
  });

  it('answers a question about a schema whose non-numeric property is called label', async () => {
    // The catch-all derives a column called `label`; a schema with a property of that name made the
    // projection name two columns `label`, and Kuzu refused it as a binder error on every call.
    const labelled = { nodes: [{ id: 'bj', labels: ['City'], props: { label: 'capital', population: 2154 } }], edges: [] };
    const engine = await createCypherEngine(labelled);
    try {
      const port: GraphDbPort = {
        name: 'kuzu',
        schema: cypherSchemaOf(labelled),
        cypher: async (query: string) => envelopeOf(await engine.run(query)),
      };
      const { payload } = await call(server({ ports: [port] }), 'ask_cypher', { question: 'city facts' });
      expect(payload.status).toBe('OK');
      expect(payload.kind).toBe('TABLE');
      expect(payload.text).toBe('Table of 1 row and 3 columns: label_1, label, population.');
    } finally {
      await engine.close();
    }
  });
});


describe('the shipped graph recipe reaches the MCP tools', () => {
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-1',
    async complete(): Promise<LlmResponse> {
      return { text: '{"query":"MATCH (c:City) RETURN count(c)","kind":"SCALAR"}', model: 'scripted-1' };
    },
  };

  it('builds the generator from the shipped recipe switches plus the caller-held values', () => {
    const options = graphGeneratorOptions({ ports: [cypher], provider });
    if (options === undefined) throw new Error('a provider must produce generator options');
    const shipped = shippedGraphOptions();
    const switches = Object.keys(shipped)
      .filter((key) => key !== 'emptyRetry' && key !== 'arrowProbe')
      .sort();
    expect(Object.keys(options).sort()).toEqual([...switches, 'provider'].sort());
    for (const key of switches) {
      expect(options[key as keyof typeof options], `the shipped switch ${key}`).toBe(
        GRAPH_RECIPE[key as keyof typeof GRAPH_RECIPE],
      );
    }
    expect(options.provider).toBe(provider);
    // The asker's two switches are not generator options and are not smuggled into the generator.
    expect(options).not.toHaveProperty('emptyRetry');
    expect(options).not.toHaveProperty('arrowProbe');
  });

  it('passes the recipe asker switches to createGraphAsk when a model is configured', () => {
    const options = graphAskOptionsFor({ ports: [cypher], provider }, [cypher]);
    expect(options.delegate).toBeDefined();
    expect(options.strategy).toBe('llm-first');
    expect(options.emptyRetry).toBe(GRAPH_RECIPE.emptyRetry);
    expect(options.arrowProbe).toBe(GRAPH_RECIPE.arrowProbe);
  });

  it('leaves a model-free deployment on the rule table, with no recipe turn or probe', () => {
    expect(graphGeneratorOptions({ ports: [cypher] })).toBeUndefined();
    const options = graphAskOptionsFor({ ports: [cypher], maxRows: 5 }, [cypher]);
    expect(options.delegate).toBeUndefined();
    expect(options.strategy).toBeUndefined();
    expect(options.emptyRetry).toBeUndefined();
    expect(options.arrowProbe).toBeUndefined();
    expect(options.maxRows).toBe(5);
  });

  it('forwards the caller-held example source, note, store index and sampling knobs', () => {
    const exemplars = () => [{ question: 'how many cities?', query: 'MATCH (c:City) RETURN count(c)' }];
    const owners: ValueOwners = { at: new Map(), spelled: new Map(), capped: new Set() };
    const valueOwners = async () => owners;
    const options = graphGeneratorOptions({
      ports: [cypher],
      provider,
      exemplars,
      exemplarNote: 'Examples are renamed to cross schemas.',
      valueOwners,
      maxTokens: 512,
      temperature: 0,
    });
    expect(options?.exemplars).toBe(exemplars);
    expect(options?.exemplarNote).toBe('Examples are renamed to cross schemas.');
    expect(options?.valueOwners).toBe(valueOwners);
    expect(options?.maxTokens).toBe(512);
    expect(options?.temperature).toBe(0);
  });

  it('answers from the configured model and lets the recipe arrow probe reverse an empty result', async () => {
    const requests: LlmRequest[] = [];
    const scripted: LlmProvider = {
      id: 'scripted',
      model: 'scripted-1',
      async complete(request: LlmRequest): Promise<LlmResponse> {
        requests.push(request);
        return {
          text: JSON.stringify({
            query: "MATCH (a:City)-[:NEAR]->(b:City) WHERE a.name = 'Shanghai' RETURN b.name AS name",
            kind: 'SCALAR',
          }),
          model: 'scripted-1',
        };
      },
    };
    const { result, payload } = await call(server({ ports: [cypher], graph: { provider: scripted } }), 'ask_cypher', {
      question: 'which city does Shanghai point to?',
    });
    expect(result?.isError).toBe(false);
    expect(payload.status).toBe('OK');
    expect(payload.text).toBe('The answer is Beijing.');
    expect(payload.query).toContain('<-');
    expect(payload.evidence.rewrites).toContain('arrow-probe');
    // The probe recovered the answer before the empty-result turn could spend a second call.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages[0]?.content).toContain('CREATE NODE TABLE');
  });

  it('shows the caller examples and their cross-schema note in the prompt', async () => {
    const requests: LlmRequest[] = [];
    const scripted: LlmProvider = {
      id: 'scripted',
      model: 'scripted-1',
      async complete(request: LlmRequest): Promise<LlmResponse> {
        requests.push(request);
        return { text: JSON.stringify({ query: 'MATCH (c:City) RETURN count(c) AS n', kind: 'SCALAR' }), model: 'scripted-1' };
      },
    };
    const server_ = server({
      ports: [cypher],
      graph: {
        provider: scripted,
        exemplars: () => [
          { question: 'which city is the oldest by name?', query: 'MATCH (x:Place) RETURN x.title ORDER BY x.founded LIMIT 1' },
        ],
        exemplarNote: 'Examples below are masked and come from other schemas.',
      },
    });
    const { payload } = await call(server_, 'ask_cypher', { question: 'how many cities are there?' });
    expect(payload.status).toBe('OK');
    const system = requests[0]?.messages[0]?.content ?? '';
    expect(system).toContain('which city is the oldest by name?');
    expect(system).toContain('x.title');
    expect(system).toContain('Examples below are masked and come from other schemas.');
  });
});
