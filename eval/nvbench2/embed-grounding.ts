/**
 * The embedding provider seam for the semantic grounding tier, and its batch use.
 *
 * Round 503 measured the lexical tier at 47.38% of unique gold fields on dev, which made an
 * embedding tier required before the first paid arm rather than optional. This module is the
 * network-facing half: it selects the provider from the environment the way the BIRD harness does
 * (Zhipu `embedding-3` when the Org secret is present, the deterministic hash provider otherwise),
 * caches vectors so a table's columns are paid once per process, and builds the augmented grounding
 * map per question from one batched embed call.
 *
 * The provider is injected rather than imported by `core/`: everything above this layer is a pure
 * function of the vectors it receives, so the same replay with the same provider returns the same
 * ranking, and a user-supplied `EmbeddingProvider` replaces the vendor without touching the tier.
 * Zhipu's 429 responses are the provider's own retry path (exponential backoff with jitter), not a
 * second loop here: two retry loops multiply the wait and hide which layer gave up.
 */
import {
  createHashEmbeddingProvider,
  createHttpEmbeddingProvider,
  withEmbeddingCache,
  type EmbeddingProvider,
} from '@agentix-e/nl2charts-ai';
import { columnTokens, groundingOf } from './core/intent.js';
import { augmentGrounding, semanticMentions } from './core/semantic.js';
import type { GroundingMap, SchemaView } from './core/types.js';

/** Zhipu's OpenAI-compatible endpoint, the only hosted embedding vendor this harness uses. */
export const ZHIPU_EMBEDDING_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';

/** The embedding model the harness is restricted to: Zhipu `embedding-3`. */
export const ZHIPU_EMBEDDING_MODEL = 'embedding-3';

/** The grounding modes a CLI accepts: `off` is the lexical tier alone. */
export const EMBEDDING_MODES = ['off', 'hash', 'zhipu', 'auto'] as const;

/** One grounding mode: the lexical tier, the offline fixture, or a hosted provider. */
export type EmbeddingMode = (typeof EMBEDDING_MODES)[number];

/** Whether a CLI value names a known embedding mode. */
export function isEmbeddingMode(value: string): value is EmbeddingMode {
  return (EMBEDDING_MODES as readonly string[]).includes(value);
}

/** Vector cache size: 803 tables' columns plus 751 questions fit once, with headroom. */
export const EMBED_CACHE_ENTRIES = 8192;

/** The text handed to the embedding endpoint for one column: its words, lowercased and spaced. */
export function columnTextOf(column: string): string {
  const words = columnTokens(column);
  return words.length > 0 ? words.join(' ') : column;
}

/**
 * Choose the embedding provider from the environment.
 *
 * `NVBENCH2_EMBEDDING` is `zhipu`, `hash` or `auto` (the default). `auto` uses Zhipu when a key is
 * present and the offline hash provider when none is, so a keyless run is still a deterministic
 * harness proof rather than a failure. An explicit `zhipu` without a key is refused loudly: a
 * dispatch that asked for a hosted provider and lost its key must not silently price a straw man.
 */
export function embeddingProviderFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): EmbeddingProvider {
  const mode = env['NVBENCH2_EMBEDDING'];
  const apiKey = (env['NVBENCH2_EMBEDDING_API_KEY'] ?? env['ZHIPU_API_KEY']) ?? '';
  if (mode === 'hash') return withEmbeddingCache(createHashEmbeddingProvider(), { maxEntries: EMBED_CACHE_ENTRIES });
  if (mode === 'zhipu') {
    if (apiKey === '') {
      throw new Error('NVBENCH2_EMBEDDING=zhipu needs ZHIPU_API_KEY (or NVBENCH2_EMBEDDING_API_KEY)');
    }
    return hostedProvider(env, apiKey);
  }
  if (mode !== undefined && mode !== '' && mode !== 'auto') {
    throw new Error(`NVBENCH2_EMBEDDING must be zhipu, hash or auto; got '${mode}'`);
  }
  if (apiKey !== '') return hostedProvider(env, apiKey);
  return withEmbeddingCache(createHashEmbeddingProvider(), { maxEntries: EMBED_CACHE_ENTRIES });
}

/** What one metered run asked the provider for and what the endpoint billed. */
export interface EmbeddingMeter {
  /** Embed calls the caller made, cache hits included; a hit spends no tokens. */
  readonly calls: number;
  /** Texts sent across those calls, cache hits included. */
  readonly texts: number;
  /** Prompt tokens the endpoint reported; zero when it reports no usage. */
  readonly promptTokens: number;
  readonly totalTokens: number;
  /** Whether any response carried usage; the offline hash provider never does. */
  readonly reported: boolean;
}

/** A provider wrapped with the counters a runner needs to price and cap one dispatch. */
export interface MeteredEmbeddingProvider {
  readonly provider: EmbeddingProvider;
  readonly meter: () => EmbeddingMeter;
}

/**
 * Wrap a provider so a run can report what its embedding tier spent without changing the seam.
 *
 * The wrapper counts what crosses it rather than what the vendor served: a cache hit is an embed
 * call that spends no tokens, and the token counters therefore only move on responses that carry
 * usage. That keeps the billed number honest — a hash run reports zero tokens and `reported: false`
 * — while `calls` and `texts` show how much work the tier handed the provider.
 */
export function meteringEmbeddingProvider(provider: EmbeddingProvider): MeteredEmbeddingProvider {
  let calls = 0;
  let texts = 0;
  let promptTokens = 0;
  let totalTokens = 0;
  let reported = false;
  const metered: EmbeddingProvider = {
    id: provider.id,
    model: provider.model,
    ...(provider.dimensions === undefined ? {} : { dimensions: provider.dimensions }),
    async embed(request, options) {
      const response = await provider.embed(request, options);
      calls += 1;
      texts += request.texts.length;
      if (response.usage !== undefined) {
        reported = true;
        promptTokens += response.usage.promptTokens;
        totalTokens += response.usage.totalTokens;
      }
      return response;
    },
  };
  return {
    provider: metered,
    meter: () => ({ calls, texts, promptTokens, totalTokens, reported }),
  };
}

/** The hosted provider: Zhipu's endpoint and `embedding-3` unless the environment overrides them. */
function hostedProvider(env: Readonly<Record<string, string | undefined>>, apiKey: string): EmbeddingProvider {
  const baseUrl = env['NVBENCH2_EMBEDDING_BASE_URL'] ?? ZHIPU_EMBEDDING_BASE_URL;
  const model = env['NVBENCH2_EMBEDDING_MODEL'] ?? ZHIPU_EMBEDDING_MODEL;
  return withEmbeddingCache(createHttpEmbeddingProvider({ baseUrl, model, apiKey }), { maxEntries: EMBED_CACHE_ENTRIES });
}

/** One question and its table's schema: what the semantic tier grounds. */
export interface GroundingInput {
  readonly question: string;
  readonly schema: SchemaView;
}

/**
 * Build the embedding-augmented grounding map of every question with one batched embed call.
 *
 * Every distinct text (question or column phrase) is embedded once: the provider receives one
 * request for the union of the inputs, and its own cache wrapper and chunking handle repeats and
 * the vendor's batch ceiling. The result is aligned to `inputs` by index, so question `i` is
 * grounded from its own vector against its own table's columns.
 */
export async function embeddingGroundings(
  inputs: readonly GroundingInput[],
  provider: EmbeddingProvider,
): Promise<GroundingMap[]> {
  if (inputs.length === 0) return [];
  const texts: string[] = [];
  const indexOf = new Map<string, number>();
  const add = (text: string): void => {
    if (indexOf.has(text)) return;
    indexOf.set(text, texts.length);
    texts.push(text);
  };
  for (const input of inputs) {
    add(input.question);
    for (const column of input.schema.columns) add(columnTextOf(column));
  }
  const response = await provider.embed({ texts, purpose: 'retrieval-query' });
  if (response.vectors.length !== texts.length) {
    throw new Error(`embedding: expected ${String(texts.length)} vectors, got ${String(response.vectors.length)}`);
  }
  const vectorOf = (text: string): readonly number[] => response.vectors[indexOf.get(text) as number] as readonly number[];
  return inputs.map((input) => {
    const base = groundingOf(input.question, input.schema);
    const vectors = new Map<string, readonly number[]>();
    for (const column of input.schema.columns) vectors.set(column, vectorOf(columnTextOf(column)));
    const extra = semanticMentions(vectorOf(input.question), input.schema.columns, vectors);
    return augmentGrounding(base, extra);
  });
}
