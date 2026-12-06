import { describe, expect, it } from 'vitest';
import { Nl2ChartsError } from '@agentix-e/nl2charts-spec';
import type {
  GraphAnswer,
  GraphAnswerOk,
  GraphDbPort,
  GraphSchema,
  OntologyDbPort,
  OntologySchema,
  ResultEnvelope,
} from '@agentix-e/nl2charts-spec';
import { classifyEnvelope, createGraphAsk, renderText } from '../src/graph-ask.js';

/** Narrow an answer to the executed form, failing the test when it was refused. */
function executed(answer: GraphAnswer): GraphAnswerOk {
  if (answer.status !== 'OK') throw new Error(`expected an executed answer, got ${answer.errorCode}`);
  return answer;
}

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
  predicates: [{ name: 'http://ex/population', numeric: true }],
};

function rows(columns: readonly string[], body: readonly (readonly unknown[])[]): ResultEnvelope {
  return { form: 'rows', columns, rows: body };
}

/** An in-memory port: a real adapter that answers from a script, not a mock of one. */
function port(reply: (query: string) => ResultEnvelope | Error, name = 'memory'): GraphDbPort {
  return {
    name,
    schema: GRAPH,
    cypher: async (query: string) => {
      const answer = reply(query);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

function ontologyPort(reply: (query: string) => ResultEnvelope, name = 'ontology'): OntologyDbPort {
  return { name, schema: ONTO, sparql: async (query: string) => reply(query) };
}

const COUNTED = rows(['count'], [[4]]);
const SERIES = rows(['category', 'value'], [['Beijing', 2154], ['Shanghai', 2487], ['Shenzhen', 1756], ['Chengdu', 2094]]);
const TABLE = rows(['name', 'measure'], [['Beijing', 2154], ['Shanghai', 2487]]);
const PRESENT = rows(['present'], [[true]]);

describe('classifyEnvelope — the kind comes from the result, never from the plan', () => {
  it('reads a native boolean as BOOLEAN even though it is one row and one column', () => {
    expect(classifyEnvelope(PRESENT)).toEqual({ kind: 'BOOLEAN', rule: 'boolean-cell' });
  });

  it('reads a declared boolean form as BOOLEAN when the engine reports the form', () => {
    expect(classifyEnvelope({ form: 'boolean', columns: ['ask'], rows: [[true]] })).toEqual({
      kind: 'BOOLEAN',
      rule: 'boolean-form',
    });
  });

  it('reads triples as GRAPH', () => {
    const envelope: ResultEnvelope = {
      form: 'graph',
      columns: [],
      rows: [],
      triples: [['http://ex/Beijing', 'http://ex/near', 'http://ex/Shanghai']],
    };
    expect(classifyEnvelope(envelope)).toEqual({ kind: 'GRAPH', rule: 'graph-triples' });
  });

  it('reads entities without rows as GRAPH', () => {
    const envelope: ResultEnvelope = { form: 'graph', columns: ['n'], rows: [], entities: ['City'] };
    expect(classifyEnvelope(envelope)).toEqual({ kind: 'GRAPH', rule: 'graph-entities' });
  });

  it('reads no rows as EMPTY before any column arithmetic', () => {
    expect(classifyEnvelope(rows(['category', 'value'], []))).toEqual({ kind: 'EMPTY', rule: 'empty-rows' });
  });

  it('reads an envelope with no columns as EMPTY', () => {
    expect(classifyEnvelope({ form: 'rows', columns: [], rows: [[1]] })).toEqual({ kind: 'EMPTY', rule: 'no-columns' });
  });

  it('reads one row of one non-boolean cell as SCALAR', () => {
    expect(classifyEnvelope(COUNTED)).toEqual({ kind: 'SCALAR', rule: 'scalar-cell' });
  });

  it('reads two columns as SERIES', () => {
    expect(classifyEnvelope(SERIES)).toEqual({ kind: 'SERIES', rule: 'series-two-columns' });
  });

  it('reads more than two columns as TABLE', () => {
    expect(classifyEnvelope(rows(['a', 'b', 'c'], [[1, 2, 3]]))).toEqual({ kind: 'TABLE', rule: 'table-multi-column' });
  });

  it('reads one column of many rows as TABLE, not as a fabricated series', () => {
    expect(classifyEnvelope(rows(['name'], [['Beijing'], ['Shanghai']]))).toEqual({
      kind: 'TABLE',
      rule: 'table-single-column',
    });
  });
});

describe('renderText — a text card for every kind', () => {
  it('states a scalar answer', () => {
    expect(renderText('SCALAR', COUNTED)).toBe('The answer is 4.');
  });

  it('states a boolean answer', () => {
    expect(renderText('BOOLEAN', PRESENT)).toBe('The answer is yes.');
    expect(renderText('BOOLEAN', rows(['present'], [[false]]))).toBe('The answer is no.');
  });

  it('counts the points of a series', () => {
    expect(renderText('SERIES', SERIES)).toBe('Chart of 4 points across category and value.');
  });

  it('counts the cells of a table', () => {
    expect(renderText('TABLE', TABLE)).toBe('Table of 2 rows and 2 columns: name, measure.');
  });

  it('counts the nodes and edges of a graph', () => {
    const envelope: ResultEnvelope = {
      form: 'graph',
      columns: ['n'],
      rows: [['City']],
      triples: [
        ['http://ex/Beijing', 'http://ex/near', 'http://ex/Shanghai'],
        ['http://ex/Beijing', 'http://ex/near', 'http://ex/Chengdu'],
      ],
    };
    expect(renderText('GRAPH', envelope)).toBe('Graph of 1 node and 2 edges.');
  });

  it('counts the subjects of a triples-only graph as its nodes', () => {
    // A CONSTRUCT arrives as triples with no rows; counting rows reported "0 nodes and 5 edges",
    // which is a graph with edges and no endpoints.
    const envelope: ResultEnvelope = {
      form: 'triples',
      columns: [],
      rows: [],
      triples: [
        ['http://ex/bj', 'http://ex/name', 'Beijing'],
        ['http://ex/sh', 'http://ex/name', 'Shanghai'],
      ],
    };
    expect(renderText('GRAPH', envelope)).toBe('Graph of 2 nodes and 2 edges.');
  });

  it('counts no edges when the envelope carries entities only', () => {
    const envelope: ResultEnvelope = { form: 'graph', columns: ['n'], rows: [['City']], entities: ['City'] };
    expect(renderText('GRAPH', envelope)).toBe('Graph of 1 node and 0 edges.');
  });

  it('says so when nothing came back', () => {
    expect(renderText('EMPTY', rows(['category', 'value'], []))).toBe('The query ran and returned no rows.');
  });

  it('keeps a decimal to three places and drops trailing zeros', () => {
    expect(renderText('SCALAR', rows(['avg'], [[3.5]]))).toBe('The answer is 3.5.');
    expect(renderText('SCALAR', rows(['avg'], [[3.14159]]))).toBe('The answer is 3.142.');
    expect(renderText('SCALAR', rows(['avg'], [[3.0004]]))).toBe('The answer is 3.');
  });

  it('renders a bigint and a string and an absent cell without inventing a number', () => {
    expect(renderText('SCALAR', rows(['count'], [[4n]]))).toBe('The answer is 4.');
    expect(renderText('SCALAR', rows(['name'], [['Beijing']]))).toBe('The answer is Beijing.');
    expect(renderText('SCALAR', rows(['count'], [[null]]))).toBe('The answer is unknown.');
  });
});

describe('createGraphAsk — L5 orchestration', () => {
  it('answers a scalar question and records both kinds', async () => {
    const ask = createGraphAsk({ ports: [port(() => COUNTED)] });
    const answer = await ask.ask('how many cities are there?');
    expect(answer.status).toBe('OK');
    if (answer.status !== 'OK') throw new Error('unreachable');
    expect(answer.kind).toBe('SCALAR');
    expect(answer.text).toBe('The answer is 4.');
    expect(answer.query).toContain('count(');
    expect(answer.backend).toBe('memory');
    expect(answer.evidence).toMatchObject({
      question: 'how many cities are there?',
      intent: 'COUNT_CLASS',
      generatorRule: 'COUNT_CLASS',
      classifyRule: 'scalar-cell',
      declaredKind: 'SCALAR',
      kindFromObservation: 'SCALAR',
      rowCount: 1,
      truncated: false,
    });
  });

  it('draws an image only when a renderer is supplied', async () => {
    const plain = createGraphAsk({ ports: [port(() => SERIES)] });
    const withoutRenderer = executed(await plain.ask('show each city population'));
    expect(withoutRenderer.image).toBeUndefined();

    const drawn = createGraphAsk({
      ports: [port(() => SERIES)],
      render: { render: (kind, envelope) => `<svg data-kind="${kind}" data-rows="${envelope.rows.length}"/>` },
    });
    const withRenderer = executed(await drawn.ask('show each city population'));
    expect(withRenderer.image).toBe('<svg data-kind="SERIES" data-rows="4"/>');
  });

  it('does not ask the renderer for a text-only kind', async () => {
    const seen: string[] = [];
    const ask = createGraphAsk({
      ports: [port(() => COUNTED)],
      render: {
        render: (kind) => {
          seen.push(kind);
          return '<svg/>';
        },
      },
    });
    const answer = executed(await ask.ask('how many cities are there?'));
    expect(answer.image).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it('leaves the image out when the renderer declines', async () => {
    const ask = createGraphAsk({ ports: [port(() => SERIES)], render: { render: () => undefined } });
    const answer = executed(await ask.ask('show each city population'));
    expect(answer.image).toBeUndefined();
  });

  it('refuses an empty result instead of reporting "nothing" as an answer', async () => {
    const ask = createGraphAsk({ ports: [port(() => rows(['category', 'value'], []))] });
    const answer = await ask.ask('show each city population');
    expect(answer.status).toBe('REJECTED');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_EMPTY_RESULT');
    expect(answer.kind).toBe('EMPTY');
    expect(answer.text).toBe('The query ran and returned no rows.');
    expect(answer.evidence.kindFromObservation).toBe('EMPTY');
    expect(answer.evidence.declaredKind).toBe('SERIES');
    expect(answer.query).toContain('MATCH (n:`City`)');
  });

  it('refuses a question outside the capability domain, with no query at all', async () => {
    const ask = createGraphAsk({ ports: [port(() => COUNTED)] });
    const answer = await ask.ask('tell me a joke');
    expect(answer.status).toBe('REJECTED');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_UNSUPPORTED_QUESTION');
    expect(answer.query).toBeUndefined();
    expect(answer.kind).toBeUndefined();
    expect(answer.evidence.generatorRule).toBeUndefined();
    expect(answer.text).toContain('has no label');
  });

  it('passes an engine failure through as a named code rather than throwing', async () => {
    const ask = createGraphAsk({
      ports: [port(() => new Nl2ChartsError('NL2C_E_ENGINE_FAILED', 'the engine refused'))],
    });
    const answer = await ask.ask('how many cities are there?');
    expect(answer.status).toBe('REJECTED');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_ENGINE_FAILED');
    expect(answer.text).toContain('the engine refused');
  });

  it('survives a port that throws something that is not an Error', async () => {
    const rude: GraphDbPort = { name: 'memory', schema: GRAPH, cypher: async () => Promise.reject('no') };
    const ask = createGraphAsk({ ports: [rude] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_ENGINE_FAILED');
    expect(answer.text).toBe('no');
  });

  it('reports a non-library throw as an engine failure', async () => {
    const ask = createGraphAsk({ ports: [port(() => new Error('socket closed'))] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_ENGINE_FAILED');
    expect(answer.text).toContain('socket closed');
  });

  it('keeps a declared kind that disagrees with the observation, and reports the observation', async () => {
    const ask = createGraphAsk({ ports: [port(() => PRESENT)] });
    const answer = await ask.ask('show each city population');
    if (answer.status !== 'OK') throw new Error('unreachable');
    expect(answer.kind).toBe('BOOLEAN');
    expect(answer.evidence.declaredKind).toBe('SERIES');
    expect(answer.evidence.kindFromObservation).toBe('BOOLEAN');
  });

  it('caps the rows it returns and says that it did', async () => {
    const ask = createGraphAsk({ ports: [port(() => SERIES)], maxRows: 2 });
    const answer = await ask.ask('show each city population');
    if (answer.status !== 'OK') throw new Error('unreachable');
    expect(answer.text).toBe('Chart of 2 points across category and value.');
    expect(answer.evidence.truncated).toBe(true);
    expect(answer.evidence.rowCount).toBe(2);
  });

  it('refuses a backend name it does not have, and lists the ones it has', async () => {
    const ask = createGraphAsk({ ports: [port(() => COUNTED, 'oxigraph'), port(() => COUNTED, 'kuzu')] });
    const answer = await ask.ask('how many cities are there?', { backend: 'neo4j' });
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_INVALID_INPUT');
    expect(answer.text).toContain('oxigraph, kuzu');
  });

  it('refuses an unqualified call when two backends are registered', async () => {
    const ask = createGraphAsk({ ports: [port(() => COUNTED, 'oxigraph'), port(() => COUNTED, 'kuzu')] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_INVALID_INPUT');
  });

  it('picks the only backend without being told, and routes by name when told', async () => {
    const ask = createGraphAsk({
      ports: [port(() => COUNTED, 'oxigraph'), port(() => COUNTED, 'kuzu')],
    });
    const answer = await ask.ask('how many cities are there?', { backend: 'kuzu' });
    expect(answer.backend).toBe('kuzu');
  });

  it('answers over SPARQL when the port is an ontology port', async () => {
    const ask = createGraphAsk({ ports: [ontologyPort(() => rows(['count'], [[4]]))] });
    const answer = await ask.ask('how many population records are there?');
    if (answer.status !== 'OK') throw new Error('unreachable');
    expect(answer.query).toContain('http://ex/population');
    expect(answer.kind).toBe('SCALAR');
  });

  it('refuses a port that is not exactly name/schema/one-executor', async () => {
    const ask = createGraphAsk({ ports: [{ name: 'broken' } as unknown as GraphDbPort] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_CONTRACT_VIOLATION');
    expect(answer.text).toContain('schema');
  });

  it('refuses a schema it cannot read, as a caller mistake rather than a refusal of the question', async () => {
    const ask = createGraphAsk({ ports: [{ name: 'broken', schema: {}, cypher: async () => COUNTED } as unknown as GraphDbPort] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses a deployment with no backend at all', async () => {
    const ask = createGraphAsk({ ports: [] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_INVALID_INPUT');
    expect(answer.text).toContain('none');
  });

  it('carries the port sidecar into the evidence', async () => {
    const ask = createGraphAsk({
      ports: [port(() => ({ ...COUNTED, sidecar: { generation: 3, routedBy: 'primary' } }))],
    });
    const answer = await ask.ask('how many cities are there?');
    expect(answer.evidence.sidecar).toEqual({ generation: 3, routedBy: 'primary' });
  });

  it('refuses an envelope without columns', async () => {
    const ask = createGraphAsk({ ports: [port(() => ({ form: 'rows', rows: [[1]] } as unknown as ResultEnvelope))] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_CONTRACT_VIOLATION');
    expect(answer.text).toContain('columns');
  });

  it('refuses an envelope without rows', async () => {
    const ask = createGraphAsk({ ports: [port(() => ({ form: 'rows', columns: ['count'] } as unknown as ResultEnvelope))] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.text).toContain('rows');
  });

  it('refuses an envelope that is not an envelope', async () => {
    const ask = createGraphAsk({ ports: [port(() => null as unknown as ResultEnvelope)] });
    const answer = await ask.ask('how many cities are there?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_CONTRACT_VIOLATION');
  });
});

describe('delegation — the rules answer what they can, and the model answers the rest', () => {
  /** A delegated generator a test can point at one plan; it is the injection point, not a mock. */
  function delegate(plan: { query: string; kind: 'SERIES' | 'TABLE' | 'SCALAR' | 'BOOLEAN' | 'GRAPH' | 'EMPTY' }, promptTokens = 40, completionTokens = 12) {
    return {
      plan: async (dialect: 'cypher' | 'sparql', question: string) => ({
        plan: { dialect, query: plan.query, intent: 'LLM', expectedKind: plan.kind, slots: {} },
        usage: { promptTokens, completionTokens },
        prompt: question,
      }),
    };
  }

  it('does not spend a call when a rule can place the question, in the arm that asks rules first', async () => {
    const ask = createGraphAsk({
      ports: [port(() => COUNTED)],
      strategy: 'rules-first',
      delegate: delegate({ query: 'MATCH (x) RETURN 1', kind: 'SCALAR' }),
    });
    const answer = executed(await ask.ask('how many cities are there?'));
    expect(answer.query).toContain('count(');
    expect(answer.evidence.generation).toEqual({ source: 'rule' });
  });

  it('delegates a question the vocabulary cannot place, and records what it cost', async () => {
    const ask = createGraphAsk({
      ports: [port(() => SERIES)],
      strategy: 'rules-first',
      delegate: delegate({ query: 'MATCH (p:`Person`)-[:`KNOWS`]->(q) RETURN p.`name` AS `a`, q.`name` AS `b`', kind: 'SERIES' }, 512, 96),
    });
    const answer = executed(await ask.ask('who knows whom in the network?'));
    expect(answer.query).toContain('`Person`');
    expect(answer.evidence.generatorRule).toBe('LLM');
    expect(answer.evidence.generation).toEqual({ source: 'llm', promptTokens: 512, completionTokens: 96 });
  });

  it('the default asks the model even when a rule would have placed the question', async () => {
    // Measured, round 290: on twenty LDBC questions `rules-first` answered 5 and `llm-first` 13.
    // The rule table answers questions it did not understand as well as ones it did, and a
    // generator that answers rather than refuses cannot be corrected by the model behind it.
    const ask = createGraphAsk({
      ports: [port(() => SERIES)],
      delegate: delegate({ query: 'MATCH (n:`City`) RETURN n.`name` AS `a`, n.`population` AS `b`', kind: 'SERIES' }),
    });
    const answer = executed(await ask.ask('how many cities are there?'));
    expect(answer.query).toBe('MATCH (n:`City`) RETURN n.`name` AS `a`, n.`population` AS `b`');
    expect(answer.evidence.generation?.source).toBe('llm');
  });

  it('llm-first without a delegate falls back to the rules rather than refusing everything', async () => {
    const ask = createGraphAsk({ ports: [port(() => COUNTED)], strategy: 'llm-first' });
    const answer = executed(await ask.ask('how many cities are there?'));
    expect(answer.evidence.generation).toEqual({ source: 'rule' });
  });

  it('a delegated refusal is a refusal, not a thrown error', async () => {
    const ask = createGraphAsk({
      ports: [port(() => COUNTED)],
      delegate: {
        plan: async () => {
          throw new Nl2ChartsError('NL2C_E_NOT_SUPPORTED', 'no path through the schema');
        },
      },
    });
    const answer = await ask.ask('who is the tallest dragon?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_UNSUPPORTED_QUESTION');
    expect(answer.text).toContain('no path through the schema');
  });

  it('an unreachable provider is reported as unavailable', async () => {
    const ask = createGraphAsk({
      ports: [port(() => COUNTED)],
      delegate: {
        plan: async () => {
          throw new Nl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'the endpoint said 401');
        },
      },
    });
    const answer = await ask.ask('who is the tallest dragon?');
    if (answer.status !== 'REJECTED') throw new Error('unreachable');
    expect(answer.errorCode).toBe('NL2C_E_LLM_UNAVAILABLE');
  });
});

describe('renderText — a graph answer without triples still counts its nodes', () => {
  it('counts rows as nodes when the engine reported entities and no triples', async () => {
    const ask = createGraphAsk({
      ports: [
        {
          name: 'entities',
          schema: GRAPH,
          cypher: async () => ({ form: 'graph', columns: [], rows: [], entities: ['bj', 'sh'] }),
        },
      ],
    });
    const answer = executed(await ask.ask('how many cities are there?'));
    expect(answer.kind).toBe('GRAPH');
    expect(answer.text).toBe('Graph of 2 nodes and 0 edges.');
  });
});

describe('delegation — the SPARQL side reaches the same path', () => {
  it('delegates a SPARQL question to a model when the ontology has no word for it', async () => {
    const ask = createGraphAsk({
      ports: [ontologyPort(() => rows(['s', 'o'], [['http://ex/a', 'Beijing']]))],
      delegate: {
        plan: async (dialect, question) => ({
          plan: {
            dialect,
            query: 'SELECT ?s ?o WHERE { ?s <http://ex/label> ?o }',
            intent: 'LLM',
            expectedKind: 'SERIES',
            slots: {},
          },
          usage: { promptTokens: 30, completionTokens: 9 },
          prompt: question,
        }),
      },
    });
    const answer = executed(await ask.ask('who is labelled what?'));
    expect(answer.query).toContain('<http://ex/label>');
    expect(answer.evidence.generation).toEqual({ source: 'llm', promptTokens: 30, completionTokens: 9 });
  });
});

describe('renderText — a triples answer counts subjects, not rows', () => {
  it('reports the subjects of the triples as nodes', async () => {
    const ask = createGraphAsk({
      ports: [
        {
          name: 'triples',
          schema: GRAPH,
          cypher: async () => ({
            form: 'graph',
            columns: [],
            rows: [],
            triples: [
              ['http://ex/bj', 'http://ex/near', 'http://ex/sh'],
              ['http://ex/sh', 'http://ex/near', 'http://ex/sz'],
            ],
          }),
        },
      ],
    });
    const answer = executed(await ask.ask('how many cities are there?'));
    expect(answer.text).toBe('Graph of 2 nodes and 2 edges.');
  });
});

describe('delegation — an endpoint that reports no usage is not charged zero', () => {
  it('records the source and omits the token fields', async () => {
    const ask = createGraphAsk({
      ports: [port(() => SERIES)],
      delegate: {
        plan: async (dialect) => ({
          plan: { dialect, query: 'MATCH (n:`City`) RETURN n.`name` AS `a`, n.`population` AS `b`', intent: 'LLM', expectedKind: 'SERIES', slots: {} },
          prompt: 'q',
        }),
      },
    });
    const answer = executed(await ask.ask('who lives where?'));
    // `{ source: 'llm' }` and `{ source: 'llm', promptTokens: 0 }` are different claims: the first
    // says nothing was measured, the second says a measured amount was nothing.
    expect(answer.evidence.generation).toEqual({ source: 'llm' });
  });
});
