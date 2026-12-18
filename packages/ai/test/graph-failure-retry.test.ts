import { describe, expect, it } from 'vitest';
import type { GraphDbPort, GraphSchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { createGraphAsk } from '../src/graph-ask.js';
import { createGraphLlmGenerator } from '../src/graph-llm.js';
import { createReplayProvider, recordProvider } from '../src/replay.js';
import type { RecordedCall } from '../src/replay.js';

const GRAPH: GraphSchema = {
  name: 'cinema',
  labels: ['Director', 'Film', 'Country'],
  relationshipTypes: ['directed', 'filmedIn'],
  relationshipEnds: [
    { type: 'directed', from: 'Director', to: 'Film' },
    { type: 'filmedIn', from: 'Film', to: 'Country' },
  ],
  properties: [
    { name: 'fullName', numeric: false },
    { name: 'title', numeric: false },
    { name: 'name', numeric: false },
  ],
};

const QUESTION = 'Which directors made films that were filmed in more than one country?';
const FIRST = 'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) RETURN d.fullName, f.title';
const SECOND = 'MATCH (d:Director)-[:directed]->(f:Film) RETURN d.fullName';
const REWRITTEN = 'MATCH (d:Director)<-[:directed]-(f:Film) RETURN d.fullName';

function reply(query: string): string {
  return JSON.stringify({ query, kind: 'TABLE' });
}

function rows(body: readonly (readonly unknown[])[]): ResultEnvelope {
  return { form: 'rows', columns: ['name'], rows: body };
}

function port(answer: (query: string) => ResultEnvelope | Error): GraphDbPort {
  return {
    name: 'cinema',
    schema: GRAPH,
    cypher: async (query: string) => {
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function generatorOf(second: string, sink: RecordedCall[] = []) {
  const provider = recordProvider(
    createReplayProvider([
      { match: 'did not run', response: reply(second) },
      { match: QUESTION, response: reply(FIRST) },
    ]),
    sink,
  );
  return { generator: createGraphLlmGenerator({ provider }), sink };
}

describe('the failure turn — a statement the engine refused is re-asked once with its sentence', () => {
  it('feeds the engine sentence back and adopts the statement that runs', async () => {
    const { generator, sink } = generatorOf(SECOND);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? new Error('SyntaxError: expected relationship') : rows([['Mira Kestrel']])))],
      delegate: generator,
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.status === 'OK' ? answer.query : '').toBe(SECOND);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
    expect(sink).toHaveLength(2);
    const second = sink[1]?.request.messages ?? [];
    expect(second[1]).toEqual({ role: 'assistant', content: reply(FIRST) });
    expect(second[2]?.content).toContain('did not run');
    expect(second[2]?.content).toContain('expected relationship');
  });

  it('keeps the retry off by default, spending no second call', async () => {
    const { generator, sink } = generatorOf(SECOND);
    const ask = createGraphAsk({
      ports: [port(() => new Error('Binder exception: nope'))],
      delegate: generator,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_ENGINE_FAILED');
    expect(answer.evidence.retry).toBeUndefined();
    expect(answer.status === 'REJECTED' ? answer.query : '').toBe(FIRST);
    expect(sink).toHaveLength(1);
  });

  it('does not take the turn without a delegate', async () => {
    const ask = createGraphAsk({
      ports: [port(() => new Error('Binder exception: nope'))],
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toBeUndefined();
  });

  it('does not take the turn for a rule-placed question that has no reply to show back', async () => {
    const { generator, sink } = generatorOf(SECOND);
    const ask = createGraphAsk({
      ports: [port(() => new Error('Binder exception: nope'))],
      delegate: generator,
      strategy: 'rules-first',
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask('How many directors are there?');
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toBeUndefined();
    expect(sink).toHaveLength(0);
  });

  it('keeps the later engine refusal when the second statement fails too, without looping', async () => {
    const { generator, sink } = generatorOf(SECOND);
    const ask = createGraphAsk({
      ports: [port((query) => new Error(query === FIRST ? 'first failure' : 'second failure'))],
      delegate: generator,
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_ENGINE_FAILED');
    expect(answer.status === 'REJECTED' ? answer.text : '').toContain('second failure');
    expect(answer.status === 'REJECTED' ? answer.query : '').toBe(SECOND);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    expect(sink).toHaveLength(2);
  });

  it('keeps the first engine sentence when the second reply violates the envelope contract', async () => {
    const { generator } = generatorOf(SECOND);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? new Error('first failure') : {} as ResultEnvelope))],
      delegate: generator,
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_ENGINE_FAILED');
    expect(answer.status === 'REJECTED' ? answer.text : '').toContain('first failure');
    expect(answer.status === 'REJECTED' ? answer.query : '').toBe(FIRST);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
  });

  it('keeps the first refusal when the retry turn cannot reach the model', async () => {
    const provider = recordProvider(createReplayProvider([{ match: QUESTION, response: reply(FIRST) }]), []);
    const ask = createGraphAsk({
      ports: [port(() => new Error('first failure'))],
      delegate: createGraphLlmGenerator({ provider }),
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.text : '').toContain('first failure');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    expect(answer.status === 'REJECTED' ? answer.query : '').toBe(FIRST);
  });

  it('reports the rewrites of the second turn when a rewrite shaped its statement', async () => {
    const { generator, sink } = generatorOf(REWRITTEN);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? new Error('first failure') : rows([['Mira Kestrel']])))],
      delegate: generator,
      failureRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
    expect(answer.evidence.rewrites).toContain('arrows');
    expect(sink).toHaveLength(2);
  });
});
