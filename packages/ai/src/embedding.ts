/**
 * An embedding-provider contract, symmetric with `LlmProvider`.
 *
 * The repository can already reach any OpenAI-compatible chat endpoint through
 * `createHttpProvider`, and a caller can inject a custom `LlmProvider`. Embeddings had no
 * such contract: the only retrieval in the tree was BM25 over tokens, and the strongest
 * training-free competitor (OpenSearch-SQL) is blocked precisely here — its value index is
 * an HNSW over cells and column names, which needs an embedding backend the repository
 * could not reach. This module is that backend.
 *
 * Three facts shape the interface:
 *
 * - A batch comes back as a set of `{index, embedding}` records, and a vendor is free to
 *   return them in any order. Pairing by position rather than by `index` silently attaches
 *   the wrong vector to the wrong text — a retrieval reading that looks plausible and is
 *   wrong. The provider reorders by `index` before anything sees the vectors.
 * - A short batch is a failure, not a partial answer. Returning fewer vectors than texts
 *   and letting the caller zip them would drop tail documents from the index without an
 *   error. The provider rejects the count.
 * - Dimension drift inside a batch means one of the vectors is not from the same model.
 *   A cosine similarity across mismatched dimensions throws in this package; the provider
 *   rejects it earlier, at the boundary where the response can still be attributed.
 *
 * The hashing provider is a real, deterministic algorithm — not a stub. It is the offline
 * fallback for a machine with no API key and the fixture every test uses to pin ordering,
 * normalisation and ranking without a network call.
 */

/** What a caller is asking an embedding for, so a meter can file the cost under a purpose. */
export type EmbeddingPurpose = 'retrieval-query' | 'retrieval-document' | 'example-selection' | 'unmeasured';

/** One embed call. `texts` is a batch; a provider must return one vector per text, in order. */
export interface EmbeddingRequest {
  readonly texts: readonly string[];
  readonly purpose?: EmbeddingPurpose;
}

/** Token usage an embedding endpoint reports, when it reports any. */
export interface EmbeddingUsage {
  readonly promptTokens: number;
  readonly totalTokens: number;
}

/** The reply: one vector per input text, plus the model and the common dimension. */
export interface EmbeddingResponse {
  readonly vectors: readonly (readonly number[])[];
  readonly model: string;
  readonly dimensions: number;
  readonly usage?: EmbeddingUsage;
}

/**
 * The contract a caller injects.
 *
 * `dimensions` is optional so a hand-written provider in a deployment keeps compiling; a
 * provider built by either factory here always declares it.
 */
export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dimensions?: number;
  embed(request: EmbeddingRequest, options?: { signal?: AbortSignal }): Promise<EmbeddingResponse>;
}

/** Options for an OpenAI-compatible `/v1/embeddings` endpoint. */
export interface HttpEmbeddingOptions {
  /** Base URL such as `https://api.deepseek.com/v1`; never read from a client from a browser. */
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  /** Ask the endpoint for a fixed dimension; omitted when not configured. */
  readonly dimensions?: number;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /**
   * Maximum texts in one `/embeddings` request. Defaults to 64, the limit Zhipu embedding-3
   * publishes (code 1214 above it). A whole profile vocabulary is larger than one request, so the
   * provider chunks rather than making every caller know the endpoint's batch ceiling.
   */
  readonly batchSize?: number;
  /** Attempts for a 429 or 5xx; one means no retry. */
  readonly retries?: number;
  /** Base wait after a retryable failure; doubled per attempt and jittered. Defaults to 500 ms. */
  readonly retryDelayMs?: number;
  readonly retryJitter?: number;
  /** Ceiling of any single wait, an endpoint's Retry-After included. Defaults to 30 s. */
  readonly maxRetryDelayMs?: number;
  /** Floor of the spacing between two HTTP requests this provider sends. Defaults to no floor. */
  readonly minIntervalMs?: number;
  /** Ceiling of the adaptive spacing the provider grows to after a 429. Defaults to 5 s. */
  readonly maxIntervalMs?: number;
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Clock in milliseconds; injectable so pacing tests are deterministic. */
  readonly now?: () => number;
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
/** Zhipu embedding-3 refuses an input array above 64 (code 1214); the safe default for any OpenAI-compatible endpoint. */
const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 500;
const DEFAULT_JITTER = 0.5;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_MIN_INTERVAL_MS = 0;
const DEFAULT_MAX_INTERVAL_MS = 5_000;
/** Smallest spacing one 429 raises the floor to, so a provider with no pacing floor still slows. */
const MIN_GROWN_SPACING_MS = 250;

/**
 * Milliseconds an endpoint asked us to wait, or undefined when the header is absent or unusable.
 *
 * `Retry-After` is either delta-seconds or an HTTP-date, and both forms appear in the wild. A
 * value that cannot be parsed, and a date already in the past, are ignored rather than trusted:
 * a garbage header must not become a zero wait or an unbounded one, and the caller's own backoff
 * is the better estimate in both cases.
 */
function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  const wait = at - now;
  return wait > 0 ? wait : undefined;
}

/** Refuse a negative or fractional pacing/ceiling option at construction, not on the wire. */
function refuseBadPacing(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`embedding: ${name} must be a non-negative integer, got ${String(value)}`);
  }
}

/** Smallest positive spread, so jitter=0 means no wait at all rather than a random fraction. */
function delayFor(base: number, attempt: number, jitter: number, random: () => number): number {
  const window = base * 2 ** attempt;
  return window * (1 - jitter + jitter * random());
}

function parseUsage(raw: unknown): EmbeddingUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const usage = raw as Record<string, unknown>;
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined;
  const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : prompt;
  if (prompt === undefined || total === undefined) return undefined;
  return { promptTokens: prompt, totalTokens: total };
}

interface VectorRecord {
  readonly index: number;
  readonly vector: readonly number[];
}

/** Pull the ordered vector records out of a wire body, rejecting the three silent failures. */
export function parseEmbeddingBody(raw: string, expectedCount: number): { vectors: readonly (readonly number[])[]; usage?: EmbeddingUsage } {
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw) as Record<string, unknown>; } catch { throw new Error('embedding: malformed JSON response'); }
  if (!Array.isArray(body.data)) throw new Error('embedding: response has no data array');
  const records: VectorRecord[] = [];
  for (const [position, item] of body.data.entries()) {
    if (typeof item !== 'object' || item === null) throw new Error('embedding: malformed data record');
    const record = item as Record<string, unknown>;
    // A record may omit `index` (some vendors do), in which case its position is its identity.
    // An index that is present has to be a usable integer in the expected range: a fractional,
    // non-numeric, duplicate or out-of-range index would sort into the wrong slot and attach a
    // vector to a text it was never computed from. `records.length` is the old fallback for a
    // missing field; it is not a fallback for a broken one.
    let index = position;
    if (record.index !== undefined) {
      if (typeof record.index !== 'number' || !Number.isInteger(record.index) || record.index < 0 || record.index >= expectedCount) {
        throw new Error(`embedding: vector index ${String(record.index)} is not an integer in 0..${String(expectedCount - 1)}`);
      }
      index = record.index;
    }
    if (!Array.isArray(record.embedding) || !record.embedding.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error('embedding: a vector is not an array of finite numbers');
    }
    records.push({ index, vector: record.embedding as readonly number[] });
  }
  // Vendors may return a batch out of order; index, not position, is the identity.
  records.sort((left, right) => left.index - right.index);
  if (records.length !== expectedCount) throw new Error(`embedding: expected ${String(expectedCount)} vectors, got ${String(records.length)}`);
  for (const [position, row] of records.entries()) {
    if (row.index !== position) throw new Error(`embedding: vector indices must cover 0..${String(expectedCount - 1)} without duplicates (position ${String(position)} has index ${String(row.index)})`);
  }
  const dimensions = records[0]?.vector.length;
  if (records.some((row) => row.vector.length !== dimensions)) throw new Error('embedding: dimension drift inside one batch');
  return { vectors: records.map((row) => row.vector), usage: parseUsage(body.usage) };
}

/**
 * Build an embedding provider against an OpenAI-compatible endpoint.
 *
 * Retries cover 429 and 5xx only; a 400 is a wrong request and retrying it is how a run
 * quietly burns its budget. The response body of a retryable status is read and put in the
 * error so the caller can tell a rate limit from an outage.
 *
 * Traffic control is shared by every request this provider makes, batches included:
 *
 * - **Pacing.** Consecutive requests leave at least `minIntervalMs` apart.
 * - **Backoff.** A retryable failure waits the jittered exponential backoff
 *   `retryDelayMs * 2^attempt`, raised to a `Retry-After` the endpoint sent and capped at
 *   `maxRetryDelayMs`. The wait is recorded as a shared cooldown, so the next request — of this
 *   batch or a later one — does not leave before it has passed.
 * - **Adaptive widening.** A 429 doubles the pacing interval (up to `maxIntervalMs`) until the
 *   provider is at or above the floor that drew the limit, so a burst settles instead of being
 *   retried at the same rate that was just refused.
 */
export function createHttpEmbeddingProvider(options: HttpEmbeddingOptions): EmbeddingProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const retryJitter = options.retryJitter ?? DEFAULT_JITTER;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const maxIntervalMs = options.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`embedding: batchSize must be a positive integer, got ${String(batchSize)}`);
  }
  // `retries` counts total attempts; zero would skip the transport loop entirely and surface as
  // "endpoint returned 0" instead of the configuration mistake it is. A declared dimension that is
  // not a positive integer can never equal a returned vector, so it is refused here rather than by
  // the endpoint. Both checks sit beside the batch-size guard for the same reason: fail at
  // construction, not halfway through a batch job.
  if (!Number.isInteger(retries) || retries <= 0) {
    throw new Error(`embedding: retries must be a positive integer, got ${String(options.retries)}`);
  }
  if (options.dimensions !== undefined && (!Number.isInteger(options.dimensions) || options.dimensions <= 0)) {
    throw new Error(`embedding: dimensions must be a positive integer, got ${String(options.dimensions)}`);
  }
  refuseBadPacing('maxRetryDelayMs', maxRetryDelayMs);
  refuseBadPacing('minIntervalMs', minIntervalMs);
  refuseBadPacing('maxIntervalMs', maxIntervalMs);
  const path = `${options.baseUrl.replace(/\/+$/, '')}/embeddings`;
  // Shared traffic state: the earliest instant the next request may leave, and the current
  // spacing floor. A cooldown set by one failure therefore holds later batches too.
  let spacingMs = minIntervalMs;
  let nextSlotAt = 0;
  let cooldownUntil = 0;
  const waitForSlot = async (): Promise<void> => {
    const target = Math.max(nextSlotAt, cooldownUntil);
    const current = now();
    if (target > current) await sleep(target - current);
    nextSlotAt = Math.max(now(), target) + spacingMs;
  };
  /** One HTTP request with retries; the caller concatenates the batches. */
  const embedBatch = async (texts: readonly string[], callOptions?: { signal?: AbortSignal }) => {
    const body: Record<string, unknown> = { model: options.model, input: texts };
    if (options.dimensions !== undefined) body.dimensions = options.dimensions;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.apiKey !== undefined) headers.authorization = `Bearer ${options.apiKey}`;
    let lastStatus = 0;
    let lastBody = '';
    for (let attempt = 0; attempt < retries; attempt += 1) {
      if (callOptions?.signal?.aborted) throw new Error('embedding: aborted before send');
      await waitForSlot();
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      callOptions?.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        response = await fetchImpl(path, {
          method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        callOptions?.signal?.removeEventListener('abort', onAbort);
        if (callOptions?.signal?.aborted) throw error;
        if (attempt === retries - 1) throw error;
        const wait = Math.min(delayFor(retryDelayMs, attempt, retryJitter, random), maxRetryDelayMs);
        cooldownUntil = Math.max(cooldownUntil, now() + wait);
        continue;
      }
      clearTimeout(timer);
      callOptions?.signal?.removeEventListener('abort', onAbort);
      lastStatus = response.status;
      lastBody = await response.text();
      if (response.ok) {
        const parsed = parseEmbeddingBody(lastBody, texts.length);
        const width = parsed.vectors[0]?.length;
        if (options.dimensions !== undefined && width !== undefined && width !== options.dimensions) {
          throw new Error(`embedding: declared dimensions ${String(options.dimensions)} but the endpoint returned ${String(width)}`);
        }
        return parsed;
      }
      if (!RETRYABLE.has(response.status) || attempt === retries - 1) break;
      const hinted = retryAfterMs(response.headers.get('retry-after'), now());
      const wait = Math.min(Math.max(delayFor(retryDelayMs, attempt, retryJitter, random), hinted ?? 0), maxRetryDelayMs);
      cooldownUntil = Math.max(cooldownUntil, now() + wait);
      if (response.status === 429) {
        spacingMs = Math.min(
          Math.max(spacingMs * 2, minIntervalMs, MIN_GROWN_SPACING_MS),
          Math.max(maxIntervalMs, minIntervalMs),
        );
      }
    }
    throw new Error(`embedding: endpoint returned ${String(lastStatus)}: ${lastBody.slice(0, 200)}`);
  };
  return {
    id: `http:${options.baseUrl}`,
    model: options.model,
    dimensions: options.dimensions,
    async embed(request, callOptions) {
      // An already-aborted signal must not spend a request: `addEventListener('abort')` fires only
      // on a *future* abort, so without this check a pre-aborted call still goes out.
      if (callOptions?.signal?.aborted) throw new Error('embedding: aborted before send');
      const vectors: (readonly number[])[] = [];
      let promptTokens = 0;
      let totalTokens = 0;
      let sawUsage = false;
      for (let start = 0; start < request.texts.length; start += batchSize) {
        if (callOptions?.signal?.aborted) throw new Error('embedding: aborted before send');
        const batch = request.texts.slice(start, start + batchSize);
        const parsed = await embedBatch(batch, callOptions);
        vectors.push(...parsed.vectors);
        if (parsed.usage !== undefined) {
          sawUsage = true;
          promptTokens += parsed.usage.promptTokens;
          totalTokens += parsed.usage.totalTokens;
        }
      }
      return {
        vectors,
        model: options.model,
        dimensions: vectors[0]?.length ?? 0,
        ...(sawUsage ? { usage: { promptTokens, totalTokens } } : {}),
      };
    },
  };
}

/** Options for the offline deterministic provider. */
export interface HashEmbeddingOptions {
  readonly id?: string;
  readonly model?: string;
  readonly dimensions?: number;
}

const DEFAULT_DIMENSIONS = 256;
const DEFAULT_HASH_ID = 'hash-local';
const DEFAULT_HASH_MODEL = 'fnv1a-bag-of-words';

/** FNV-1a over a token; unsigned 32-bit, stable across runtimes. */
function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function hashTokens(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const tokens = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word.length > 1);
  for (const token of tokens) {
    const bucket = fnv1a(token) % dimensions;
    // `vector` was filled with zeros and `bucket` is always in range, so the slot exists.
    vector[bucket] = (vector[bucket] as number) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

/**
 * A deterministic bag-of-words embedding over hashed token buckets.
 *
 * It is not a semantic model and makes no such claim; it is the offline fallback that keeps
 * retrieval testable and runnable with no key, and the fixture that pins ordering and
 * normalisation. Shared tokens give a higher cosine, which is the only property the tests
 * assert about meaning.
 */
export function createHashEmbeddingProvider(options: HashEmbeddingOptions = {}): EmbeddingProvider {
  const dimensions = options.dimensions ?? DEFAULT_DIMENSIONS;
  return {
    id: options.id ?? DEFAULT_HASH_ID,
    model: options.model ?? DEFAULT_HASH_MODEL,
    dimensions,
    async embed(request) {
      return {
        vectors: request.texts.map((text) => hashTokens(text, dimensions)),
        model: options.model ?? DEFAULT_HASH_MODEL,
        dimensions,
      };
    },
  };
}

/** Options for {@link withEmbeddingCache}. */
export interface EmbeddingCacheOptions {
  /**
   * The most distinct texts kept in memory; least recently used evicted first.
   *
   * A bound rather than an unbounded map because a long-lived process answers questions over many
   * schemas, and a recaller documents every column it has ever seen. 4,096 covers a wide analytics
   * schema several times over without holding every text a server has served.
   */
  readonly maxEntries?: number;
}

/**
 * A provider wrapper that embeds each distinct text once and serves repeats from memory.
 *
 * Vector recall embeds every column of the schema on every question (`retrieval-document`) beside
 * the question's grams (`retrieval-query`). The question side changes per ask; the document side is
 * the same bytes on every question over an unchanged schema, and paying an endpoint to recompute a
 * vector that is a pure function of its text is a cost with no effect on the ranking. The wrapper
 * removes that repeat without touching the vectors: identical texts inside one batch are sent once,
 * a hit makes no call, and a partial hit sends only the missing texts and reports only the tokens
 * the endpoint spent on them.
 *
 * Order, duplicate positions and vector dimensions are preserved, because the caller zips returned
 * vectors against its own text list by index. A provider failure is not cached, so a retry after an
 * outage asks the endpoint again rather than serving an error forever.
 */
export function withEmbeddingCache(provider: EmbeddingProvider, options: EmbeddingCacheOptions = {}): EmbeddingProvider {
  const maxEntries = options.maxEntries ?? 4096;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error(`embedding cache: maxEntries must be a positive integer, got ${String(maxEntries)}`);
  }
  const store = new Map<string, readonly number[]>();
  const remember = (text: string, vector: readonly number[]): readonly number[] => {
    const kept = Object.freeze([...vector]);
    store.set(text, kept);
    while (store.size > maxEntries) {
      const oldest = store.keys().next().value as string;
      store.delete(oldest);
    }
    return kept;
  };
  const touch = (text: string, vector: readonly number[]): void => {
    store.delete(text);
    store.set(text, vector);
  };
  return {
    id: provider.id,
    model: provider.model,
    ...(provider.dimensions === undefined ? {} : { dimensions: provider.dimensions }),
    async embed(request, callOptions) {
      if (request.texts.length === 0) return provider.embed(request, callOptions);
      const missing: string[] = [];
      const queued = new Set<string>();
      const resolved = new Map<string, readonly number[]>();
      for (const text of request.texts) {
        const hit = store.get(text);
        if (hit !== undefined) {
          touch(text, hit);
          resolved.set(text, hit);
          continue;
        }
        if (queued.has(text)) continue;
        queued.add(text);
        missing.push(text);
      }
      let response: EmbeddingResponse | undefined;
      if (missing.length > 0) {
        response = await provider.embed({ texts: missing, purpose: request.purpose }, callOptions);
        if (response.vectors.length !== missing.length) {
          throw new Error(
            `embedding cache: provider returned ${String(response.vectors.length)} vectors for ${String(missing.length)} texts`,
          );
        }
        for (const [index, text] of missing.entries()) {
          resolved.set(text, remember(text, response.vectors[index] as readonly number[]));
        }
      }
      // Resolve from this call's own map rather than the LRU: a batch with more distinct texts than
      // `maxEntries` evicts early entries while later ones are stored, and reading the result back
      // out of the bounded store would turn those positions into `undefined`.
      const vectors = request.texts.map((text) => resolved.get(text) as readonly number[]);
      return {
        vectors,
        model: response?.model ?? provider.model,
        dimensions: response?.dimensions ?? (vectors[0] as readonly number[]).length,
        ...(response?.usage === undefined ? {} : { usage: response.usage }),
      };
    },
  };
}

/** Cosine similarity. Zero vectors score 0 by definition; mismatched dimensions throw. */
export function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) throw new Error('cosine: dimension mismatch');
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] as number;
    const b = right[index] as number;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/** One ranked result: the document's index and its cosine against the query. */
export interface RankedEmbedding {
  readonly index: number;
  readonly score: number;
}

/**
 * Rank documents by cosine against a query vector.
 *
 * Ties break on ascending index so the returned order is deterministic across engines and
 * across runs — a retrieval block whose examples move between runs is not a stable arm.
 */
export function rankByEmbedding(query: readonly number[], documents: readonly (readonly number[])[], k = 3): RankedEmbedding[] {
  const keep = Math.max(0, Math.min(k, documents.length));
  if (keep === 0) return [];
  return documents
    .map((document, index) => ({ index, score: cosine(query, document) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, keep);
}
