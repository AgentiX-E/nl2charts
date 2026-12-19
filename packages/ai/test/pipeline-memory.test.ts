import { describe, expect, it } from 'vitest';
import { buildAskMessages, buildSqlPrompt, createPipeline } from '../src/pipeline.js';
import type { LlmProvider, LlmRequest } from '../src/provider.js';
import type { ObservabilityEvent } from '@agentix-e/nl2charts-spec';

const schema = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
    ],
  },
];

function scriptedProvider(responses: readonly string[]): { provider: LlmProvider; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let index = 0;
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-model',
    complete: async (request) => {
      // The pipeline appends repair turns to the same array it passed in; snapshot it per call.
      requests.push({ ...request, messages: [...request.messages] });
      const text = responses[Math.min(index, responses.length - 1)] ?? '';
      index += 1;
      return { text, model: 'scripted-model' };
    },
  };
  return { provider, requests };
}

describe('pipeline memory hooks', () => {
  it('renders the recalled knowledge block only when it has content, without moving any other byte', () => {
    const plain = buildSqlPrompt('How many orders?', schema, { samples: true });
    for (const empty of [undefined, '', '   \n']) {
      expect(buildSqlPrompt('How many orders?', schema, { samples: true, knowledge: empty })).toBe(plain);
    }
    const withKnowledge = buildSqlPrompt('How many orders?', schema, {
      samples: true,
      knowledge: '  <microglia-knowledge>rule A</microglia-knowledge>  ',
    });
    expect(withKnowledge).toBe(
      plain.replace(
        'Question: How many orders?',
        'Recalled knowledge:\n<microglia-knowledge>rule A</microglia-knowledge>\nQuestion: How many orders?',
      ),
    );
    expect(withKnowledge.indexOf('Recalled knowledge:')).toBeLessThan(withKnowledge.indexOf('Question:'));
    expect(buildAskMessages({ question: 'How many orders?', schema, prompt: { knowledge: 'rule A' } }).messages[0]?.content).toContain(
      'Recalled knowledge:\nrule A',
    );
  });

  it('calls recallOnFailure on a repairable failure and appends its block to the repair turn only', async () => {
    const calls: Record<string, unknown>[] = [];
    const { provider, requests } = scriptedProvider(['DELETE FROM orders', 'SELECT COUNT(*) FROM orders']);
    const seen: ObservabilityEvent[] = [];
    const pipeline = createPipeline({
      provider,
      maxRepairs: 2,
      observability: {
        onEvent: (event) => {
          seen.push(event);
        },
      },
      recallOnFailure: async (failure) => {
        calls.push(failure as unknown as Record<string, unknown>);
        return '  <microglia-knowledge>lesson</microglia-knowledge>  ';
      },
    });
    const result = await pipeline.ask({ question: 'How many orders?', schema });
    expect(result.attempts).toBe(2);
    expect(result.sql).toBe('SELECT COUNT(*) FROM orders');
    expect(result.traceId).toMatch(/^trace-/);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      traceId: result.traceId,
      question: 'How many orders?',
      attempt: 1,
      failureClass: 'guard',
      sql: 'DELETE FROM orders',
    });
    expect(typeof calls[0]?.['diagnosis']).toBe('string');

    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages.at(-1)?.content).not.toContain('<microglia-knowledge>');
    const repair = requests[1]?.messages.at(-1);
    expect(repair?.role).toBe('user');
    expect(repair?.content).toContain('<microglia-knowledge>lesson</microglia-knowledge>');
    expect(repair?.content.startsWith('That statement was rejected')).toBe(true);
    expect(repair?.content).toContain('Guard: unclassified-statement');
    expect(repair?.content).not.toMatch(/\s+$/);
    expect(seen.some((event) => event.kind === 'stage' && event.stage === 'repair')).toBe(true);
  });

  it('keeps the repair turn byte-identical for absent, empty, throwing and synchronous hooks', async () => {
    const responses = ['DELETE FROM orders', 'SELECT COUNT(*) FROM orders'];
    const baseline = scriptedProvider(responses);
    const baselinePipeline = createPipeline({ provider: baseline.provider, maxRepairs: 2 });
    await baselinePipeline.ask({ question: 'How many orders?', schema });

    for (const recallOnFailure of [
      () => undefined,
      () => '   ',
      () => {
        throw new Error('hook down');
      },
      async () => {
        throw new Error('hook down');
      },
      () => 'direct block',
    ]) {
      const scripted = scriptedProvider(responses);
      const pipeline = createPipeline({ provider: scripted.provider, maxRepairs: 2, recallOnFailure });
      const result = await pipeline.ask({ question: 'How many orders?', schema });
      expect(result.sql).toBe('SELECT COUNT(*) FROM orders');
      expect(result.traceId).toBeUndefined();
      if (recallOnFailure.toString().includes('direct block')) {
        expect(scripted.requests[1]?.messages.at(-1)?.content).toMatch(/direct block$/);
      } else {
        expect(scripted.requests[1]?.messages).toEqual(baseline.requests[1]?.messages);
      }
    }
  });

  it('binds the request to the trace through onTraceStart, isolated from a throwing handler', async () => {
    const starts: Record<string, unknown>[] = [];
    const { provider } = scriptedProvider(['SELECT COUNT(*) FROM orders']);
    const pipeline = createPipeline({
      provider,
      observability: { onEvent: () => undefined },
      onTraceStart: (start) => {
        starts.push(start as unknown as Record<string, unknown>);
      },
    });
    const result = await pipeline.ask({ question: 'How many?', schema });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      traceId: result.traceId,
      question: 'How many?',
      schema,
    });

    const unobserved = createPipeline({
      provider: scriptedProvider(['SELECT COUNT(*) FROM orders']).provider,
      onTraceStart: (start) => {
        starts.push(start as unknown as Record<string, unknown>);
      },
    });
    const plain = await unobserved.ask({ question: 'How many?', schema });
    expect(plain.traceId).toBeUndefined();
    expect(starts[1]).toMatchObject({ traceId: '', question: 'How many?', schema });

    const throwing = createPipeline({
      provider: scriptedProvider(['SELECT COUNT(*) FROM orders']).provider,
      observability: { onEvent: () => undefined },
      onTraceStart: () => {
        throw new Error('host down');
      },
    });
    await expect(throwing.ask({ question: 'How many?', schema })).resolves.toMatchObject({
      sql: 'SELECT COUNT(*) FROM orders',
    });
  });
});
