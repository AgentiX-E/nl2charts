import { describe, expect, it } from 'vitest';
import { formatTraceparent } from '@agentix-e/nl2charts-spec';
import type { PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { createConversation } from '../src/conversation.js';
import type { AskPipeline } from '../src/conversation.js';
import type { AskRequest, AskResult } from '../src/pipeline.js';

const schema = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
    ],
  },
];

function recordingPipeline(): { pipeline: AskPipeline; requests: AskRequest[] } {
  const requests: AskRequest[] = [];
  return {
    requests,
    pipeline: {
      ask: async (request): Promise<AskResult> => {
        requests.push(request);
        return {
          sql: 'SELECT COUNT(*) FROM orders',
          attempts: 1,
          linked: [],
          failures: [],
          diagnoses: [],
        };
      },
    },
  };
}

describe('conversation callbacks and trace propagation', () => {
  it('runs a conversation.resolve node, emits trace events and forwards traceparent and dimensions', async () => {
    const { pipeline, requests } = recordingPipeline();
    const nodes: Record<string, unknown>[] = [];
    const traces: Record<string, unknown>[] = [];
    const callbacks: PipelineCallbacks = {
      trace: {
        start: (ctx) => traces.push({ phase: 'start', traceId: ctx.traceId, surface: ctx.surface }),
        end: (ctx) => traces.push({ phase: 'end', traceId: ctx.traceId, status: ctx.status }),
      },
      observe: {
        node: {
          'conversation.resolve': [
            (ctx, phase) =>
              nodes.push({
                phase,
                traceId: ctx.traceId,
                payload: ctx.payload,
                status: ctx.status,
              }),
          ],
        },
      },
    };
    const conversation = createConversation({
      pipeline,
      callbacks,
      dimensions: { 'app.tenant': 'acme' },
    });
    const traceparent = formatTraceparent('9'.repeat(32), '8'.repeat(16));
    const answer = await conversation.ask({
      sessionId: 's-1',
      question: 'How many orders?',
      schema,
      traceparent,
      dimensions: { 'app.route': '/chat' },
    });
    expect(answer.sql).toBe('SELECT COUNT(*) FROM orders');
    expect(nodes.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(nodes[0]).toMatchObject({ payload: { sessionId: 's-1', hasQuery: false } });
    expect(nodes[1]).toMatchObject({ payload: { resolvedBy: 'standalone', standaloneQuestion: 'How many orders?' } });
    expect(traces[0]).toMatchObject({ phase: 'start', traceId: '9'.repeat(32), surface: 'conversation' });
    expect(traces[1]).toMatchObject({ phase: 'end', status: 'ok' });
    expect(requests[0]?.traceparent).toMatch(/^00-9{32}-[0-9a-f]{16}-01$/);
    expect(requests[0]?.dimensions).toEqual({ 'app.route': '/chat', 'app.tenant': 'acme' });
  });

  it('reports a failed turn through observe.error and still rejects with the original refusal', async () => {
    const { pipeline } = recordingPipeline();
    const errors: Record<string, unknown>[] = [];
    const callbacks: PipelineCallbacks = {
      observe: {
        error: (ctx) => errors.push(ctx as unknown as Record<string, unknown>),
      },
    };
    const conversation = createConversation({ pipeline, callbacks });
    await conversation.ask({ sessionId: 's-2', question: 'How many orders?', schema });
    await expect(
      conversation.ask({
        sessionId: 's-2',
        question: 'what about it?',
        schema: [
          {
            table: 'orders',
            columns: [{ name: 'id', type: 'INTEGER' }],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^NL2C_E_/) });
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });
});
