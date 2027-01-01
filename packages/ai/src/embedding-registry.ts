/**
 * A registry of embedding-provider kinds, symmetric with the injected `LlmProvider`.
 *
 * A deployment reaches an embedding model in one of two ways: inject an `EmbeddingProvider`
 * instance directly, or name a configured provider as data. The second path had no home: a
 * caller that only had a config object had to import a vendor-specific factory and hard-code its
 * vendor's endpoint. This registry is that home. The package ships two kinds (`hash`, `http` —
 * any OpenAI-compatible `/v1/embeddings` endpoint) and no vendor profile: a vendor is a config
 * record, not a branch in code, so a private endpoint or a local model needs no edit here.
 *
 * Registration is explicit and validated. A kind name is a stable identifier (`[A-Za-z0-9._-]`),
 * a duplicate registration replaces the earlier factory on purpose — that is how a deployment
 * swaps its own client in tests or behind a gateway — and an unknown kind is refused with the
 * list of kinds that do exist rather than silently falling back to a default vendor.
 */
import {
  createHashEmbeddingProvider,
  createHttpEmbeddingProvider,
  type EmbeddingProvider,
} from './embedding.js';

/** The data description of one provider: the only thing a config file has to carry. */
export interface EmbeddingProviderSpec {
  /** Which registered factory builds the provider. */
  readonly kind: string;
  /** Base URL of an OpenAI-compatible endpoint; required by `http`. */
  readonly baseUrl?: string;
  /** Model name; required by `http`. */
  readonly model?: string;
  /** Resolved credential; omitted sends no Authorization header. */
  readonly apiKey?: string;
  readonly dimensions?: number;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly retries?: number;
  readonly retryDelayMs?: number;
  readonly retryJitter?: number;
  readonly maxRetryDelayMs?: number;
  readonly minIntervalMs?: number;
  readonly maxIntervalMs?: number;
}

/** Build one provider from its spec; a factory validates whatever its kind requires. */
export type EmbeddingProviderFactory = (spec: EmbeddingProviderSpec) => EmbeddingProvider;

/** A registry maps kind names to factories and resolves a spec into a provider. */
export interface EmbeddingRegistry {
  register(kind: string, factory: EmbeddingProviderFactory): void;
  has(kind: string): boolean;
  kinds(): string[];
  resolve(spec: EmbeddingProviderSpec): EmbeddingProvider;
}

/** Kind names: a non-empty identifier, refused if it could not round-trip through a config file. */
const KIND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Copy the optional fields a spec actually set, so `undefined` never leaks into typed options. */
function httpOptionsOf(spec: EmbeddingProviderSpec): Parameters<typeof createHttpEmbeddingProvider>[0] {
  if (typeof spec.baseUrl !== 'string' || spec.baseUrl === '') {
    throw new Error("embedding registry: kind 'http' needs a non-empty baseUrl");
  }
  if (typeof spec.model !== 'string' || spec.model === '') {
    throw new Error("embedding registry: kind 'http' needs a non-empty model");
  }
  return {
    baseUrl: spec.baseUrl,
    model: spec.model,
    ...(spec.apiKey === undefined ? {} : { apiKey: spec.apiKey }),
    ...(spec.dimensions === undefined ? {} : { dimensions: spec.dimensions }),
    ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    ...(spec.batchSize === undefined ? {} : { batchSize: spec.batchSize }),
    ...(spec.retries === undefined ? {} : { retries: spec.retries }),
    ...(spec.retryDelayMs === undefined ? {} : { retryDelayMs: spec.retryDelayMs }),
    ...(spec.retryJitter === undefined ? {} : { retryJitter: spec.retryJitter }),
    ...(spec.maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs: spec.maxRetryDelayMs }),
    ...(spec.minIntervalMs === undefined ? {} : { minIntervalMs: spec.minIntervalMs }),
    ...(spec.maxIntervalMs === undefined ? {} : { maxIntervalMs: spec.maxIntervalMs }),
  };
}

/**
 * Build an empty registry and register the two built-in kinds.
 *
 * `hash` is the offline deterministic fixture; `http` is the generic OpenAI-compatible client.
 * Both are vendor-neutral: no host, model or key environment is named here.
 */
export function createEmbeddingRegistry(): EmbeddingRegistry {
  const factories = new Map<string, EmbeddingProviderFactory>();
  const registry: EmbeddingRegistry = {
    register(kind, factory) {
      if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) {
        throw new Error(`embedding registry: invalid provider kind '${String(kind)}'`);
      }
      if (typeof factory !== 'function') {
        throw new Error(`embedding registry: factory for kind '${kind}' must be a function`);
      }
      factories.set(kind, factory);
    },
    has: (kind) => factories.has(kind),
    kinds: () => [...factories.keys()].sort(),
    resolve(spec) {
      const factory = factories.get(spec.kind);
      if (factory === undefined) {
        throw new Error(
          `embedding registry: unknown provider kind '${spec.kind}' (registered: ${[...factories.keys()].sort().join(', ')})`,
        );
      }
      return factory(spec);
    },
  };
  registry.register('hash', (spec) => createHashEmbeddingProvider(
    spec.dimensions === undefined ? {} : { dimensions: spec.dimensions },
  ));
  registry.register('http', (spec) => createHttpEmbeddingProvider(httpOptionsOf(spec)));
  return registry;
}

/** The process-wide registry a caller extends with `registerEmbeddingProvider`. */
export const defaultEmbeddingRegistry: EmbeddingRegistry = createEmbeddingRegistry();

/** Register a provider kind for the process-wide resolver; a duplicate name replaces the old one. */
export function registerEmbeddingProvider(kind: string, factory: EmbeddingProviderFactory): void {
  defaultEmbeddingRegistry.register(kind, factory);
}

/** Resolve a spec through the process-wide registry, or through an explicit one when supplied. */
export function resolveEmbeddingProvider(
  spec: EmbeddingProviderSpec,
  registry: EmbeddingRegistry = defaultEmbeddingRegistry,
): EmbeddingProvider {
  return registry.resolve(spec);
}
