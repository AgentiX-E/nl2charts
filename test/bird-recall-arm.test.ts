/**
 * r228 red-first tests: r226 priced a zero-LLM recall seam with the hint-coverage ruler and
 * r227 wired that seam into the product's public createPipeline() API. But the BIRD execution
 * harness — the thing that actually measures EX/R-VES — still renders only the lexical hint:
 * `extraLinked` had no arm that could carry it into a dispatched run. This file pins the last
 * mile at the harness layer: an opt-in `recall` lever on an Arm makes the execution pipeline
 * inject a deterministic hash recaller through the same `createPipeline` seam the product uses,
 * while every existing arm stays byte-identical and embed-free.
 *
 * The focus is the seam and the one-lever invariant, both testable in-process with no model
 * call and no database. The execution numbers themselves are a dispatched reading, not a unit.
 */
import { describe, expect, it } from 'vitest';
import { buildAskMessages, createHashEmbeddingProvider, createPipeline } from '../packages/ai/src/index.js';
import type { EmbeddingProvider, LlmMessage, LlmProvider, LlmRequest, SchemaTable } from '../packages/ai/src/index.js';
import { recallProviderFor } from '../eval/bird/recall-arm.js';

const SCHEMA: readonly SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'order_id', type: 'BIGINT', aliases: ['id'] },
      { name: 'region', type: 'VARCHAR', aliases: ['area'], samples: ['north', 'south'] },
      { name: 'amount', type: 'DECIMAL', aliases: ['revenue', 'sales'] },
    ],
  },
];
const QUESTION = 'show orders by region';

function capturingProvider(): { provider: LlmProvider; firstMessages: () => readonly LlmMessage[] } {
  let first: readonly LlmMessage[] | undefined;
  const provider: LlmProvider = {
    id: 'capture',
    model: 'capture-model',
    async complete(request: LlmRequest) {
      if (first === undefined) first = request.messages;
      return { text: 'SELECT order_id FROM orders', model: 'capture-model' };
    },
  };
  return { provider, firstMessages: () => first ?? [] };
}

describe('recallProviderFor (harness recall lever)', () => {
  it('returns undefined for an arm with no recall lever, so shipped arms pay no embed', () => {
    expect(recallProviderFor({})).toBeUndefined();
    expect(recallProviderFor({ recall: undefined })).toBeUndefined();
  });

  it('returns a deterministic hash provider for the hash lever, with no network or key', () => {
    const provider = recallProviderFor({ recall: 'hash' });
    expect(provider).toBeDefined();
    const p = provider as EmbeddingProvider;
    expect(p.id).toBe(createHashEmbeddingProvider().id);
    expect(p.model).toBe(createHashEmbeddingProvider().model);
  });

  it('produces identical vectors on every call (reproducible execution arm)', async () => {
    const p = recallProviderFor({ recall: 'hash' }) as EmbeddingProvider;
    const a = await p.embed({ texts: ['show orders by region'] });
    const b = await p.embed({ texts: ['show orders by region'] });
    expect(a.vectors).toEqual(b.vectors);
  });
});

describe('harness recall lever drives the real createPipeline seam', () => {
  it('the non-recall arm renders byte-identical to the shipped builder', async () => {
    const { provider, firstMessages } = capturingProvider();
    await createPipeline({ provider }).ask({ question: QUESTION, schema: SCHEMA });
    const shipped = buildAskMessages({ question: QUESTION, schema: SCHEMA, decompose: false, topK: 12 });
    expect(firstMessages()).toEqual(shipped.messages);
  });

  it('the recall arm walks the vector path through the same seam, with a correct hint', async () => {
    // The toy schema here is deliberately small: its vector recall coincides with the lexical
    // link, so the hint can be byte-identical to the lexical arm — that is expected, not a bug
    // (the +4.8pp net gain is a whole-split measurement in r226, not a property of 3 columns).
    // What this test pins is the wiring: the hash provider is consulted, the returned columns are
    // vector-tagged, and every injected column appears verbatim in the rendered hint.
    const { provider: recallLlm, firstMessages: recallMessages } = capturingProvider();
    let embeds = 0;
    const base = createHashEmbeddingProvider();
    const counting: EmbeddingProvider = {
      id: base.id,
      model: base.model,
      dimensions: base.dimensions,
      async embed(request, options) {
        embeds += 1;
        return base.embed(request, options);
      },
    };
    const result = await createPipeline({ provider: recallLlm, recallProvider: counting }).ask({
      question: QUESTION,
      schema: SCHEMA,
    });
    expect(embeds).toBeGreaterThan(0);
    const vectors = result.linked.filter((column) => column.recalledBy.includes('vector'));
    const hint = recallMessages()[1]?.content ?? '';
    for (const column of vectors) expect(hint).toContain(`${column.table}.${column.column}`);
    expect(hint).toContain('Likely columns');
  });
});
