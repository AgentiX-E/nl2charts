/**
 * The empty-result arrow probe wired into the asker: a statement that ran and returned no rows is
 * retried once with every directed arrow reversed, deterministically, before any second model call.
 *
 * The probe's replay over the frozen 2,348-question artifacts (round 363) fixed 12 of 33 covered
 * empties (+0.51pp, exact McNemar p = 0.000488) with zero model calls. These cases pin the product
 * wiring: adoption only on a usable non-empty envelope, fall-through to the existing empty turn,
 * no firing on a boolean answer, no firing on a statement with no directed arrow, and no firing on
 * an ontology port.
 */
import { describe, expect, it } from 'vitest';
import type { GraphDbPort, GraphSchema, OntologyDbPort, ResultEnvelope } from '@agentix-e/nl2charts-spec';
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

const FIRST = 'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) RETURN d.fullName, f.title';
const REVERSED = 'MATCH (d:Director)<-[:directed]-(f:Film)<-[:filmedIn]-(c:Country) RETURN d.fullName, f.title';
const SECOND = 'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) RETURN d.fullName';
const QUESTION = 'Which directors made films that were filmed in more than one country?';

function reply(query: string): string {
  return JSON.stringify({ query, kind: 'TABLE' });
}

function rows(body: readonly (readonly unknown[])[]): ResultEnvelope {
  return { form: 'rows', columns: ['name'], rows: body };
}

function generatorOf(sink: RecordedCall[]) {
  const provider = recordProvider(
    createReplayProvider([
      { match: 'returned no rows', response: reply(SECOND) },
      { match: QUESTION, response: reply(FIRST) },
    ]),
    sink,
  );
  return { generator: createGraphLlmGenerator({ provider }) };
}

function port(answer: (query: string) => ResultEnvelope | Error): GraphDbPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    name: 'cinema',
    schema: GRAPH,
    calls,
    cypher: async (query: string) => {
      calls.push(query);
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

describe('the arrow probe on a Cypher port', () => {
  it('adopts the reversed statement when it answers, with no second model call', async () => {
    const sink: RecordedCall[] = [];
    const graphPort = port((query) =>
      query === REVERSED ? rows([['Mira Kestrel', 'North']]) : rows([]),
    );
    const ask = createGraphAsk({
      ports: [graphPort],
      delegate: generatorOf(sink).generator,
      arrowProbe: true,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.status === 'OK' ? answer.query : '').toBe(REVERSED);
    expect(answer.evidence.rewrites).toEqual(['arrow-probe']);
    expect(answer.evidence.retry).toBeUndefined();
    expect(graphPort.calls).toEqual([FIRST, REVERSED]);
    // Only the first plan call was bought; the probe is deterministic.
    expect(sink).toHaveLength(1);
  });

  it('is off by default, so an unmeasured caller keeps the first statement', async () => {
    const sink: RecordedCall[] = [];
    const graphPort = port((query) => (query === REVERSED ? rows([['Mira Kestrel', 'North']]) : rows([])));
    const ask = createGraphAsk({
      ports: [graphPort],
      delegate: generatorOf(sink).generator,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    expect(answer.evidence.query).toBe(FIRST);
    expect(answer.evidence.rewrites).toBeUndefined();
    expect(graphPort.calls).toEqual([FIRST]);
  });

  it('falls through to the existing empty turn when the reversal is empty too', async () => {
    const sink: RecordedCall[] = [];
    const graphPort = port((query) => (query === SECOND ? rows([['Mira Kestrel']]) : rows([])));
    const ask = createGraphAsk({
      ports: [graphPort],
      delegate: generatorOf(sink).generator,
      arrowProbe: true,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.status === 'OK' ? answer.query : '').toBe(SECOND);
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
    // The probe ran before the model turn and was not adopted; it is not recorded as a rewrite.
    expect(answer.evidence.rewrites).toBeUndefined();
    expect(graphPort.calls).toEqual([FIRST, REVERSED, SECOND]);
    expect(sink).toHaveLength(2);
  });

  it('keeps the empty answer when the reversed statement returns a malformed envelope', async () => {
    const sink: RecordedCall[] = [];
    const graphPort = port((query) =>
      query === REVERSED ? ({ form: 'rows', rows: [[1]] } as unknown as ResultEnvelope) : rows([]),
    );
    const ask = createGraphAsk({
      ports: [graphPort],
      delegate: generatorOf(sink).generator,
      arrowProbe: true,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    expect(answer.evidence.query).toBe(FIRST);
  });

  it('keeps the empty answer when the reversed statement throws', async () => {
    const sink: RecordedCall[] = [];
    const graphPort = port((query) => (query === REVERSED ? new Error('Binder exception: syntax') : rows([])));
    const ask = createGraphAsk({
      ports: [graphPort],
      delegate: generatorOf(sink).generator,
      arrowProbe: true,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    expect(answer.evidence.query).toBe(FIRST);
  });

  it('never probes a boolean answer, because "no" is an answer and not an empty result', async () => {
    const sink: RecordedCall[] = [];
    const graphPort = port(() => ({ form: 'boolean', columns: [], rows: [] }));
    const ask = createGraphAsk({
      ports: [graphPort],
      delegate: generatorOf(sink).generator,
      arrowProbe: true,
      emptyRetry: 'diagnosed',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.kind).toBe('BOOLEAN');
    expect(graphPort.calls).toEqual([FIRST]);
    expect(sink).toHaveLength(1);
  });

  it('does not execute a second statement when there is no directed arrow to reverse', async () => {
    const undirected = 'MATCH (d:Director)-[:directed]-(f:Film) RETURN d.fullName';
    const provider = createReplayProvider([{ match: QUESTION, response: reply(undirected) }]);
    const generator = createGraphLlmGenerator({ provider });
    const graphPort = port(() => rows([]));
    const ask = createGraphAsk({ ports: [graphPort], delegate: generator, arrowProbe: true, emptyRetry: 'off' });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(graphPort.calls).toEqual([undirected]);
  });

  it('does not touch an ontology port, whose vocabulary repair remains the empty-answer probe', async () => {
    const calls: string[] = [];
    const ontology: OntologyDbPort = {
      name: 'dbpedia',
      schema: {
        name: 'dbpedia',
        classes: ['Film'],
        predicates: [{ name: 'http://ex/directedBy', numeric: false }],
      },
      sparql: async (query: string) => {
        calls.push(query);
        return rows([['x']]);
      },
    };
    const provider = createReplayProvider([
      { match: QUESTION, response: JSON.stringify({ query: 'SELECT ?x WHERE { ?x a <Film> }', kind: 'TABLE' }) },
    ]);
    const ask = createGraphAsk({
      ports: [ontology],
      delegate: createGraphLlmGenerator({ provider }),
      arrowProbe: true,
      emptyRetry: 'off',
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(calls).toEqual(['SELECT ?x WHERE { ?x a <Film> }']);
  });
});
