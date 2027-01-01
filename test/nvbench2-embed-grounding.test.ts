import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider, EmbeddingRequest, EmbeddingResponse } from '@agentix-e/nl2charts-ai';
import {
  ZHIPU_EMBEDDING_BASE_URL,
  ZHIPU_EMBEDDING_MODEL,
} from '../eval/providers.js';
import {
  columnTextOf,
  embeddingGroundings,
  embeddingProviderFromEnv,
  meteringEmbeddingProvider,
} from '../eval/nvbench2/embed-grounding.js';
import type { SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['alpha', 'beta'],
  types: { alpha: 'quantitative', beta: 'category' },
};

/** A provider with canned vectors, keyed by text, so the tier's arithmetic is pinned exactly. */
function canned(vectors: ReadonlyMap<string, readonly number[]>): EmbeddingProvider {
  return {
    id: 'canned',
    model: 'canned',
    dimensions: 2,
    async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
      return {
        vectors: request.texts.map((text) => vectors.get(text) ?? []),
        model: 'canned',
        dimensions: 2,
      };
    },
  };
}

describe('columnTextOf', () => {
  it('spaces a snake_case or camelCase name and keeps a joined name whole', () => {
    expect(columnTextOf('paper_id')).toBe('paper id');
    expect(columnTextOf('authOrder')).toBe('auth order');
    expect(columnTextOf('authorder')).toBe('authorder');
  });

  it('returns an empty name unchanged', () => {
    expect(columnTextOf('')).toBe('');
  });
});

describe('embeddingProviderFromEnv', () => {
  it('uses the deterministic hash provider for hash mode and for auto with no key', () => {
    expect(embeddingProviderFromEnv({ NVBENCH2_EMBEDDING: 'hash' }).id).toBe('hash-local');
    expect(embeddingProviderFromEnv({}).id).toBe('hash-local');
    expect(embeddingProviderFromEnv({ NVBENCH2_EMBEDDING: 'auto' }).id).toBe('hash-local');
    expect(embeddingProviderFromEnv({ NVBENCH2_EMBEDDING: '' }).id).toBe('hash-local');
  });

  it('builds the Zhipu embedding-3 provider when a key is present', () => {
    const auto = embeddingProviderFromEnv({ ZHIPU_API_KEY: 'k' });
    expect(auto.id).toBe(`http:${ZHIPU_EMBEDDING_BASE_URL}`);
    expect(auto.model).toBe(ZHIPU_EMBEDDING_MODEL);
    const explicit = embeddingProviderFromEnv({
      NVBENCH2_EMBEDDING: 'zhipu',
      NVBENCH2_EMBEDDING_API_KEY: 'k2',
      NVBENCH2_EMBEDDING_BASE_URL: 'https://example.test/v1',
      NVBENCH2_EMBEDDING_MODEL: 'embedding-3',
    });
    expect(explicit.id).toBe('http:https://example.test/v1');
    expect(explicit.model).toBe('embedding-3');
  });

  it('refuses an explicit zhipu mode without a key and an unknown mode', () => {
    expect(() => embeddingProviderFromEnv({ NVBENCH2_EMBEDDING: 'zhipu' })).toThrow(
      'NVBENCH2_EMBEDDING=zhipu needs ZHIPU_API_KEY (or NVBENCH2_EMBEDDING_API_KEY)',
    );
    expect(() => embeddingProviderFromEnv({ NVBENCH2_EMBEDDING: 'openai' })).toThrow(
      "NVBENCH2_EMBEDDING must be one of off, auto, config, hash, zhipu; got 'openai'",
    );
  });
});

describe('embeddingGroundings', () => {
  it('returns no map for no input without asking the provider', async () => {
    let calls = 0;
    const provider: EmbeddingProvider = {
      id: 'counting',
      model: 'counting',
      async embed(request) {
        calls += 1;
        return { vectors: request.texts.map(() => [0, 0]), model: 'counting', dimensions: 2 };
      },
    };
    expect(await embeddingGroundings([], provider)).toEqual([]);
    expect(calls).toBe(0);
  });

  it('adds a semantic mention for a column the question paraphrases', async () => {
    const provider = canned(new Map<string, readonly number[]>([
      ['how big', [1, 0]],
      ['alpha', [0.98, 0.2]],
      ['beta', [0, 1]],
    ]));
    const [grounding] = await embeddingGroundings([{ question: 'how big', schema: SCHEMA }], provider);
    expect(grounding?.byField.get('alpha')?.[0]?.kind).toBe('semantic');
    expect(grounding?.byField.has('beta')).toBe(false);
    expect(grounding?.cues).toEqual({ aggregates: [], marks: [], bin: false, groupBy: false, filters: [] });
  });

  it('keeps the lexical mention when the question names the column', async () => {
    const provider = canned(new Map<string, readonly number[]>([
      ['alpha by beta', [1, 0]],
      ['alpha', [0.9, 0.44]],
      ['beta', [0.9, 0.44]],
    ]));
    const input = { question: 'alpha by beta', schema: SCHEMA };
    const [grounding] = await embeddingGroundings([input], provider);
    expect(grounding?.byField.get('alpha')?.[0]).toEqual({ field: 'alpha', kind: 'exact-name', score: 1 });
    expect(grounding?.byField.get('beta')?.[0]).toEqual({ field: 'beta', kind: 'exact-name', score: 1 });
  });

  it('embeds each distinct text once across questions sharing a table', async () => {
    const seen: string[][] = [];
    const provider: EmbeddingProvider = {
      id: 'recording',
      model: 'recording',
      async embed(request) {
        seen.push([...request.texts]);
        return {
          vectors: request.texts.map((text) => (text === 'first question' ? [1, 0] : [0, 0])),
          model: 'recording',
          dimensions: 2,
        };
      },
    };
    const out = await embeddingGroundings(
      [
        { question: 'first question', schema: SCHEMA },
        { question: 'second question', schema: SCHEMA },
      ],
      provider,
    );
    expect(out).toHaveLength(2);
    expect(seen).toEqual([['first question', 'alpha', 'beta', 'second question']]);
  });

  it('refuses a short vector batch', async () => {
    const provider: EmbeddingProvider = {
      id: 'short',
      model: 'short',
      async embed() {
        return { vectors: [[0, 0]], model: 'short', dimensions: 2 };
      },
    };
    await expect(embeddingGroundings([{ question: 'q', schema: SCHEMA }], provider)).rejects.toThrow(
      'embedding: expected 3 vectors, got 1',
    );
  });
});

describe('meteringEmbeddingProvider', () => {
  it('forwards the provider surface and options and counts usage the endpoint reported', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const base: EmbeddingProvider = {
      id: 'base',
      model: 'base-model',
      dimensions: 2,
      async embed(request, options) {
        seen.push(options?.signal);
        return {
          vectors: request.texts.map(() => [1, 0]),
          model: 'base-model',
          dimensions: 2,
          usage: { promptTokens: request.texts.length * 3, totalTokens: request.texts.length * 3 },
        };
      },
    };
    const { provider, meter } = meteringEmbeddingProvider(base);
    expect(provider.id).toBe('base');
    expect(provider.model).toBe('base-model');
    expect(provider.dimensions).toBe(2);
    expect(meter()).toEqual({ calls: 0, texts: 0, promptTokens: 0, totalTokens: 0, reported: false });
    const controller = new AbortController();
    const response = await provider.embed({ texts: ['a', 'b'], purpose: 'retrieval-query' }, { signal: controller.signal });
    expect(response.vectors).toEqual([[1, 0], [1, 0]]);
    expect(seen).toEqual([controller.signal]);
    expect(meter()).toEqual({ calls: 1, texts: 2, promptTokens: 6, totalTokens: 6, reported: true });
  });

  it('keeps an undeclared dimension undeclared and leaves usage unreported when the provider omits it', async () => {
    const base: EmbeddingProvider = {
      id: 'plain',
      model: 'plain',
      async embed(request) {
        return { vectors: request.texts.map(() => [1]), model: 'plain', dimensions: 1 };
      },
    };
    const { provider, meter } = meteringEmbeddingProvider(base);
    expect('dimensions' in provider).toBe(false);
    await provider.embed({ texts: ['a'] });
    await provider.embed({ texts: ['a'] });
    expect(meter()).toEqual({ calls: 2, texts: 2, promptTokens: 0, totalTokens: 0, reported: false });
  });
});

describe('embeddingProviderFromEnv off mode', () => {
  it('refuses to build a provider when the tier is switched off', () => {
    expect(() => embeddingProviderFromEnv({ NVBENCH2_EMBEDDING: 'off' })).toThrow(
      'embeddingProviderFromEnv: the embedding tier is off (NVBENCH2_EMBEDDING=off)',
    );
  });
});
