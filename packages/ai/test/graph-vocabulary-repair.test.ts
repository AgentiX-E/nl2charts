/**
 * The repair an empty answer gets before a paid turn: the schema's spelling of the name it wrote.
 *
 * The fixture is the measured failure. A model asked for a class in these graphs declares
 * `PREFIX c: <http://valuenet/ontop/concert#>` and writes `c:concert`, because the published
 * Spider4SPARQL ontology spells a class with a fragment; the materialised graph spells it without
 * one, so the statement is grammatical, runs, and matches nothing. The port below answers the empty
 * table for that statement and a row for the repaired one — the two outcomes a real store produced
 * across the 63 empty answers on the shipped board.
 */
import { describe, expect, it } from 'vitest';
import type { OntologyDbPort, OntologySchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { createGraphAsk } from '../src/graph-ask.js';
import { createGraphLlmGenerator } from '../src/graph-llm.js';
import { createReplayProvider, recordProvider } from '../src/replay.js';
import type { RecordedCall } from '../src/replay.js';

const BASE = 'http://valuenet/ontop/';

const ONTO: OntologySchema = {
  name: 'concert_singer',
  classes: [`${BASE}concert`, `${BASE}stadium`, `${BASE}singer`],
  predicates: [
    { name: `${BASE}concert#concert_name`, numeric: false },
    { name: `${BASE}concert#ref-stadium_id`, numeric: false },
    { name: `${BASE}singer#country`, numeric: false },
  ],
};

/** What the model wrote: the published ontology's spelling of the class. */
const WRITTEN =
  `PREFIX c: <${BASE}concert#> PREFIX s: <${BASE}stadium#> `
  + 'SELECT ?stadium WHERE { ?concert a c:concert . ?concert c:ref-stadium_id ?stadium . ?stadium a s:stadium }';

/** What the schema says the same names are. */
const REPAIRED =
  `PREFIX c: <${BASE}concert#> PREFIX s: <${BASE}stadium#> `
  + `SELECT ?stadium WHERE { ?concert a <${BASE}concert> . ?concert c:ref-stadium_id ?stadium . `
  + `?stadium a <${BASE}stadium> }`;

const QUESTION = 'Which stadium hosted each concert?';

function reply(query: string): string {
  return JSON.stringify({ query, kind: 'TABLE' });
}

function rows(body: readonly (readonly unknown[])[]): ResultEnvelope {
  return { form: 'rows', columns: ['stadium'], rows: body };
}

/** An adapter that answers from a script and records what it was asked, not a mock of one. */
function port(answer: (query: string) => ResultEnvelope | Error, asked: string[] = []): OntologyDbPort {
  return {
    name: 'concert_singer',
    schema: ONTO,
    sparql: async (query: string) => {
      asked.push(query);
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function generatorOf(replies: readonly string[], sink: RecordedCall[] = []) {
  const provider = recordProvider(
    createReplayProvider([
      { match: 'returned no rows', response: replies[1] ?? reply(WRITTEN) },
      { match: QUESTION, response: replies[0] ?? reply(WRITTEN) },
    ]),
    sink,
  );
  return { generator: createGraphLlmGenerator({ provider }), sink };
}

describe('the vocabulary repair — a name the graph does not hold is matched before it is asked for', () => {
  it('answers on the schema`s spelling without spending a turn', async () => {
    const asked: string[] = [];
    const { generator, sink } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port((query) => (query === WRITTEN ? rows([]) : rows([['Stade de France']])), asked)],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.evidence.query).toBe(REPAIRED);
    expect(answer.evidence.vocabularyRepair).toEqual([
      { from: `${BASE}concert#concert`, to: `${BASE}concert` },
      { from: `${BASE}stadium#stadium`, to: `${BASE}stadium` },
    ]);
    // The repair is not a turn: the model was asked once, and the second ask never happened.
    expect(sink).toHaveLength(1);
    expect(asked).toEqual([WRITTEN, REPAIRED]);
    expect(answer.evidence.retry).toBeUndefined();
  });

  it('keeps the empty refusal when the repaired statement is empty too', async () => {
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port(() => rows([]))],
      delegate: generator,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    // The statement reported is the one the model wrote: a repair that did not answer is not an
    // answer, and quoting its text as the query would attribute a statement nobody adopted.
    expect(answer.evidence.query).toBe(WRITTEN);
    expect(answer.evidence.vocabularyRepair).toBeUndefined();
  });

  it('keeps the empty refusal when the engine refuses the repaired statement', async () => {
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [
        port((query) => (query === WRITTEN ? rows([]) : new Error('SPARQL execution failed: no such name'))),
      ],
      delegate: generator,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
  });

  it('does not run a second statement when the first one answers', async () => {
    const asked: string[] = [];
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [port(() => rows([['Stade de France']]), asked)],
      delegate: generator,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(asked).toEqual([WRITTEN]);
  });

  it('does not repair a statement that names only what the schema holds', async () => {
    const asked: string[] = [];
    const { generator } = generatorOf([reply(`PREFIX : <${BASE}> SELECT ?c WHERE { ?c a :singer }`)]);
    const ask = createGraphAsk({
      ports: [port(() => rows([]), asked)],
      delegate: generator,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    // One execution, because there was nothing to repair: the rule is a lookup, and a lookup that
    // finds the name already present must not run the statement again.
    expect(asked).toHaveLength(1);
  });

  it('refuses the question, not our second statement, when the repaired envelope is malformed', async () => {
    // The repaired statement is one this pipeline wrote. If the port answers it with an envelope
    // that breaks the contract, that is a fault of the probe, not an answer to the caller's question
    // — so it is not adopted and the refusal quotes the statement the model actually wrote. Without
    // the shape check the refusal would carry `NL2C_E_CONTRACT_VIOLATION` and a query the model
    // never wrote, which is a refusal about a question nobody asked.
    const { generator } = generatorOf([]);
    const ask = createGraphAsk({
      ports: [
        port((query) => (query === WRITTEN
          ? rows([])
          : ({ form: 'rows', rows: [['Stade de France']] } as unknown as ResultEnvelope))),
      ],
      delegate: generator,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    expect(answer.evidence.query).toBe(WRITTEN);
    expect(answer.evidence.vocabularyRepair).toBeUndefined();
  });

  it('still takes the paid turn when the repair does not answer', async () => {
    const { generator, sink } = generatorOf([reply(WRITTEN), reply(`${REPAIRED} LIMIT 1`)]);
    const ask = createGraphAsk({
      ports: [
        port((query) => (query.includes(`<${BASE}concert>`) && query.endsWith('LIMIT 1')
          ? rows([['Stade de France']])
          : rows([]))),
      ],
      delegate: generator,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    // Two turns were bought and the repair was tried between them: the mechanism saves a call when
    // it can and costs one statement when it cannot.
    expect(sink).toHaveLength(2);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
    expect(answer.evidence.query).toContain('LIMIT 1');
  });
});
