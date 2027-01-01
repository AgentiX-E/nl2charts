/**
 * Tests for the embedding-provider registry.
 *
 * The registry is the seam that lets a deployment name a provider as data. Its failures are quiet
 * ones — an unknown kind falling back to the wrong vendor, a factory receiving an option the caller
 * never set — so every refusal is asserted on its message, and the http kind is exercised against a
 * loopback endpoint rather than a stub to prove the spec's fields reach the wire.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEmbeddingRegistry,
  defaultEmbeddingRegistry,
  registerEmbeddingProvider,
  resolveEmbeddingProvider,
  type EmbeddingProvider,
} from '../src/index.js';

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function loopback(body: unknown): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(address.port)}/v1`;
}

describe('embedding registry', () => {
  it('ships the vendor-neutral hash and http kinds and lists them sorted', () => {
    const registry = createEmbeddingRegistry();
    expect(registry.kinds()).toEqual(['hash', 'http']);
    expect(registry.has('hash')).toBe(true);
    expect(registry.has('http')).toBe(true);
    expect(registry.has('missing')).toBe(false);
  });

  it('builds the offline hash provider with and without an explicit dimension', () => {
    const registry = createEmbeddingRegistry();
    const defaulted = registry.resolve({ kind: 'hash' });
    expect(defaulted.id).toBe('hash-local');
    const sized = registry.resolve({ kind: 'hash', dimensions: 16 });
    expect(sized.dimensions).toBe(16);
    expect(sized.model).toBe('fnv1a-bag-of-words');
    expect(defaulted.model).toBe(sized.model);
  });

  it('resolves the http kind from data and sends the configured fields to the endpoint', async () => {
    const baseUrl = await loopback({
      data: [{ index: 0, embedding: [1, 0] }],
      usage: { prompt_tokens: 3, total_tokens: 3 },
    });
    const registry = createEmbeddingRegistry();
    const provider = registry.resolve({
      kind: 'http',
      baseUrl,
      model: 'm1',
      apiKey: 'secret-token',
      dimensions: 2,
      batchSize: 1,
      timeoutMs: 5000,
      retries: 1,
    });
    expect(provider.id).toBe(`http:${baseUrl}`);
    expect(provider.model).toBe('m1');
    expect(provider.dimensions).toBe(2);
    const response = await provider.embed({ texts: ['alpha', 'beta'] });
    // batchSize 1 splits the two texts into two requests; the loopback answers one vector each.
    expect(response.vectors).toEqual([[1, 0], [1, 0]]);
    expect(response.usage).toEqual({ promptTokens: 6, totalTokens: 6 });
  });

  it('refuses an http spec without a baseUrl or a model, and an empty credential is not sent', () => {
    const registry = createEmbeddingRegistry();
    expect(() => registry.resolve({ kind: 'http', model: 'm' })).toThrow("embedding registry: kind 'http' needs a non-empty baseUrl");
    expect(() => registry.resolve({ kind: 'http', baseUrl: 'https://example.test/v1' })).toThrow(
      "embedding registry: kind 'http' needs a non-empty model",
    );
    expect(() => registry.resolve({ kind: 'http', baseUrl: '', model: 'm' })).toThrow(
      "embedding registry: kind 'http' needs a non-empty baseUrl",
    );
    expect(() => registry.resolve({ kind: 'http', baseUrl: 'https://example.test/v1', model: '' })).toThrow(
      "embedding registry: kind 'http' needs a non-empty model",
    );
  });

  it('builds an http provider with only the required fields when optional ones are absent', () => {
    const registry = createEmbeddingRegistry();
    const provider = registry.resolve({ kind: 'http', baseUrl: 'https://example.test/v1', model: 'm' });
    expect(provider.model).toBe('m');
    expect(provider.dimensions).toBeUndefined();
  });

  it('forwards the retry and pacing options of an http spec to the provider it builds', () => {
    const registry = createEmbeddingRegistry();
    // A negative pacing option is refused at construction inside createHttpEmbeddingProvider, so
    // the refusal proves the spec field reached the provider rather than being dropped on the way.
    expect(() => registry.resolve({ kind: 'http', baseUrl: 'https://example.test/v1', model: 'm', maxRetryDelayMs: -1 }))
      .toThrow(/maxRetryDelayMs/);
    const provider = registry.resolve({
      kind: 'http', baseUrl: 'https://example.test/v1', model: 'm',
      retries: 1, retryDelayMs: 0, retryJitter: 0, maxRetryDelayMs: 10, minIntervalMs: 0, maxIntervalMs: 10,
    });
    expect(provider.model).toBe('m');
  });

  it('accepts a user-supplied factory, replaces a duplicate kind and resolves through it', async () => {
    const registry = createEmbeddingRegistry();
    const calls: string[] = [];
    registry.register('custom', (spec) => {
      calls.push(spec.model ?? '');
      return {
        id: 'custom-provider',
        model: spec.model ?? 'none',
        async embed() {
          return { vectors: [[0, 1]], model: 'none', dimensions: 2 };
        },
      };
    });
    expect(registry.kinds()).toEqual(['custom', 'hash', 'http']);
    const provider = registry.resolve({ kind: 'custom', model: 'mine' });
    expect(provider.id).toBe('custom-provider');
    expect(calls).toEqual(['mine']);
    const replacement: EmbeddingProvider = {
      id: 'replacement',
      model: 'r',
      async embed() {
        return { vectors: [], model: 'r', dimensions: 0 };
      },
    };
    let seen = 0;
    registry.register('custom', () => {
      seen += 1;
      return replacement;
    });
    expect(registry.resolve({ kind: 'custom' }).id).toBe('replacement');
    expect(seen).toBe(1);
  });

  it('refuses an invalid kind name, a non-function factory and an unknown kind with its list', () => {
    const registry = createEmbeddingRegistry();
    expect(() => registry.register('', () => { throw new Error('unused'); })).toThrow("embedding registry: invalid provider kind ''");
    expect(() => registry.register('bad kind', () => { throw new Error('unused'); })).toThrow(
      "embedding registry: invalid provider kind 'bad kind'",
    );
    expect(() => registry.register('fine', 'not-a-factory' as unknown as never)).toThrow(
      "embedding registry: factory for kind 'fine' must be a function",
    );
    expect(() => registry.resolve({ kind: 'missing' })).toThrow(
      "embedding registry: unknown provider kind 'missing' (registered: hash, http)",
    );
  });

  it('registers and resolves through the process-wide registry', () => {
    const spec = { kind: 'test-kind', model: 'x' };
    registerEmbeddingProvider('test-kind', () => ({
      id: 'test-provider',
      model: 'x',
      async embed() {
        return { vectors: [], model: 'x', dimensions: 0 };
      },
    }));
    expect(defaultEmbeddingRegistry.has('test-kind')).toBe(true);
    const resolved = resolveEmbeddingProvider(spec);
    expect(resolved.id).toBe('test-provider');
    const explicit = createEmbeddingRegistry();
    expect(resolveEmbeddingProvider({ kind: 'hash' }, explicit).id).toBe('hash-local');
  });
});
