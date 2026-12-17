/**
 * r227 red-first tests: the experiment/product seam was built in r225 (`extraLinked` reached
 * `buildAskMessages`) and priced in r226 (the zero-LLM hint ceiling). But the product's public
 * entry point `createPipeline().ask` still had no way to hand a recaller to the builder, so every
 * shipped arm kept rendering the lexical-only hint — the exact experiment/product split the
 * tenth standing question asks to close. These tests pin the last mile: a caller-supplied
 * EmbeddingProvider drives the *same* `vectorLinkedColumns -> buildAskMessages` path the measured
 * union arm uses, opt-in, byte-identical and embed-free when absent.
 */
import { describe, expect, it } from 'vitest';
import {
  buildAskMessages,
  createHashEmbeddingProvider,
  createPipeline,
  resolveExtraLinked,
  vectorLinkedColumns,
} from '../packages/ai/src/index.js';
import type {
  EmbeddingProvider,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  SchemaTable,
} from '../packages/ai/src/index.js';

const SCHEMA: readonly SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'order_id', type: 'BIGINT', aliases: ['id'] },
      { name: 'region', type: 'VARCHAR', aliases: ['area'], samples: ['north', 'south'] },
      { name: 'amount', type: 'DECIMAL', aliases: ['revenue', 'sales'] },
    ],
  },
  {
    table: 'customers',
    columns: [
      { name: 'customer_id', type: 'BIGINT', aliases: ['id'] },
      { name: 'name', type: 'VARCHAR' },
    ],
  },
];
const QUESTION = 'show orders by region';
const hash: EmbeddingProvider = createHashEmbeddingProvider();

/** A real LlmProvider that records the first turn's messages so the rendered hint can be read. */
function capturingProvider(reply = 'SELECT order_id FROM orders'): {
  provider: LlmProvider;
  firstMessages: () => readonly LlmMessage[];
} {
  let first: readonly LlmMessage[] | undefined;
  const provider: LlmProvider = {
    id: 'capture',
    model: 'capture-model',
    async complete(request: LlmRequest) {
      if (first === undefined) first = request.messages;
      return { text: reply, model: 'capture-model' };
    },
  };
  return { provider, firstMessages: () => first ?? [] };
}

/** Wrap a real provider and count embed calls, proving the default path embeds nothing. */
function countingEmbeddingProvider(inner: EmbeddingProvider): {
  provider: EmbeddingProvider;
  calls: () => number;
} {
  let calls = 0;
  return {
    provider: {
      id: inner.id,
      model: inner.model,
      dimensions: inner.dimensions,
      async embed(request, options) {
        calls += 1;
        return inner.embed(request, options);
      },
    },
    calls: () => calls,
  };
}

describe('resolveExtraLinked', () => {
  it('returns undefined with no provider so the call site omits the field entirely', async () => {
    expect(await resolveExtraLinked(QUESTION, SCHEMA, undefined)).toBeUndefined();
  });

  it('drives the same vectorLinkedColumns the experiment arm uses', async () => {
    const extra = await resolveExtraLinked(QUESTION, SCHEMA, hash, { topK: 3 });
    const expected = await vectorLinkedColumns(QUESTION, SCHEMA, hash, { topK: 3 });
    expect(extra).toEqual(expected);
    expect(extra?.length).toBeGreaterThan(0);
    expect(extra?.every((column) => column.recalledBy.includes('vector'))).toBe(true);
  });

  it('does not call the provider for an empty schema', async () => {
    const counting = countingEmbeddingProvider(hash);
    expect(await resolveExtraLinked(QUESTION, [], counting.provider)).toEqual([]);
    expect(counting.calls()).toBe(0);
  });
});

describe('createPipeline with recallProvider', () => {
  it('keeps the shipped prompt byte-identical when no recall provider is supplied', async () => {
    const { provider, firstMessages } = capturingProvider();
    const result = await createPipeline({ provider }).ask({ question: QUESTION, schema: SCHEMA });
    expect(result.linked.some((column) => column.recalledBy.includes('vector'))).toBe(false);
    const shipped = buildAskMessages({ question: QUESTION, schema: SCHEMA, decompose: false, topK: 12 });
    expect(firstMessages()).toEqual(shipped.messages);
  });

  it('injects the vector recall into the product prompt when a recall provider is supplied', async () => {
    const { provider, firstMessages } = capturingProvider();
    const counting = countingEmbeddingProvider(hash);
    const result = await createPipeline({ provider, recallProvider: counting.provider }).ask({
      question: QUESTION,
      schema: SCHEMA,
    });
    expect(counting.calls()).toBeGreaterThan(0);
    const vectors = result.linked.filter((column) => column.recalledBy.includes('vector'));
    expect(vectors.length).toBeGreaterThan(0);
    const hint = firstMessages()[1]?.content ?? '';
    for (const column of vectors) expect(hint).toContain(`${column.table}.${column.column}`);
  });

  it('honours linking:false with no embed and no hint even when a recall provider is supplied', async () => {
    const { provider, firstMessages } = capturingProvider();
    const counting = countingEmbeddingProvider(hash);
    const result = await createPipeline({ provider, recallProvider: counting.provider, linking: false }).ask({
      question: QUESTION,
      schema: SCHEMA,
    });
    expect(counting.calls()).toBe(0);
    expect(result.linked).toEqual([]);
    expect(firstMessages()[1]?.content).toContain('Use the schema above.');
  });

  it('works with a reasoning (strong-model) turn without disturbing the recall seam', async () => {
    const { provider, firstMessages } = capturingProvider();
    const result = await createPipeline({
      provider,
      recallProvider: hash,
      thinking: true,
    }).ask({ question: QUESTION, schema: SCHEMA });
    expect(result.linked.some((column) => column.recalledBy.includes('vector'))).toBe(true);
    expect(firstMessages()[1]?.content).toContain('Likely columns');
  });

  it('reuses document embeddings across asks over the same pipeline and schema', async () => {
    const { provider } = capturingProvider();
    const inner = hash;
    const sent: { purpose: string | undefined; texts: readonly string[] }[] = [];
    const counting: EmbeddingProvider = {
      id: inner.id,
      model: inner.model,
      dimensions: inner.dimensions,
      async embed(request, options) {
        sent.push({ purpose: request.purpose, texts: [...request.texts] });
        return inner.embed(request, options);
      },
    };
    const pipeline = createPipeline({ provider, recallProvider: counting });
    await pipeline.ask({ question: QUESTION, schema: SCHEMA });
    const documentsAfterFirst = sent.filter((batch) => batch.purpose === 'retrieval-document').flatMap((batch) => batch.texts);
    const secondQuestion = 'list customer names';
    const second = await pipeline.ask({ question: secondQuestion, schema: SCHEMA });

    const documentsAfterSecond = sent.filter((batch) => batch.purpose === 'retrieval-document').flatMap((batch) => batch.texts);
    expect(documentsAfterFirst.length).toBe(5);
    expect(documentsAfterSecond).toEqual(documentsAfterFirst);
    // The uncached path gives the same linked columns on the second question.
    const fresh = await createPipeline({ provider, recallProvider: hash }).ask({ question: secondQuestion, schema: SCHEMA });
    expect(second.linked).toEqual(fresh.linked);
    // The query side still embeds what it has not seen; the invariant document side is reused.
    const queries = sent.filter((batch) => batch.purpose === 'retrieval-query');
    expect(queries).toHaveLength(2);
    expect(queries[1]!.texts).not.toContain('orders');
  });

  it('accepts a custom EmbeddingProvider id and reflects it in no prompt bytes when absent', async () => {
    const custom: EmbeddingProvider = {
      id: 'custom',
      model: 'custom-model',
      dimensions: 8,
      async embed() {
        throw new Error('must not embed when recallProvider is absent');
      },
    };
    const { provider, firstMessages } = capturingProvider();
    const without = createPipeline({ provider }).ask({ question: QUESTION, schema: SCHEMA });
    expect(await without).toBeDefined();
    expect(custom.id).toBe('custom');
    expect(firstMessages()[1]?.content).not.toContain('custom-model');
  });

  it('passes recallOptions through to the same recaller the experiment arm uses', async () => {
    // `createPipeline` accepted `recallOptions` beside `recallProvider`, but no test read the
    // field, so a silently dropped argument would have kept the default threshold and topK while
    // every other recall test still passed. Pin both: the threshold decides which columns survive
    // and topK caps how many, and the surviving set has to match the direct experiment call.
    const kept = await vectorLinkedColumns(QUESTION, SCHEMA, hash, { threshold: 0.7 });
    expect(kept.length).toBeGreaterThan(0);

    const { provider: strictProvider } = capturingProvider();
    const strict = await createPipeline({
      provider: strictProvider,
      recallProvider: hash,
      recallOptions: { threshold: 0.99 },
    }).ask({ question: QUESTION, schema: SCHEMA });
    expect(strict.linked.filter((column) => column.recalledBy.includes('vector'))).toEqual([]);

    const { provider: openProvider } = capturingProvider();
    const open = await createPipeline({
      provider: openProvider,
      recallProvider: hash,
      recallOptions: { threshold: 0.7 },
    }).ask({ question: QUESTION, schema: SCHEMA });
    expect(
      open.linked
        .filter((column) => column.recalledBy.includes('vector'))
        .map((column) => `${column.table}.${column.column}`),
    ).toEqual(kept.map((column) => `${column.table}.${column.column}`));

    // A flat provider scores every column identically, so only `topK` can separate the arms.
    const flat: EmbeddingProvider = {
      id: 'flat',
      model: 'flat',
      dimensions: 2,
      async embed(request) {
        return { vectors: request.texts.map(() => [1, 0]), model: 'flat', dimensions: 2 };
      },
    };
    const many = await createPipeline({ provider: capturingProvider().provider, recallProvider: flat }).ask({
      question: QUESTION,
      schema: SCHEMA,
    });
    const one = await createPipeline({
      provider: capturingProvider().provider,
      recallProvider: flat,
      recallOptions: { topK: 1 },
    }).ask({ question: QUESTION, schema: SCHEMA });
    expect(many.linked.filter((column) => column.recalledBy.includes('vector'))).toHaveLength(4);
    expect(one.linked.filter((column) => column.recalledBy.includes('vector'))).toHaveLength(1);
  });
});
