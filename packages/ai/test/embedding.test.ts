/**
 * Tests for the embedding provider contract.
 *
 * Every HTTP test here puts a real `http.Server` on a loopback port and lets the provider
 * speak real HTTP to it. Nothing stubs our own code: an embedding endpoint's classic silent
 * failures — vectors returned out of order, a short batch, mismatched dimensions — have to be
 * caught on the wire, because that is the only place they occur.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cosine,
  createHashEmbeddingProvider,
  createHttpEmbeddingProvider,
  parseEmbeddingBody,
  rankByEmbedding,
  withEmbeddingCache,
  type EmbeddingProvider,
} from '../src/index.js';

interface EmbeddingServerReply {
  readonly status?: number;
  readonly raw?: string;
  readonly headers?: Record<string, string>;
}

interface SeenRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

const openServers: { close(): Promise<void> }[] = [];

async function embeddingEndpoint(reply: (request: SeenRequest, index: number) => EmbeddingServerReply): Promise<{ url: string; requests: SeenRequest[] }> {
  const requests: SeenRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>; } catch { body = {}; }
      const seen: SeenRequest = { path: request.url ?? '', authorization: request.headers.authorization, body };
      requests.push(seen);
      const answer = reply(seen, requests.length - 1);
      response.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
      response.end(answer.raw ?? JSON.stringify({ data: [], model: body.model ?? 'm' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  openServers.push({ close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))) });
  return { url: `http://127.0.0.1:${String(address.port)}/v1`, requests };
}

afterEach(async () => {
  while (openServers.length > 0) await openServers.pop()!.close();
});

function embeddingBody(vectors: readonly (readonly number[])[], model = 'emb-1'): string {
  return JSON.stringify({
    model,
    data: vectors.map((vector, index) => ({ index, embedding: vector })),
    usage: { prompt_tokens: 12, total_tokens: 12 },
  });
}

describe('createHttpEmbeddingProvider', () => {
  it('sends the input batch and returns vectors in request order', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1, 0], [0, 1]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, apiKey: 'k', model: 'emb-1' });
    const response = await provider.embed({ texts: ['a', 'b'] });
    expect(response.vectors).toEqual([[1, 0], [0, 1]]);
    expect(response.dimensions).toBe(2);
    expect(endpoint.requests[0]!.path).toBe('/v1/embeddings');
    expect(endpoint.requests[0]!.authorization).toBe('Bearer k');
    expect(endpoint.requests[0]!.body.input).toEqual(['a', 'b']);
  });

  it('splits a large input into endpoint-sized batches and concatenates in request order', async () => {
    // Zhipu embedding-3 refuses an `input` array over 64 (code 1214). `buildSemanticIndex` sends a
    // whole profile vocabulary in one call, so the provider — not each caller — must chunk. A real
    // HTTP server counts the requests, so a provider that still sends one oversized batch fails here.
    const endpoint = await embeddingEndpoint((request) => {
      const input = request.body.input as string[];
      // Encode the text itself, not the in-batch index, so the assertion tracks global order
      // across batches rather than each batch's local numbering.
      return { raw: embeddingBody(input.map((text) => [Number(text.slice(1)), 1])) };
    });
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1', batchSize: 64 });
    const texts = Array.from({ length: 130 }, (_, index) => `v${String(index)}`);
    const reply = await provider.embed({ texts });
    expect(reply.vectors).toHaveLength(130);
    expect(reply.vectors[0]).toEqual([0, 1]);
    expect(reply.vectors[129]).toEqual([129, 1]);
    expect(endpoint.requests).toHaveLength(3);
    for (const request of endpoint.requests) {
      expect((request.body.input as string[]).length).toBeLessThanOrEqual(64);
    }
    expect((endpoint.requests[0]!.body.input as string[])[0]).toBe('v0');
    expect((endpoint.requests[2]!.body.input as string[]).at(-1)).toBe('v129');
  });

  it('refuses a non-positive or fractional batch size', () => {
    // A zero batch size would loop forever and a fractional one would send a ragged request; both
    // are configuration errors, refused at construction rather than hangs at embed time.
    expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', batchSize: 0 })).toThrow(/batchSize/);
    expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', batchSize: 1.5 })).toThrow(/batchSize/);
    expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', batchSize: -2 })).toThrow(/batchSize/);
  });

  it('refuses a non-positive or fractional retry count and a bad declared dimension', () => {
    // `retries` is total attempts: zero would skip the HTTP call and report "endpoint returned 0",
    // which reads as a server fault instead of a misconfigured provider. A declared dimension that
    // is not a positive integer could never match a returned vector and was sent to the endpoint
    // only to fail there. Both are configuration errors and are refused at construction.
    for (const retries of [0, -1, 1.5]) {
      expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', retries })).toThrow(/retries/);
    }
    for (const dimensions of [0, -8, 1.5]) {
      expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', dimensions })).toThrow(/dimensions/);
    }
  });

  it('defaults the batch size to the endpoint limit when not configured', async () => {
    const endpoint = await embeddingEndpoint((request) => {
      const input = request.body.input as string[];
      return { raw: embeddingBody(input.map((_, index) => [index, 1])) };
    });
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    await provider.embed({ texts: Array.from({ length: 65 }, (_, index) => `v${String(index)}`) });
    // 64 is the provider limit: a default of 65 would be refused with code 1214 on the wire.
    expect(endpoint.requests).toHaveLength(2);
    expect((endpoint.requests[0]!.body.input as string[]).length).toBe(64);
    expect((endpoint.requests[1]!.body.input as string[]).length).toBe(1);
  });

  it('BUG GUARD: reorders a batch the endpoint returned out of order', async () => {
    const outOfOrder = JSON.stringify({
      model: 'emb-1',
      data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }],
    });
    const endpoint = await embeddingEndpoint(() => ({ raw: outOfOrder }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    const response = await provider.embed({ texts: ['first', 'second'] });
    expect(response.vectors).toEqual([[1, 0], [0, 1]]);
  });

  it('BUG GUARD: rejects a short batch instead of silently mispairing vectors', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1, 0]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    await expect(provider.embed({ texts: ['a', 'b'] })).rejects.toThrow(/expected 2 vectors, got 1/i);
  });

  it('BUG GUARD: rejects dimension drift inside one batch', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1, 0], [0, 1, 0]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    await expect(provider.embed({ texts: ['a', 'b'] })).rejects.toThrow(/dimension/i);
  });

  it('BUG GUARD: rejects a reply whose width contradicts the declared dimensions', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1, 0]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1', dimensions: 3 });
    await expect(provider.embed({ texts: ['a'] })).rejects.toThrow(/dimensions/i);
  });

  it('passes the dimensions field only when configured', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1, 0, 0]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1', dimensions: 3 });
    await provider.embed({ texts: ['a'] });
    expect(endpoint.requests[0]!.body.dimensions).toBe(3);
  });

  it('omits authorization when no key is configured', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    await provider.embed({ texts: ['a'] });
    expect(endpoint.requests[0]!.authorization).toBeUndefined();
  });

  it('reports token usage when the endpoint supplies it', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.usage?.promptTokens).toBe(12);
    expect(response.usage?.totalTokens).toBe(12);
  });

  it('retries a rate-limited response and honours the attempt count', async () => {
    const endpoint = await embeddingEndpoint((_request, index) =>
      index === 0 ? { status: 429 } : { raw: embeddingBody([[1]]) });
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 2, retryDelayMs: 0,
      random: () => 0.5, sleep: async () => {},
    });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.vectors).toEqual([[1]]);
    expect(endpoint.requests).toHaveLength(2);
  });

  it('honours a Retry-After header before retrying a rate-limited request', async () => {
    const endpoint = await embeddingEndpoint((_request, index) => index === 0
      ? { status: 429, headers: { 'retry-after': '3' } }
      : { raw: embeddingBody([[1]]) });
    const sleeps: number[] = [];
    let clock = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 2, retryDelayMs: 10,
      random: () => 0, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, now: () => clock,
    });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.vectors).toEqual([[1]]);
    // The header asks for three seconds; the 10 ms exponential backoff is overridden by it.
    expect(sleeps).toEqual([3000]);
  });

  it('honours an HTTP-date Retry-After and caps every wait at maxRetryDelayMs', async () => {
    const endpoint = await embeddingEndpoint((_request, index) => index === 0
      ? { status: 429, headers: { 'retry-after': new Date(5_000).toUTCString() } }
      : { raw: embeddingBody([[1]]) });
    const sleeps: number[] = [];
    let clock = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 2, retryDelayMs: 10, maxRetryDelayMs: 2000,
      random: () => 0, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, now: () => clock,
    });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.vectors).toEqual([[1]]);
    // The date is five seconds ahead of the clock, and the cap trims the wait to two.
    expect(sleeps).toEqual([2000]);
  });

  it('falls back to exponential backoff on an unusable Retry-After header', async () => {
    const endpoint = await embeddingEndpoint((_request, index) => index === 0
      ? { status: 503, headers: { 'retry-after': 'soon' } }
      : { raw: embeddingBody([[1]]) });
    const sleeps: number[] = [];
    let clock = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 3, retryDelayMs: 100, retryJitter: 0,
      random: () => 0, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, now: () => clock,
    });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.vectors).toEqual([[1]]);
    expect(sleeps).toEqual([100]);
  });

  it('paces consecutive batch requests by minIntervalMs', async () => {
    const endpoint = await embeddingEndpoint((request) => ({
      raw: embeddingBody((request.body.input as string[]).map(() => [1])),
    }));
    const sleeps: number[] = [];
    let clock = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', batchSize: 1, minIntervalMs: 150,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; }, now: () => clock,
    });
    await provider.embed({ texts: ['a', 'b', 'c'] });
    expect(endpoint.requests).toHaveLength(3);
    // The first request goes out immediately; the next two wait one spacing each.
    expect(sleeps).toEqual([150, 150]);
  });

  it('widens the pacing after a 429 so later requests stop hammering the rate limit', async () => {
    const seen: number[] = [];
    let clock = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: 'http://127.0.0.1:1/v1', model: 'emb-1', batchSize: 1, minIntervalMs: 100, maxIntervalMs: 600,
      retries: 2, retryDelayMs: 10, retryJitter: 0, random: () => 0,
      sleep: async (ms) => { clock += ms; }, now: () => clock,
      fetchImpl: async () => {
        seen.push(clock);
        if (seen.length === 1) return new Response('{}', { status: 429 });
        return new Response(embeddingBody([[1]]), { status: 200 });
      },
    });
    await provider.embed({ texts: ['a', 'b', 'c'] });
    // Request 1 at 0 ms gets 429: the spacing widens from 100 ms to 250 ms (double the floor, and
    // at least the 250 ms grown floor) and the retry waits out its backoff. The remaining requests
    // are spaced by the widened interval, not the original floor.
    expect(seen[0]).toBe(0);
    expect(seen[1]! - seen[0]!).toBeGreaterThanOrEqual(10);
    expect(seen[2]! - seen[1]!).toBeGreaterThanOrEqual(250);
  });

  it('refuses a negative or fractional pacing option and a non-positive cap', () => {
    for (const minIntervalMs of [-1, 1.5]) {
      expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', minIntervalMs })).toThrow(/minIntervalMs/);
    }
    for (const maxIntervalMs of [-1, 0.5]) {
      expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', maxIntervalMs })).toThrow(/maxIntervalMs/);
    }
    for (const maxRetryDelayMs of [-1, 0.5]) {
      expect(() => createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', maxRetryDelayMs })).toThrow(/maxRetryDelayMs/);
    }
  });

  it('stops after the configured retries are exhausted', async () => {
    const endpoint = await embeddingEndpoint(() => ({ status: 503 }));
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 2, retryDelayMs: 0,
      random: () => 0.5, sleep: async () => {},
    });
    await expect(provider.embed({ texts: ['a'] })).rejects.toThrow(/503/);
    // `retries` is the total number of attempts (same contract as LlmProvider): two tries here.
    expect(endpoint.requests).toHaveLength(2);
  });

  it('does not retry a malformed request status', async () => {
    const endpoint = await embeddingEndpoint(() => ({ status: 400 }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1', retries: 3 });
    await expect(provider.embed({ texts: ['a'] })).rejects.toThrow(/400/);
    expect(endpoint.requests).toHaveLength(1);
  });

  it('exposes a stable id and model', () => {
    const provider = createHttpEmbeddingProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'emb-1' });
    expect(provider.id).toMatch(/http/);
    expect(provider.model).toBe('emb-1');
  });
});

describe('createHashEmbeddingProvider', () => {
  it('is deterministic and dimension-stable', async () => {
    const provider = createHashEmbeddingProvider({ dimensions: 32 });
    const first = await provider.embed({ texts: ['the quick brown fox'] });
    const second = await provider.embed({ texts: ['the quick brown fox'] });
    expect(first.vectors[0]).toEqual(second.vectors[0]);
    expect(first.vectors[0]).toHaveLength(32);
    expect(first.dimensions).toBe(32);
  });

  it('L2-normalises a non-empty vector', async () => {
    const provider = createHashEmbeddingProvider({ dimensions: 64 });
    const response = await provider.embed({ texts: ['alpha beta gamma delta'] });
    const norm = Math.sqrt((response.vectors[0]!).reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 6);
  });

  it('returns a zero vector for empty text', async () => {
    const provider = createHashEmbeddingProvider({ dimensions: 16 });
    const response = await provider.embed({ texts: [''] });
    expect(response.vectors[0]!.every((value) => value === 0)).toBe(true);
  });

  it('gives a higher cosine to texts that share tokens', async () => {
    const provider = createHashEmbeddingProvider({ dimensions: 256 });
    const response = await provider.embed({ texts: ['show the total revenue by region', 'show total revenue per region', 'deploy kubernetes cluster'] });
    const [a, b, c] = response.vectors as [readonly number[], readonly number[], readonly number[]];
    expect(cosine(a!, b!)).toBeGreaterThan(cosine(a!, c!));
  });

  it('uses a documented default id/model/dimension when no options are given', async () => {
    const provider = createHashEmbeddingProvider();
    expect(provider.id).toBeTruthy();
    const response = await provider.embed({ texts: ['x'] });
    expect(response.vectors[0]).toHaveLength(provider.dimensions!);
  });
});

describe('cosine', () => {
  it('is 1 for identical directions and 0 for orthogonal vectors', () => {
    expect(cosine([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0, 10);
  });

  it('is 0 when either vector is all zero (defined, not NaN)', () => {
    expect(cosine([0, 0], [1, 2])).toBe(0);
    expect(cosine([1, 2], [0, 0])).toBe(0);
  });

  it('rejects mismatched dimensions rather than computing a wrong score', () => {
    expect(() => cosine([1, 2], [1, 2, 3])).toThrow(/dimension/i);
  });
});

describe('rankByEmbedding', () => {
  it('ranks by cosine and returns the top k with indices', () => {
    const query = [1, 0];
    const documents = [[0, 1], [1, 0], [0.9, 0.1]];
    const ranked = rankByEmbedding(query, documents, 2);
    expect(ranked.map((row) => row.index)).toEqual([1, 2]);
    expect(ranked[0]!.score).toBeCloseTo(1, 10);
  });

  it('breaks ties by ascending index so the order is deterministic', () => {
    const ranked = rankByEmbedding([1, 0], [[1, 0], [1, 0], [1, 0]], 3);
    expect(ranked.map((row) => row.index)).toEqual([0, 1, 2]);
  });

  it('clamps k to the document count and returns empty for k=0', () => {
    expect(rankByEmbedding([1, 0], [[1, 0]], 5)).toHaveLength(1);
    expect(rankByEmbedding([1, 0], [[1, 0]], 0)).toEqual([]);
  });

  it('accepts a custom provider through the EmbeddingProvider contract', async () => {
    const provider: EmbeddingProvider = createHashEmbeddingProvider({ dimensions: 16 });
    const response = await provider.embed({ texts: ['a', 'b'] });
    expect(response.vectors).toHaveLength(2);
  });
});

/** Wire-body and transport edge cases that pin the defensive branches. */
describe('response parsing edge cases', () => {
  const parse = parseEmbeddingBody;

  it('rejects malformed JSON', () => {
    expect(() => parse('{oops', 1)).toThrow(/malformed JSON/i);
  });

  it('rejects a body with no data array', () => {
    expect(() => parse('{}', 1)).toThrow(/no data array/i);
  });

  it('rejects a malformed data record (null / non-object)', () => {
    expect(() => parse('{"data":[null]}', 1)).toThrow(/malformed data record/i);
  });

  it('falls back to positional index when a record omits index', () => {
    const body = JSON.stringify({ data: [{ embedding: [1] }, { embedding: [0] }] });
    expect(parse(body, 2).vectors).toEqual([[1], [0]]);
  });

  it('rejects a vector that is not an array of finite numbers', () => {
    // 1e999 parses as Infinity in JSON, which is finite-failing without being invalid JSON.
    expect(() => parse('{"data":[{"index":0,"embedding":[1,1e999]}]}', 1)).toThrow(/finite numbers/i);
    expect(() => parse('{"data":[{"index":0,"embedding":"nope"}]}', 1)).toThrow(/finite numbers/i);
  });

  it('BUG GUARD: rejects duplicate indices that would silently misattach a vector', () => {
    const body = JSON.stringify({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [0] }] });
    expect(() => parse(body, 2)).toThrow(/index/i);
  });

  it('BUG GUARD: rejects an out-of-range index even when the record count matches', () => {
    const body = JSON.stringify({ data: [{ index: 0, embedding: [1] }, { index: 5, embedding: [0] }] });
    expect(() => parse(body, 2)).toThrow(/index/i);
  });

  it('BUG GUARD: rejects a fractional or non-numeric explicit index instead of reordering by position', () => {
    expect(() => parse(JSON.stringify({ data: [{ index: 1.5, embedding: [1] }, { index: 0, embedding: [0] }] }), 2)).toThrow(/index/i);
    expect(() => parse(JSON.stringify({ data: [{ index: 'x', embedding: [1] }] }), 1)).toThrow(/index/i);
  });

  it('fills a partial omitted index from record position without colliding with explicit indices', () => {
    const body = JSON.stringify({ data: [{ embedding: [1] }, { index: 1, embedding: [0] }] });
    expect(parse(body, 2).vectors).toEqual([[1], [0]]);
  });

  it('usage: no usage object, or a non-object usage, yields undefined', () => {
    expect(parse('{"data":[{"index":0,"embedding":[1]}]}', 1).usage).toBeUndefined();
    expect(parse('{"data":[{"index":0,"embedding":[1]}],"usage":"x"}', 1).usage).toBeUndefined();
  });

  it('usage: total_tokens falls back to prompt_tokens when absent', () => {
    const body = JSON.stringify({ data: [{ index: 0, embedding: [1] }], usage: { prompt_tokens: 5 } });
    expect(parse(body, 1).usage).toEqual({ promptTokens: 5, totalTokens: 5 });
  });

  it('usage: a non-numeric prompt_tokens yields undefined', () => {
    const body = JSON.stringify({ data: [{ index: 0, embedding: [1] }], usage: { prompt_tokens: 'x', total_tokens: 5 } });
    expect(parse(body, 1).usage).toBeUndefined();
  });

  it('usage: null usage object yields undefined', () => {
    const body = JSON.stringify({ data: [{ index: 0, embedding: [1] }], usage: null });
    expect(parse(body, 1).usage).toBeUndefined();
  });
});

describe('HTTP transport edge cases', () => {
  it('propagates a caller abort before the request leaves', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    const controller = new AbortController();
    controller.abort();
    await expect(provider.embed({ texts: ['a'] }, { signal: controller.signal })).rejects.toThrow();
  });

  it('retries a fetch rejection while the caller has not aborted', async () => {
    let calls = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: 'http://127.0.0.1:1/v1', model: 'emb-1', retries: 2, retryDelayMs: 0,
      random: () => 0.5, sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new Error('socket reset');
        return new Response(embeddingBody([[1]]), { status: 200 });
      },
    });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.vectors).toEqual([[1]]);
    expect(calls).toBe(2);
  });

  it('an empty batch skips the dimension check even when dimensions are declared', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: '{"data":[],"model":"emb-1"}' }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1', dimensions: 3 });
    const response = await provider.embed({ texts: [] });
    expect(response.vectors).toEqual([]);
    expect(response.dimensions).toBe(0);
    expect(endpoint.requests).toHaveLength(0);
  });

  it('uses the real timer and jitter paths when no injection is provided', async () => {
    const endpoint = await embeddingEndpoint((_request, index) =>
      index === 0 ? { status: 429 } : { raw: embeddingBody([[1]]) });
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 2, retryDelayMs: 1,
      random: () => 0.75,
    });
    const response = await provider.embed({ texts: ['a'] });
    expect(response.vectors).toEqual([[1]]);
    expect(endpoint.requests).toHaveLength(2);
  });
});

describe('signal and lifecycle branches', () => {
  it('wires and removes a live caller signal on a successful request', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1]]) }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    const controller = new AbortController();
    const response = await provider.embed({ texts: ['a'] }, { signal: controller.signal });
    expect(response.vectors).toEqual([[1]]);
  });

  it('propagates an abort that happens mid-flight rather than retrying it', async () => {
    let calls = 0;
    const endpoint = await embeddingEndpoint(() => ({ raw: embeddingBody([[1]]), status: 200 }));
    const provider = createHttpEmbeddingProvider({
      baseUrl: endpoint.url, model: 'emb-1', retries: 3,
      fetchImpl: async (_url, init): Promise<Response> => {
        calls += 1;
        // Abort synchronously inside the fetch call: the provider has already wired its listener
        // before calling fetchImpl, so this ordering is deterministic. A timer-driven abort raced
        // the local endpoint's response and occasionally let the call resolve before the abort.
        controller.abort();
        if (init?.signal?.aborted !== true) throw new Error('caller signal was not forwarded');
        throw new Error('aborted');
      },
    });
    const controller = new AbortController();
    await expect(provider.embed({ texts: ['a'] }, { signal: controller.signal })).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('stops between batches when the caller aborts after the first one', async () => {
    const controller = new AbortController();
    let calls = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: 'http://127.0.0.1:1/v1', model: 'emb-1', batchSize: 1,
      fetchImpl: async () => {
        calls += 1;
        const response = new Response(embeddingBody([[1]]), { status: 200 });
        controller.abort();
        return response;
      },
    });
    await expect(provider.embed({ texts: ['a', 'b'] }, { signal: controller.signal })).rejects.toThrow(/aborted before send/i);
    expect(calls).toBe(1);
  });

  it('throws the fetch error on the final attempt without retrying', async () => {
    let calls = 0;
    const provider = createHttpEmbeddingProvider({
      baseUrl: 'http://127.0.0.1:1/v1', model: 'emb-1', retries: 1,
      fetchImpl: async () => { calls += 1; throw new Error('socket reset'); },
    });
    await expect(provider.embed({ texts: ['a'] })).rejects.toThrow(/socket reset/i);
    expect(calls).toBe(1);
  });

  it('an empty batch returns zero dimensions rather than reading vector 0', async () => {
    const endpoint = await embeddingEndpoint(() => ({ raw: '{"data":[],"model":"emb-1"}' }));
    const provider = createHttpEmbeddingProvider({ baseUrl: endpoint.url, model: 'emb-1' });
    const response = await provider.embed({ texts: [] });
    expect(response.vectors).toEqual([]);
    expect(response.dimensions).toBe(0);
  });
});

describe('withEmbeddingCache', () => {
  interface SentBatch {
    readonly texts: readonly string[];
    readonly purpose: string | undefined;
  }

  /** A real hash provider behind a recorder, so the vectors are the provider's own. */
  function recorded(): { provider: EmbeddingProvider; batches: SentBatch[] } {
    const inner = createHashEmbeddingProvider({ dimensions: 16 });
    const batches: SentBatch[] = [];
    return {
      batches,
      provider: {
        id: inner.id,
        model: inner.model,
        dimensions: inner.dimensions,
        async embed(request, options) {
          batches.push({ texts: [...request.texts], purpose: request.purpose });
          return inner.embed(request, options);
        },
      },
    };
  }

  it('embeds each distinct text once across calls and returns vectors in request order', async () => {
    const { provider, batches } = recorded();
    const cached = withEmbeddingCache(provider);
    const first = await cached.embed({ texts: ['alpha', 'beta', 'alpha'], purpose: 'retrieval-document' });
    expect(first.vectors).toHaveLength(3);
    expect(first.vectors[0]).toEqual(first.vectors[2]);
    expect(batches).toEqual([{ texts: ['alpha', 'beta'], purpose: 'retrieval-document' }]);
    expect(first.usage).toBeUndefined();

    const second = await cached.embed({ texts: ['beta', 'alpha'] });
    expect(second.vectors).toEqual([first.vectors[1], first.vectors[0]]);
    expect(second.model).toBe('fnv1a-bag-of-words');
    expect(second.dimensions).toBe(16);
    expect(batches).toHaveLength(1);
    expect(second.usage).toBeUndefined();
  });

  it('sends only the uncached texts and reports only the tokens the endpoint spent', async () => {
    const inner = createHashEmbeddingProvider({ dimensions: 16 });
    const batches: string[][] = [];
    const provider: EmbeddingProvider = {
      id: inner.id,
      model: inner.model,
      dimensions: inner.dimensions,
      async embed(request) {
        batches.push([...request.texts]);
        const response = await inner.embed(request);
        return { ...response, usage: { promptTokens: request.texts.length * 3, totalTokens: request.texts.length * 3 } };
      },
    };
    const cached = withEmbeddingCache(provider);
    await cached.embed({ texts: ['one', 'two'] });
    const mixed = await cached.embed({ texts: ['two', 'three', 'one'] });
    expect(batches).toEqual([['one', 'two'], ['three']]);
    expect(mixed.usage).toEqual({ promptTokens: 3, totalTokens: 3 });
    expect(mixed.vectors).toHaveLength(3);
  });

  it('evicts the least recently used entry when the bound is reached and refreshes on a hit', async () => {
    const { provider, batches } = recorded();
    const cached = withEmbeddingCache(provider, { maxEntries: 2 });
    await cached.embed({ texts: ['a', 'b'] });
    await cached.embed({ texts: ['a'] });
    await cached.embed({ texts: ['c'] });
    expect(batches.map((batch) => batch.texts)).toEqual([['a', 'b'], ['c']]);
    // `b` was least recently used and is embedded again; `a` was refreshed by the hit.
    await cached.embed({ texts: ['a', 'b'] });
    expect(batches.map((batch) => batch.texts)).toEqual([['a', 'b'], ['c'], ['b']]);
  });

  it('refuses an unusable bound instead of silently caching everything', () => {
    const { provider } = recorded();
    expect(() => withEmbeddingCache(provider, { maxEntries: 0 })).toThrow(/maxEntries/);
    expect(() => withEmbeddingCache(provider, { maxEntries: 1.5 })).toThrow(/maxEntries/);
  });

  it('does not cache a failed call and serves the retry normally', async () => {
    const inner = createHashEmbeddingProvider({ dimensions: 8 });
    let calls = 0;
    const flaky: EmbeddingProvider = {
      id: inner.id,
      model: inner.model,
      dimensions: inner.dimensions,
      async embed(request) {
        calls += 1;
        if (calls === 1) throw new Error('endpoint unavailable');
        return inner.embed(request);
      },
    };
    const cached = withEmbeddingCache(flaky);
    await expect(cached.embed({ texts: ['retry me'] })).rejects.toThrow('endpoint unavailable');
    const retried = await cached.embed({ texts: ['retry me'] });
    expect(retried.vectors).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('refuses a short vector list from a provider instead of zipping missing vectors', async () => {
    const short: EmbeddingProvider = {
      id: 'short',
      model: 'short-model',
      async embed(request) {
        return { vectors: request.texts.slice(0, 1).map(() => [1, 0]), model: 'short-model', dimensions: 2 };
      },
    };
    const cached = withEmbeddingCache(short);
    await expect(cached.embed({ texts: ['one', 'two'] })).rejects.toThrow(/returned 1 vectors for 2 texts/);
  });

  it('keeps a custom provider without declared dimensions usable on both miss and hit', async () => {
    let calls = 0;
    const minimal: EmbeddingProvider = {
      id: 'minimal',
      model: 'minimal-model',
      async embed() {
        calls += 1;
        return { vectors: [[0.5, 0.5]], model: 'minimal-model', dimensions: 2 };
      },
    };
    const cached = withEmbeddingCache(minimal);
    expect('dimensions' in cached).toBe(false);
    const miss = await cached.embed({ texts: ['same'] });
    const hit = await cached.embed({ texts: ['same'] });
    expect(miss.dimensions).toBe(2);
    expect(hit.dimensions).toBe(2);
    expect(hit.vectors).toEqual(miss.vectors);
    expect(calls).toBe(1);
  });

  it('BUG GUARD: returns every vector when one batch holds more texts than the cache bound', async () => {
    // A schema larger than the bound (or a caller passing a small maxEntries) evicts an entry while
    // the same call is still filling. Reading the result back out of the LRU then maps the evicted
    // position to `undefined` and the caller's cosine throws downstream. The result of a call must
    // not depend on how many entries fit: the vectors are resolved for that call, then the bound is
    // enforced for later calls.
    const { provider, batches } = recorded();
    const cached = withEmbeddingCache(provider, { maxEntries: 2 });
    const reply = await cached.embed({ texts: ['alpha', 'beta', 'gamma'] });
    expect(batches).toEqual([{ texts: ['alpha', 'beta', 'gamma'], purpose: undefined }]);
    expect(reply.vectors).toHaveLength(3);
    for (const vector of reply.vectors) expect(vector).toHaveLength(16);
    const again = await cached.embed({ texts: ['gamma', 'alpha'] });
    // `gamma` (last inserted) survived; `alpha` (oldest) was evicted and is asked again.
    expect(batches).toHaveLength(2);
    expect(batches[1]!.texts).toEqual(['alpha']);
    expect(again.vectors).toHaveLength(2);
    for (const vector of again.vectors) expect(vector).toHaveLength(16);
  });

  it('passes an empty batch to the provider rather than inventing a response', async () => {
    const { provider, batches } = recorded();
    const cached = withEmbeddingCache(provider);
    const empty = await cached.embed({ texts: [] });
    expect(empty.vectors).toEqual([]);
    expect(batches).toEqual([{ texts: [], purpose: undefined }]);
  });
});
