/**
 * Vendor profiles and the single env-resolution seam for eval harnesses.
 *
 * A vendor is a data record here, never a branch in the code that uses it. `packages/ai` owns
 * the provider contracts and the registries that build them; this file owns the few profiles the
 * harness ships (the hosted embedding tier, the chat arms and the vision judge) and turns an
 * environment into a provider spec. Adding a vendor in a runner is therefore a config change:
 *
 *   NVBENCH2_EMBEDDING=config
 *   NVBENCH2_EMBEDDING_CONFIG='{"kind":"http","baseUrl":"https://host/v1","model":"m","apiKeyEnv":"MY_KEY"}'
 *
 * The legacy values `zhipu`, `hash` and `auto` keep their old meaning, so every frozen workflow
 * and recorded reading resolves to the same bytes as before.
 *
 * This file is the one place a vendor literal is allowed to live (see `tools/check-provider-seams.mjs`),
 * which is what lets the gate demand zero vendor literals everywhere else.
 */
import type { EmbeddingProviderSpec, ImageDialect } from '@agentix-e/nl2charts-ai';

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
  /** Retry and pacing options of the http kind; see `HttpEmbeddingOptions` in `packages/ai`. */
  readonly retries?: number;
  readonly retryDelayMs?: number;
  readonly retryJitter?: number;
  readonly maxRetryDelayMs?: number;
  readonly minIntervalMs?: number;
  readonly maxIntervalMs?: number;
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
  // The hosted tier answers 429 when requests arrive faster than the account's quota, and a
  // fit sends a hundred-odd batches: pace them, back off on the limit with Retry-After honoured,
  // and let the pacing widen after a 429 instead of retrying at the rate that was just refused.
  zhipu: {
    kind: 'http',
    baseUrl: ZHIPU_EMBEDDING_BASE_URL,
    model: ZHIPU_EMBEDDING_MODEL,
    apiKeyEnv: 'ZHIPU_API_KEY',
    retries: 8,
    retryDelayMs: 1500,
    retryJitter: 0.5,
    maxRetryDelayMs: 30000,
    minIntervalMs: 200,
    maxIntervalMs: 5000,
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
  readonly retries?: number;
  readonly retryDelayMs?: number;
  readonly retryJitter?: number;
  readonly maxRetryDelayMs?: number;
  readonly minIntervalMs?: number;
  readonly maxIntervalMs?: number;
}

/** Read one optional integer override, refusing anything the provider factory would refuse. */
function envInteger(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  minimum: number,
): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`providers: ${key} must be an integer >= ${String(minimum)}`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`providers: ${key} must be an integer >= ${String(minimum)}`);
  }
  return value;
}

/** Read one optional fraction override in [0, 1], refusing anything else. */
function envFraction(env: Readonly<Record<string, string | undefined>>, key: string): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`providers: ${key} must be a number in [0, 1]`);
  }
  return value;
}

function overridesOf(env: Readonly<Record<string, string | undefined>>): EnvOverrides {
  const apiKey = env['NVBENCH2_EMBEDDING_API_KEY'];
  const baseUrl = env['NVBENCH2_EMBEDDING_BASE_URL'];
  const model = env['NVBENCH2_EMBEDDING_MODEL'];
  const retries = envInteger(env, 'NVBENCH2_EMBEDDING_RETRIES', 1);
  const retryDelayMs = envInteger(env, 'NVBENCH2_EMBEDDING_RETRY_DELAY_MS', 0);
  const retryJitter = envFraction(env, 'NVBENCH2_EMBEDDING_RETRY_JITTER');
  const maxRetryDelayMs = envInteger(env, 'NVBENCH2_EMBEDDING_MAX_RETRY_DELAY_MS', 1);
  const minIntervalMs = envInteger(env, 'NVBENCH2_EMBEDDING_MIN_INTERVAL_MS', 0);
  const maxIntervalMs = envInteger(env, 'NVBENCH2_EMBEDDING_MAX_INTERVAL_MS', 0);
  return {
    ...(apiKey === undefined || apiKey === '' ? {} : { apiKey }),
    ...(baseUrl === undefined || baseUrl === '' ? {} : { baseUrl }),
    ...(model === undefined || model === '' ? {} : { model }),
    ...(retries === undefined ? {} : { retries }),
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    ...(retryJitter === undefined ? {} : { retryJitter }),
    ...(maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs }),
    ...(minIntervalMs === undefined ? {} : { minIntervalMs }),
    ...(maxIntervalMs === undefined ? {} : { maxIntervalMs }),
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
    ...(overrides.retries ?? profile.retries) === undefined ? {} : { retries: (overrides.retries ?? profile.retries) as number },
    ...(overrides.retryDelayMs ?? profile.retryDelayMs) === undefined ? {} : { retryDelayMs: (overrides.retryDelayMs ?? profile.retryDelayMs) as number },
    ...(overrides.retryJitter ?? profile.retryJitter) === undefined ? {} : { retryJitter: (overrides.retryJitter ?? profile.retryJitter) as number },
    ...(overrides.maxRetryDelayMs ?? profile.maxRetryDelayMs) === undefined ? {} : { maxRetryDelayMs: (overrides.maxRetryDelayMs ?? profile.maxRetryDelayMs) as number },
    ...(overrides.minIntervalMs ?? profile.minIntervalMs) === undefined ? {} : { minIntervalMs: (overrides.minIntervalMs ?? profile.minIntervalMs) as number },
    ...(overrides.maxIntervalMs ?? profile.maxIntervalMs) === undefined ? {} : { maxIntervalMs: (overrides.maxIntervalMs ?? profile.maxIntervalMs) as number },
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

/** Read one optional non-negative-integer field of a config record. */
function optionalNonNegativeInteger(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`providers: embedding config.${key} must be a non-negative integer`);
  }
  return value;
}

/** Read one optional fraction field of a config record. */
function optionalFraction(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`providers: embedding config.${key} must be a number in [0, 1]`);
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
  const retries = optionalInteger(record, 'retries');
  const retryDelayMs = optionalNonNegativeInteger(record, 'retryDelayMs');
  const retryJitter = optionalFraction(record, 'retryJitter');
  const maxRetryDelayMs = optionalInteger(record, 'maxRetryDelayMs');
  const minIntervalMs = optionalNonNegativeInteger(record, 'minIntervalMs');
  const maxIntervalMs = optionalNonNegativeInteger(record, 'maxIntervalMs');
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
    ...(retries === undefined ? {} : { retries }),
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    ...(retryJitter === undefined ? {} : { retryJitter }),
    ...(maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs }),
    ...(minIntervalMs === undefined ? {} : { minIntervalMs }),
    ...(maxIntervalMs === undefined ? {} : { maxIntervalMs }),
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

// ---------------------------------------------------------------------------------------------
// Chat profiles
// ---------------------------------------------------------------------------------------------

/** One chat endpoint: the data half of a model selection. */
export interface LlmProfile {
  /** The OpenAI-compatible base url, without `/chat/completions`. */
  readonly baseUrl: string;
  /** The model name this endpoint serves by default. */
  readonly model: string;
  /** Environment variables that may hold this endpoint's key, tried in first-defined order. */
  readonly apiKeyEnv: readonly string[];
}

/** Built-in chat profiles. `deepseek` is the default tier every harness falls back to. */
export const LLM_PROFILES: Readonly<Record<string, LlmProfile>> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKeyEnv: ['LLM_API_KEY', 'DEEPSEEK_API_KEY'],
  },
};

/** The profile every chat arm uses when its environment names none. */
export const DEFAULT_LLM_PROFILE = 'deepseek';

/**
 * The older root url one generation dispatch has always defaulted to.
 *
 * DeepSeek serves the same API under both `/v1` and the bare root; the two harnesses that read it
 * were written a week apart and kept their own default. Named here rather than spelled twice so
 * the difference is a recorded fact instead of two literals that drifted.
 */
export const LLM_LEGACY_ROOT_URL = 'https://api.deepseek.com';

/** Credentials a secondary chat arm falls back to, in order, when the arm names none. */
export const SECONDARY_LLM_KEY_ENVS: readonly string[] = ['ZHIPU_API_KEY'];

/** The first secondary credential the environment holds, or undefined when it holds none. */
export function secondaryLlmKey(env: Readonly<Record<string, string | undefined>>): string | undefined {
  for (const variable of SECONDARY_LLM_KEY_ENVS) {
    const found = env[variable];
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A resolved chat target: the three fields every provider constructor takes. */
export interface LlmTarget {
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
}

/** Process-wide chat profile table, seeded from the built-in records. */
const llmProfiles = new Map<string, LlmProfile>(Object.entries(LLM_PROFILES));

/** Register a chat profile under a name a harness may ask for by `options.profile`. */
export function registerLlmProfile(name: string, profile: LlmProfile): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`providers: invalid LLM profile name '${name}'`);
  if (profile.baseUrl === '') throw new Error(`providers: LLM profile ${name} needs a baseUrl`);
  if (profile.model === '') throw new Error(`providers: LLM profile ${name} needs a model`);
  llmProfiles.set(name, profile);
}

/** One chat profile, or a refusal that names the profiles that do exist. */
function llmProfileOf(name: string): LlmProfile {
  const profile = llmProfiles.get(name);
  if (profile === undefined) {
    throw new Error(`providers: no LLM profile named '${name}' (declared: ${[...llmProfiles.keys()].sort().join(', ')})`);
  }
  return profile;
}

/** The credential variable names of one profile, in resolution order. */
export function llmApiKeyEnvs(profile: string = DEFAULT_LLM_PROFILE): readonly string[] {
  return llmProfileOf(profile).apiKeyEnv;
}

/** The model a chat arm uses when its environment names none. */
export function defaultLlmModel(): string {
  return llmProfileOf(DEFAULT_LLM_PROFILE).model;
}

/** The base url a chat arm uses when its environment names none (`LLM_BASE_URL` still wins). */
export function defaultLlmBaseUrl(): string {
  return llmProfileOf(DEFAULT_LLM_PROFILE).baseUrl;
}

/**
 * The credential hint a harness prints, e.g. `LLM_API_KEY (preferred) or DEEPSEEK_API_KEY`.
 *
 * Every arm that has to name the missing variable names the same ones in the same order: the
 * profile's list is the single place the order lives, so an arm cannot advertise a variable the
 * resolver never reads.
 */
export function llmKeyHint(keyOrder: LlmKeyOrder = 'preferred'): string {
  const names = keyOrder === 'preferred'
    ? llmApiKeyEnvs()
    : LEGACY_LLM_KEY_ORDERS[keyOrder];
  return keyOrder === 'preferred' ? names.join(' (preferred) or ') : names.join(' or ');
}

/**
 * Which credential variables a call reads, and in what order.
 *
 * `preferred` is the profile's own order (`LLM_API_KEY` before the vendor-named variable). The other
 * two are orders older harnesses already shipped; they are recorded here rather than unified so the
 * seam migration moves no resolution outcome — a harness that asked `DEEPSEEK_API_KEY` first still
 * does, and the one that accepted the product's own variable still does. A new arm uses `preferred`.
 */
export type LlmKeyOrder = 'preferred' | 'vendorFirst' | 'vendorOrProduct';

/** The recorded legacy orders, by name. */
const LEGACY_LLM_KEY_ORDERS: Readonly<Record<Exclude<LlmKeyOrder, 'preferred'>, readonly string[]>> = {
  vendorFirst: ['DEEPSEEK_API_KEY', 'LLM_API_KEY'],
  vendorOrProduct: ['DEEPSEEK_API_KEY', 'NL2CHARTS_API_KEY'],
};

/** The credential variables one order reads, tried in sequence. */
function keyEnvsOf(profile: LlmProfile, order: LlmKeyOrder): readonly string[] {
  return order === 'preferred' ? profile.apiKeyEnv : LEGACY_LLM_KEY_ORDERS[order];
}

/** How one call names the chat profile, model and base url it wants. */
export interface LlmTargetOptions {
  /** A registered profile name; absent means `DEFAULT_LLM_PROFILE`. */
  readonly profile?: string;
  /** A model chosen by the dispatch, outranking `LLM_MODEL` (the `TEXT2VIS_LLM_MODELS` case). */
  readonly model?: string;
  /** A per-arm base url, used when `LLM_BASE_URL` is unset. */
  readonly baseUrl?: string;
  /** Which credential order to resolve; `preferred` (the profile's) when absent. */
  readonly keyOrder?: LlmKeyOrder;
}

/**
 * Resolve a chat target from a profile plus the environment.
 *
 * Precedence is fixed, and every step matches the expression it replaced byte for byte:
 * model is `options.model`, then `LLM_MODEL`, then the profile's model; base url is `LLM_BASE_URL`,
 * then `options.baseUrl`, then the profile's url; the key is the first of the profile's variables
 * that is defined, so an empty `LLM_API_KEY` still wins over a vendor-named variable, exactly as
 * the `??` chain did.
 */
export function llmTargetFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: LlmTargetOptions = {},
): LlmTarget {
  const profile = llmProfileOf(options.profile ?? DEFAULT_LLM_PROFILE);
  const model = options.model ?? env['LLM_MODEL'] ?? profile.model;
  const baseUrl = env['LLM_BASE_URL'] ?? options.baseUrl ?? profile.baseUrl;
  let apiKey = '';
  for (const variable of keyEnvsOf(profile, options.keyOrder ?? 'preferred')) {
    const found = env[variable];
    if (found !== undefined) {
      apiKey = found;
      break;
    }
  }
  return { model, baseUrl, apiKey };
}

// ---------------------------------------------------------------------------------------------
// Vision judge endpoints
// ---------------------------------------------------------------------------------------------

/**
 * An endpoint that can see, as a declaration a person made and one call will check.
 *
 * The previous draft of this table had a `defaultJudgeProvider` that named DeepSeek's base url,
 * DeepSeek's model and `vision: true`. Two of those three were wrong in the same way: DeepSeek's
 * chat models are text-only, so the declaration was a claim about an endpoint that could not keep
 * it, and the only thing standing between that claim and 1,286 means about captions was the probe.
 * A default is the wrong shape for this decision. What an endpoint *is* — its url, its model, how it
 * spells an image, what it does with a temperature — is a fact about a vendor, and facts belong in a
 * table a reader can check rather than in a fallback nobody reads.
 *
 * So each row is one endpoint, every field is one fact that differs between vendors, and adding a
 * vendor is one row. `zhipu` is the only row with evidence behind it, which is why it is the only
 * row: a second row that guessed would be the same defect one line down.
 */
export interface JudgeEndpoint {
  /** The name `--endpoint` selects. */
  readonly name: string;
  /** The chat-completions base url, without `/chat/completions`. */
  readonly baseUrl: string;
  readonly model: string;
  /**
   * The environment variables that may hold this endpoint's key, tried in order.
   *
   * More than one because the same endpoint is reached two ways in this repository: the workflow
   * passes the org secret by its vendor name, and a developer's shell exports the conventional
   * `LLM_API_KEY` that every other job reads. Both are the same key, and requiring the caller to
   * spell it one way is the kind of rule that gets worked around by pasting the key into a file.
   */
  readonly apiKeyEnv: readonly string[];
  /** How this vendor spells an image in a request body. */
  readonly imageDialect: ImageDialect;
  /** The temperature to name, or `null` for "name none and let the endpoint decide". */
  readonly temperature: number | null;
  /** The answer budget the first request carries. */
  readonly maxOutputTokens: number;
  /** The largest budget an escalation may name. */
  readonly answerBudgetCeiling: number;
  /**
   * How long one grading call may take before it is a failed row.
   *
   * A fact about the model, like the temperature. The first reading of this instrument ran on the
   * provider's 60-second default and lost **2 of 8 rows to `llm call timed out`** while the six that
   * answered averaged 49 seconds each: a default chosen for a chat turn is shorter than a vision
   * model that reasons about a figure before writing two integers. Named here rather than raised
   * everywhere, because the text jobs' 60 seconds is correct for them.
   */
  readonly timeoutMs: number;
}

/**
 * The endpoints this instrument knows how to talk to.
 *
 * `zhipu` and its reasons, field by field — the model is `glm-4.5v`, the current vision model on
 * `open.bigmodel.cn` with a documented 16,384-token answer cap, not `glm-4v-plus`, whose name points
 * at a 2024 release. The image is sent as bare base64 because that is what the vendor's own sample
 * sends: `{"url": img_base}` with no `data:` prefix, while this repository's default spelling is
 * OpenAI's `data:image/png;base64,…`. One of the two is refused by any given endpoint and neither
 * failure says which spelling was wrong, so the spelling is declared rather than assumed.
 *
 * `temperature: null` is a statement about evidence, not about taste. The endpoint documents a
 * default of 0.8 and a range this repository has not verified includes 0, and a value outside the
 * range is a 400 on every row. `null` is the one answer that cannot be refused; if a probe run
 * shows the endpoint accepts 0, the row changes in one place and the readings say so.
 *
 * The budget is 1,024 rather than the model's 16,384 because the reply is one JSON object with two
 * integers: a ceiling that large is not a decision anyone made, and `max_tokens` is a limit the
 * escalation can still raise to 16,384 if a reply is ever cut.
 */
export const JUDGE_ENDPOINTS: JudgeEndpoint[] = [
  {
    name: 'zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5v',
    apiKeyEnv: ['ZHIPU_API_KEY', 'LLM_API_KEY'],
    imageDialect: 'bare-base64',
    temperature: null,
    // 4,096 and not 1,024, which is what the first full run was given. On this model the chain of
    // thought is billed inside `max_tokens`, so a cap sized for two integers is a cap on the
    // deliberation that precedes them: run 43979969822 lost 24 of 1,286 rows to replies that ended
    // mid-object at `{"chart_correctness": 2, "readability":`. A cap is a limit and not a
    // reservation — the endpoint bills what it writes, not what it may write — so raising it costs
    // nothing on the rows that never needed it and buys back the 1.9% that did.
    maxOutputTokens: 4096,
    answerBudgetCeiling: 16384,
    // Measured, not guessed: the six rows that answered took 49 s on average and two crossed 60 s.
    // Three minutes leaves room for the tail without making a stuck row cost a quarter of an hour.
    timeoutMs: 180_000,
  },
];

/** The endpoint a judge run uses when neither the flag nor `JUDGE_ENDPOINT` names one. */
export const DEFAULT_JUDGE_ENDPOINT = 'zhipu';

/** Register a vision endpoint, so a run can grade with a model this repository never shipped. */
export function registerJudgeEndpoint(endpoint: JudgeEndpoint): void {
  if (JUDGE_ENDPOINTS.some((row) => row.name === endpoint.name)) {
    throw new Error(`providers: judge endpoint '${endpoint.name}' is already declared`);
  }
  JUDGE_ENDPOINTS.push(endpoint);
}

/** The one declared endpoint with that name, if any. */
export function judgeEndpointOf(name: string): JudgeEndpoint | undefined {
  return JUDGE_ENDPOINTS.find((endpoint) => endpoint.name === name);
}
