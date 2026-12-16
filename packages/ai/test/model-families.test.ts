/**
 * The same pipeline on a weak (non-reasoning) and a strong (reasoning) endpoint.
 *
 * The contract the whole capability layer exists for: a deployment swaps the backbone and every
 * parameter the endpoint would ignore is removed and counted instead of being sent and recorded as
 * honoured. These tests join the three layers that were only tested apart — the pipeline, the HTTP
 * provider and the call meter — so a request that is adapted correctly in isolation but dropped
 * while travelling through the pipeline cannot pass as a working path.
 */
import { describe, expect, it } from 'vitest';
import { createHttpProvider, withCallCounter } from '../src/provider.js';
import type { LlmProvider } from '../src/provider.js';
import { createPipeline } from '../src/pipeline.js';
import type { SchemaTable } from '../src/linking.js';

const schema: SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
      { name: 'revenue', type: 'REAL' },
    ],
  },
];

interface Captured {
  readonly bodies: Record<string, unknown>[];
  readonly provider: LlmProvider;
}

/** A real HTTP provider over a fetch that records bodies and answers with one statement. */
function captured(model: string, extra: { readonly thinkingSwitch?: boolean; readonly reasoningTokens?: number } = {}): Captured {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const usage: Record<string, unknown> = { prompt_tokens: 40, completion_tokens: 12 };
    if (extra.reasoningTokens !== undefined) usage.completion_tokens_details = { reasoning_tokens: extra.reasoningTokens };
    return new Response(
      JSON.stringify({
        model,
        choices: [{ finish_reason: 'stop', message: { content: 'SELECT region FROM orders' } }],
        usage,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const provider = createHttpProvider({
    baseUrl: 'https://example.test/v1',
    model,
    fetchImpl,
    ...(extra.thinkingSwitch === undefined ? {} : { capabilities: { thinkingSwitch: extra.thinkingSwitch } }),
  });
  return { bodies, provider };
}

describe('weak and strong endpoints share the prompt and adapt only the protocol', () => {
  it('sends the same messages and differs only in the sampling and budget fields', async () => {
    const chat = captured('deepseek-chat');
    const reasoner = captured('deepseek-reasoner');
    const asked = { question: 'list the regions', schema };
    const execute = async (): Promise<{ rows: number }> => ({ rows: 1 });
    const weak = await createPipeline({ provider: chat.provider, execute }).ask(asked);
    const strong = await createPipeline({ provider: reasoner.provider, execute }).ask(asked);

    expect(chat.bodies).toHaveLength(1);
    expect(reasoner.bodies).toHaveLength(1);
    expect(chat.bodies[0]?.messages).toEqual(reasoner.bodies[0]?.messages);
    expect(weak.sql).toBe('SELECT region FROM orders');
    expect(strong.sql).toBe(weak.sql);

    expect(chat.bodies[0]?.temperature).toBe(0);
    expect(chat.bodies[0]?.max_tokens).toBe(4096);
    expect(chat.bodies[0]).not.toHaveProperty('thinking');
    // A reasoning endpoint ignores sampling and bills deliberation inside the completion budget.
    expect(reasoner.bodies[0]).not.toHaveProperty('temperature');
    expect(reasoner.bodies[0]?.max_tokens).toBe(8192);
    expect(reasoner.bodies[0]).not.toHaveProperty('thinking');
  });

  it('counts every parameter the reasoning endpoint drops, through the meter the harness reads', async () => {
    const reasoner = captured('deepseek-reasoner', { reasoningTokens: 30 });
    const counted = withCallCounter(reasoner.provider);
    const result = await createPipeline({ provider: counted.provider, thinking: true, temperature: 0.2 }).ask({
      question: 'list the regions',
      schema,
    });

    expect(result.sql).toBe('SELECT region FROM orders');
    expect(reasoner.bodies[0]).not.toHaveProperty('temperature');
    expect(reasoner.bodies[0]).not.toHaveProperty('thinking');
    expect(Object.fromEntries(counted.omitted())).toEqual({ temperature: 1, thinking: 1 });
    expect(counted.usage()).toMatchObject({ promptTokens: 40, completionTokens: 12, reasoningTokens: 30, reasoningReported: 1 });
  });

  it('honours a declared thinking switch instead of counting the field as dropped', async () => {
    const switchable = captured('deepseek-flash', { thinkingSwitch: true });
    const counted = withCallCounter(switchable.provider);
    await createPipeline({ provider: counted.provider, thinking: false }).ask({ question: 'list the regions', schema });

    expect(switchable.bodies[0]?.thinking).toEqual({ type: 'disabled' });
    expect(Object.fromEntries(counted.omitted())).toEqual({});
    expect(switchable.bodies[0]?.temperature).toBe(0);
  });

  it('keeps an explicit null temperature absent without calling it a dropped parameter', async () => {
    const reasoner = captured('deepseek-reasoner');
    const counted = withCallCounter(reasoner.provider);
    await createPipeline({ provider: counted.provider, temperature: null }).ask({ question: 'list the regions', schema });

    expect(reasoner.bodies[0]).not.toHaveProperty('temperature');
    expect(reasoner.bodies[0]).not.toHaveProperty('thinking');
    expect(Object.fromEntries(counted.omitted())).toEqual({});
  });
});
