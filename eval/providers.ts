/**
 * Vendor profiles and the single env-resolution seam for eval harnesses.
 *
 * A vendor is a data record here, never a branch in the code that uses it. `packages/ai` owns
 * the provider contracts and the registries that build them; this file owns the few profiles the
 * harness ships (the hosted embedding tier and the two chat arms) and turns an environment into a
 * provider spec. Adding a vendor in a runner is therefore a config change:
 *
 *   NVBENCH2_EMBEDDING=config
 *   NVBENCH2_EMBEDDING_CONFIG='{"kind":"http","baseUrl":"https://host/v1","model":"m","apiKeyEnv":"MY_KEY"}'
 *
 * The legacy values `zhipu`, `hash` and `auto` keep their old meaning, so every frozen workflow
 * and recorded reading resolves to the same bytes as before.
 */
import type { EmbeddingProviderSpec } from '@agentix-e/nl2charts-ai';

/** One named provider record: the data half of a provider selection. */
export interface EmbeddingProfile {
  /** Kind registered with `@agentix-e/nl2charts-ai`'s embedding registry (`hash`, `http`, or a custom one). */
  readonly kind: string;
  readonly baseUrl?: string;
  readonly model?: string;
  /** Environment variable holding the credential; `NVBENCH2_EMBEDDING_API_KEY` wins over it. */
  readonly apiKeyEnv?: string;
  readonly dimensions?: number;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
}

/** Zhipu's OpenAI-compatible endpoint, as data. */
export const ZHIPU_EMBEDDING_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';

/** The hosted embedding model the harness budgets for, as data. */
export const ZHIPU_EMBEDDING_MODEL = 'embedding-3';

/** The name of the profile `auto` selects when a credential is present. */
export const DEFAULT_HOSTED_EMBEDDING_PROFILE = 'zhipu';

/** Built-in profiles. A profile name is the value a CLI's `--embedding` flag accepts. */
export const BUILTIN_EMBEDDING_PROFILES: Readonly<Record<string, EmbeddingProfile>> = {
  hash: { kind: 'hash' },
  zhipu: {
    kind: 'http',
    baseUrl: ZHIPU_EMBEDDING_BASE_URL,
    model: ZHIPU_EMBEDDING_MODEL,
    apiKeyEnv: 'ZHIPU_API_KEY',
  },
};

/** Process-wide profile registry, seeded from the built-in records. */
const profiles = new Map<string, EmbeddingProfile>(Object.entries(BUILTIN_EMBEDDING_PROFILES));

/** Register a profile under a name a CLI may pass as `--embedding <name>`. */
export function registerEmbeddingProfile(name: string, profile: EmbeddingProfile): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`providers: invalid embedding profile name '${name}'`);
  profiles.set(name, profile);
}

/** The mode names a CLI accepts today, in the order its error message lists them. */
export function embeddingModeNames(): string[] {
  return ['off', 'auto', 'config', ...[...profiles.keys()].sort()];
}

/**
 * Whether a CLI value names an embedding mode.
 *
 * `off`, `auto` and `config` are control words; every other accepted value is a registered
 * profile name, so a custom profile becomes a valid flag value without touching a module.
 */
export function isEmbeddingMode(value: string): boolean {
  return value === 'off' || value === 'auto' || value === 'config' || profiles.has(value);
}

/** The environment's own overrides, read once. */
interface EnvOverrides {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly model?: string;
}

function overridesOf(env: Readonly<Record<string, string | undefined>>): EnvOverrides {
  const apiKey = env['NVBENCH2_EMBEDDING_API_KEY'];
  const baseUrl = env['NVBENCH2_EMBEDDING_BASE_URL'];
  const model = env['NVBENCH2_EMBEDDING_MODEL'];
  return {
    ...(apiKey === undefined || apiKey === '' ? {} : { apiKey }),
    ...(baseUrl === undefined || baseUrl === '' ? {} : { baseUrl }),
    ...(model === undefined || model === '' ? {} : { model }),
  };
}

/** The credential a profile resolves to: the generic override wins over its own env variable. */
function apiKeyOf(
  profile: EmbeddingProfile,
  overrides: EnvOverrides,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (overrides.apiKey !== undefined) return overrides.apiKey;
  const fromEnv = profile.apiKeyEnv === undefined ? undefined : env[profile.apiKeyEnv];
  return fromEnv === undefined || fromEnv === '' ? undefined : fromEnv;
}

/** Merge a profile with the environment overrides into a provider spec. */
function specOf(profile: EmbeddingProfile, overrides: EnvOverrides, apiKey: string | undefined): EmbeddingProviderSpec {
  const baseUrl = overrides.baseUrl ?? profile.baseUrl;
  const model = overrides.model ?? profile.model;
  return {
    kind: profile.kind,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(model === undefined ? {} : { model }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(profile.dimensions === undefined ? {} : { dimensions: profile.dimensions }),
    ...(profile.batchSize === undefined ? {} : { batchSize: profile.batchSize }),
    ...(profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs }),
  };
}

/** Read one optional string field of a config record, refusing a non-string when present. */
function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`providers: embedding config.${key} must be a string`);
  return value;
}

/** Read one optional positive-integer field of a config record. */
function optionalInteger(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`providers: embedding config.${key} must be a positive integer`);
  }
  return value;
}

/**
 * Parse the JSON config profile, resolving `apiKeyEnv` against the environment.
 *
 * The config is a profile object with the same fields as a built-in record, so a user-supplied
 * provider that speaks the OpenAI-compatible protocol needs nothing but this one variable.
 */
export function embeddingProfileFromConfig(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
): EmbeddingProviderSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('providers: NVBENCH2_EMBEDDING_CONFIG must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('providers: NVBENCH2_EMBEDDING_CONFIG must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const kind = optionalString(record, 'kind');
  if (kind === undefined || kind === '') throw new Error('providers: embedding config needs a non-empty kind');
  const baseUrl = optionalString(record, 'baseUrl');
  const model = optionalString(record, 'model');
  const apiKeyEnv = optionalString(record, 'apiKeyEnv');
  const apiKey = optionalString(record, 'apiKey');
  const dimensions = optionalInteger(record, 'dimensions');
  const batchSize = optionalInteger(record, 'batchSize');
  const timeoutMs = optionalInteger(record, 'timeoutMs');
  const fromEnv = apiKeyEnv === undefined ? undefined : env[apiKeyEnv];
  const resolvedKey = apiKey ?? (fromEnv === undefined || fromEnv === '' ? undefined : fromEnv);
  return {
    kind,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(model === undefined ? {} : { model }),
    ...(resolvedKey === undefined ? {} : { apiKey: resolvedKey }),
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/**
 * Resolve the embedding tier's provider spec from the environment.
 *
 * `NVBENCH2_EMBEDDING` is `off`, `auto`, `hash`, `config`, or a profile name. `auto` (and an
 * unset mode) uses the default hosted profile when a credential is present and the offline hash
 * provider when it is not, so a keyless run stays a deterministic harness proof rather than a
 * failure. An explicit hosted profile without a credential is refused loudly: a dispatch that
 * asked for a hosted provider and lost its key must not silently price a straw man.
 */
export function embeddingSpecFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EmbeddingProviderSpec | undefined {
  const mode = env['NVBENCH2_EMBEDDING'] ?? '';
  if (mode === 'off') return undefined;
  if (mode === 'hash') return profiledSpec(BUILTIN_EMBEDDING_PROFILES['hash'] as EmbeddingProfile, {});
  const config = env['NVBENCH2_EMBEDDING_CONFIG'];
  const overrides = overridesOf(env);
  if (mode === 'config') {
    if (config === undefined || config === '') {
      throw new Error('NVBENCH2_EMBEDDING=config needs NVBENCH2_EMBEDDING_CONFIG (a JSON provider profile)');
    }
    return embeddingProfileFromConfig(config, env);
  }
  if (mode === 'auto' || mode === '') {
    if (config !== undefined && config !== '') return embeddingProfileFromConfig(config, env);
    const hosted = BUILTIN_EMBEDDING_PROFILES[DEFAULT_HOSTED_EMBEDDING_PROFILE] as EmbeddingProfile;
    const key = apiKeyOf(hosted, overrides, env);
    if (key !== undefined) return specOf(hosted, overrides, key);
    return profiledSpec(BUILTIN_EMBEDDING_PROFILES['hash'] as EmbeddingProfile, {});
  }
  const profile = profiles.get(mode);
  if (profile === undefined) {
    throw new Error(`NVBENCH2_EMBEDDING must be one of ${embeddingModeNames().join(', ')}; got '${mode}'`);
  }
  const key = apiKeyOf(profile, overrides, env);
  if (key === undefined && profile.apiKeyEnv !== undefined) {
    throw new Error(`NVBENCH2_EMBEDDING=${mode} needs ${profile.apiKeyEnv} (or NVBENCH2_EMBEDDING_API_KEY)`);
  }
  return specOf(profile, overrides, key);
}

/** A profile with no environment overrides: the offline hash tier ignores endpoint overrides. */
function profiledSpec(profile: EmbeddingProfile, overrides: EnvOverrides): EmbeddingProviderSpec {
  return specOf(profile, overrides, undefined);
}
