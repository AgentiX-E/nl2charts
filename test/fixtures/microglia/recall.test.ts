import { describe, expect, it } from 'vitest';
import type { RecallRequest } from '@agentix-e/nl2charts-spec';
import type { MicrogliaKnowledgePack, MicrogliaRecallQuery } from './bridge.js';
import { RECALL_TASK_OF, createMicrogliaRecallSource, recallTextOf, recordConversationCorrection } from './recall.js';

/**
 * The two new microglia seams as one `RecallSource`: seam-to-task mapping, forwarding of the
 * request's digests and code into microglia's scope, empty/suppressed/throwing packs resolving to
 * `undefined`, and the conversation-correction helper filing an `edit` with the user as actor.
 */

function hostOf(pack: MicrogliaKnowledgePack | (() => unknown)): {
  queries: MicrogliaRecallQuery[];
  recall(query: MicrogliaRecallQuery): Promise<MicrogliaKnowledgePack>;
} {
  const queries: MicrogliaRecallQuery[] = [];
  return {
    queries,
    async recall(query: MicrogliaRecallQuery) {
      queries.push(query);
      return typeof pack === 'function' ? (pack() as MicrogliaKnowledgePack) : pack;
    },
  };
}

const pack = (rendered: string): MicrogliaKnowledgePack => ({ rendered, ids: ['k1'], hash: 'h', tokens: 3 });

const authoring: RecallRequest = {
  seam: 'semantic-authoring',
  question: 'Model net revenue as revenue minus tax',
  context: 'schema digest context',
  schemaDigest: 'sha256-schema',
  modelDigest: 'sha256-model',
  code: 'UNKNOWN_METRIC',
};

describe('microglia RecallSource', () => {
  it('maps each seam to its task and forwards the request text and scope', async () => {
    const host = hostOf(pack('Use net_revenue = revenue - tax.'));
    const source = createMicrogliaRecallSource(host, { budget: 400, limit: 3, minCoverage: 0.2 });
    const answer = await source.recall(authoring);
    expect(answer).toBe('Use net_revenue = revenue - tax.');
    expect(host.queries[0]).toEqual({
      task: 'semantic-authoring',
      text: 'Model net revenue as revenue minus tax\nschema digest context',
      scope: { schemaDigest: 'sha256-schema', reasonCode: 'UNKNOWN_METRIC' },
      budget: 400,
      limit: 3,
      minCoverage: 0.2,
    });

    expect(await source.recall({ seam: 'before-answer', question: 'What was revenue?' })).toBe('Use net_revenue = revenue - tax.');
    expect(host.queries[1]?.task).toBe('answer');
    expect(host.queries[1]?.text).toBe('What was revenue?');
    expect(host.queries[1]?.scope).toEqual({});

    expect(await source.recall({ seam: 'repair-failure', question: 'q', failureClass: 'guard' })).toBe('Use net_revenue = revenue - tax.');
    expect(host.queries[2]?.task).toBe('repair');
    expect(host.queries[2]?.scope).toEqual({ reasonCode: 'guard' });

    const renamedHost = hostOf(pack('r'));
    const renamed = createMicrogliaRecallSource(renamedHost, { taskOf: { 'semantic-authoring': 'authoring-v2' } });
    await renamed.recall({ seam: 'semantic-authoring', question: 'q' });
    expect(renamedHost.queries[0]?.task).toBe('authoring-v2');
  });

  it('names the default task of every seam and trims the query text', () => {
    expect(RECALL_TASK_OF).toEqual({ 'repair-failure': 'repair', 'semantic-authoring': 'semantic-authoring', 'before-answer': 'answer' });
    expect(recallTextOf({ seam: 'before-answer', question: '  q  ', context: '   ' })).toBe('q');
    expect(recallTextOf({ seam: 'before-answer', question: 'q', context: ' c ' })).toBe('q\nc');
  });

  it('resolves to undefined for an empty, suppressed or whitespace pack', async () => {
    for (const empty of [pack(''), pack('   '), { ...pack('x'), suppressed: 'budget' as const, rendered: '' }]) {
      const source = createMicrogliaRecallSource({ recall: async () => empty });
      expect(await source.recall(authoring)).toBeUndefined();
    }
    const missing = createMicrogliaRecallSource({ recall: async () => undefined as unknown as MicrogliaKnowledgePack });
    expect(await missing.recall(authoring)).toBeUndefined();
  });

  it('swallows a throwing host and reports the seam', async () => {
    const errors: { seam?: string; message?: string }[] = [];
    const source = createMicrogliaRecallSource(
      {
        recall: async () => {
          throw new Error('store offline');
        },
      },
      { onError: (error, seam) => errors.push({ seam, message: error instanceof Error ? error.message : String(error) }) },
    );
    expect(await source.recall(authoring)).toBeUndefined();
    expect(errors).toEqual([{ seam: 'semantic-authoring', message: 'store offline' }]);

    // A host that throws synchronously is caught by the same try/catch.
    const syncThrow = createMicrogliaRecallSource({
      recall: () => {
        throw new Error('sync offline');
      },
    });
    expect(await syncThrow.recall(authoring)).toBeUndefined();
  });
});

describe('conversation feedback', () => {
  it('files a correction as an edit on the trace with the user as actor', async () => {
    const calls: { traceId: string; after: unknown; options?: unknown }[] = [];
    const sink = {
      async edit(traceId: string, after: unknown, options?: { readonly note?: string; readonly actor?: { readonly type: 'user' } }) {
        calls.push({ traceId, after, options });
      },
    };
    await recordConversationCorrection(sink as never, 'trace-1', { correctedQuery: { metrics: ['paid_orders'] }, note: 'user meant paid orders' });
    expect(calls).toEqual([
      {
        traceId: 'trace-1',
        after: { metrics: ['paid_orders'] },
        options: { actor: { type: 'user' }, note: 'user meant paid orders' },
      },
    ]);
    await recordConversationCorrection(sink as never, 'trace-2', { correctedQuery: { metrics: ['revenue'] } });
    expect(calls[1]?.options).toEqual({ actor: { type: 'user' } });
  });
});
