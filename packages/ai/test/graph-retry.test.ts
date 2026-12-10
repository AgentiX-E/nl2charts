import { describe, expect, it } from 'vitest';
import type { AnswerEvidence, GraphDbPort, GraphSchema, OntologySchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { createGraphAsk } from '../src/graph-ask.js';
import { createGraphLlmGenerator } from '../src/graph-llm.js';
import { EMPTY_BLIND_MESSAGE } from '../src/empty.js';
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

/** The first statement a model wrote, and the one it wrote after learning the first returned nothing. */
const FIRST = 'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) RETURN d.fullName, f.title';
const SECOND = 'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) RETURN d.fullName';
const QUESTION = 'Which directors made films that were filmed in more than one country?';

/** A model that answers with `query` and declares a table. */
function reply(query: string): string {
  return JSON.stringify({ query, kind: 'TABLE' });
}

function rows(body: readonly (readonly unknown[])[]): ResultEnvelope {
  return { form: 'rows', columns: ['name'], rows: body };
}

/**
 * A port whose answers are the two statements, scripted.
 *
 * A real adapter answering from a table rather than a mock of one: the pipeline executes both turns
 * against it, and "empty" is a fact about the rows it returns.
 */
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

/** A generator over a replay provider, with every exchange recorded so the turns can be read. */
function generatorOf(replies: readonly string[], sink: RecordedCall[] = []) {
  const provider = recordProvider(
    createReplayProvider([
      // The retry fixtures come first because their transcript also contains the question: `includes`
      // would otherwise answer the second turn with the first turn's reply and hide the mechanism.
      // Two of them, one per mode, because the blind control carries a different sentence.
      { match: EMPTY_BLIND_MESSAGE, response: replies[1] ?? reply(SECOND) },
      { match: 'returned no rows', response: replies[1] ?? reply(SECOND) },
      { match: QUESTION, response: replies[0] ?? reply(FIRST) },
    ]),
    sink,
  );
  return { generator: createGraphLlmGenerator({ provider }), sink };
}

describe('the empty-result turn — a statement that returned nothing is not an answer', () => {
  it('asks again on the empty result and adopts a statement that returns rows', async () => {
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])) )],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(sink).toHaveLength(2);
    // The second turn is the same conversation continued: the model's own reply, then the news.
    const second = sink[1]?.request.messages ?? [];
    expect(second).toHaveLength(3);
    expect(second[1]).toEqual({ role: 'assistant', content: reply(FIRST) });
    expect(second[2]?.content).toContain('returned no rows');
    expect(second[2]?.content).toContain(FIRST);
  });

  it('reports the retry on the answer, and prices both turns', async () => {
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])))],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    const evidence: AnswerEvidence = answer.evidence;
    expect(evidence.retry).toEqual({ fired: true, recovered: true });
    // The statement reported is the one that answered, not the one that ran and returned nothing.
    expect(evidence.query).toBe(SECOND);
    // Two calls were made, so the token count is the sum of two transcripts rather than one.
    const first = reply(FIRST);
    const promptOfOneTurn = evidence.generation?.promptTokens ?? 0;
    expect(promptOfOneTurn).toBeGreaterThan(first.length + QUESTION.length);
  });

  it('does not spend a second call when the option is off', async () => {
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port(() => rows([]))],
      delegate: generator,
      // `off` is the ablation, and it is stated rather than left to the default: the shipped default
      // is `diagnosed` because it was measured at 19.00 against 18.33 on the cinema corpus.
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    expect(sink).toHaveLength(1);
    expect(answer.evidence.retry).toBeUndefined();
  });

  it('fires by default, because the default is the reading and not a preference', async () => {
    // A deployment that passes no option gets the turn. This is the one test that pins the shipped
    // default: 19.00 [19, 19] with it against 18.33 [18, 19] without, three samples per arm on the
    // cinema corpus, with the difference on the one question no rewrite can reach.
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])))],
      delegate: generator,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(sink).toHaveLength(2);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
  });

  it('does not spend a second call when the first answer returned rows', async () => {
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port(() => rows([['Mira Kestrel']]))],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(sink).toHaveLength(1);
    expect(answer.evidence.retry).toBeUndefined();
  });

  it('keeps the later statement when the second one is empty too, and says it did not recover', async () => {
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port(() => rows([]))],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    // Both statements are wrong on a corpus whose gold results are never empty; the later one was
    // written with the extra fact, and it is the one a reader can act on.
    expect(answer.evidence.query).toBe(SECOND);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
  });

  it('keeps the first statement when the second one cannot be executed', async () => {
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      // The second statement names a relationship the store will not bind: the retry replaced a
      // statement that ran with one that does not, and the one that ran is the better refusal.
      ports: [port((query) => (query === FIRST ? rows([]) : new Error('Binder exception: filmedIn')))],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    expect(answer.evidence.query).toBe(FIRST);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
  });

  it('keeps the first refusal when the second turn cannot reach the model', async () => {
    // A provider with no matching fixture refuses, which is the shape of an unreachable endpoint.
    const provider = recordProvider(createReplayProvider([{ match: QUESTION, response: reply(FIRST) }]), []);
    const ask = createGraphAsk({
      ports: [port(() => rows([]))],
      delegate: createGraphLlmGenerator({ provider }),
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    expect(answer.evidence.query).toBe(FIRST);
  });

  it('does not ask a model that never saw the question', async () => {
    // The rule table placed it and the result was empty. There is no reply to show back, and asking
    // a model to rewrite a statement it did not write is a different turn from this one.
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port(() => rows([]))],
      delegate: generator,
      strategy: 'rules-first',
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask('How many directors are there?');
    expect(answer.status).toBe('REJECTED');
    expect(sink).toHaveLength(0);
    expect(answer.evidence.retry).toBeUndefined();
  });

  it('does not invent a token count when the endpoint reported none', async () => {
    // An endpoint that reports no usage is not reporting zero. Two calls whose usage is unknown add
    // up to unknown, and a zero here would be a claim that a call cost nothing. Not the replay
    // provider, because it always reports usage — this is the same interface answering from a script
    // and saying nothing about price, which is a shape a gateway really has.
    const provider = {
      id: 'silent',
      model: 'silent',
      async complete(request: { messages: readonly { role: string; content: string }[] }) {
        const seen = request.messages.some((message) => message.content.includes('returned no rows'));
        return { text: seen ? reply(SECOND) : reply(FIRST), model: 'silent' };
      },
    };
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])))],
      delegate: createGraphLlmGenerator({ provider }),
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.evidence.generation).toEqual({ source: 'llm' });
  });

  it('adds the cache share of both turns, on the same rule as the totals', async () => {
    // A three-sample arm sends the first sample's prompt again, and the endpoint bills most of it at
    // the hit rate. Two turns are two prompts, so the share is a sum rather than the last turn's
    // count — and it stays absent when neither turn reported one, which is the test below this one.
    const provider = {
      id: 'caching',
      model: 'caching',
      async complete(request: { messages: readonly { role: string; content: string }[] }) {
        const seen = request.messages.some((message) => message.content.includes('returned no rows'));
        return {
          text: seen ? reply(SECOND) : reply(FIRST),
          model: 'caching',
          usage: { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 64 },
        };
      },
    };
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])))],
      delegate: createGraphLlmGenerator({ provider }),
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.evidence.generation).toEqual({
      source: 'llm',
      promptTokens: 200,
      completionTokens: 20,
      cachedPromptTokens: 128,
    });
  });

  it('says only "write it again" in the blind mode, which is the control', async () => {
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])))],
      delegate: generator,
      emptyRetry: 'blind',
    });
    await ask.ask(QUESTION);
    const second = sink[1]?.request.messages ?? [];
    expect(second[2]?.content).toBe(EMPTY_BLIND_MESSAGE);
  });
});

/** The answer to a yes/no question when the answer is "no", as both stores spell it. */
const FALSE_CELL: ResultEnvelope = { form: 'rows', columns: ['present'], rows: [[false]] };
const FALSE_FORM: ResultEnvelope = { form: 'boolean', columns: ['ask'], rows: [[false]] };
const YES_NO = 'Did Nell Ardent act in Salt Road?';
const PRESENCE = 'MATCH (a:Actor)-[:actedIn]->(f:Film) WHERE a.fullName = \'Nell Ardent\' AND f.title = \'Salt Road\' RETURN a.fullName';

/** The ontology a SPARQL port carries, which a graph schema cannot stand in for. */
const ONTO: OntologySchema = {
  name: 'cinema',
  classes: ['Actor'],
  predicates: [{ name: 'http://ex/actedIn', numeric: false }],
};

/** A model that answers the yes/no question with `statement`, and declares a table either way. */
function yesNoGenerator(sink: RecordedCall[] = [], statement: string = PRESENCE) {
  return createGraphLlmGenerator({
    provider: recordProvider(createReplayProvider([{ match: YES_NO, response: reply(statement) }]), sink),
  });
}

describe('the turn, on the one shape whose correct answer is a refusal to list anything', () => {
  // The two cases below are why `classifyEnvelope` orders `boolean-form` and `boolean-cell` before
  // `empty-rows`: a "no" is a row that carries `false`, and a turn that asked for the statement to be
  // written again would be answering a question that had already been answered. The classifier's
  // order is the mechanism and these two tests are the measurement of it.

  it('does not spend a second call when the answer is a `false` cell', async () => {
    const sink: RecordedCall[] = [];
    const ask = createGraphAsk({
      ports: [port(() => FALSE_CELL)],
      delegate: yesNoGenerator(sink),
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(YES_NO);
    expect(answer.status).toBe('OK');
    // The kind is the result's, not the plan's: the model declared a table and answered a boolean.
    expect(answer.status === 'OK' ? answer.kind : '').toBe('BOOLEAN');
    expect(sink).toHaveLength(1);
    expect(answer.evidence.retry).toBeUndefined();
  });

  it('does not spend a second call when the engine reports the boolean form', async () => {
    // SPARQL's `ASK`, which no Cypher arm can produce and which every SPARQL arm can.
    const sink: RecordedCall[] = [];
    const ask = createGraphAsk({
      ports: [
        {
          name: 'ontology',
          schema: ONTO,
          sparql: async () => FALSE_FORM,
        },
      ],
      delegate: yesNoGenerator(sink, 'ASK { ?a a :Actor }'),
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(YES_NO);
    expect(answer.status).toBe('OK');
    expect(sink).toHaveLength(1);
    expect(answer.evidence.retry).toBeUndefined();
  });
});
