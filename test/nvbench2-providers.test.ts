/**
 * Tests for the eval profile seam (`eval/providers.ts`).
 *
 * Profiles are data: these tests pin the resolved spec of each legacy mode (so frozen workflows
 * keep resolving to the same endpoint), the config-JSON extension path a runner uses to reach a
 * provider the repository has never heard of, and every refusal that keeps a missing credential
 * from silently turning into a hash-tier straw man.
 */
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_EMBEDDING_PROFILES,
  DEFAULT_HOSTED_EMBEDDING_PROFILE,
  ZHIPU_EMBEDDING_BASE_URL,
  ZHIPU_EMBEDDING_MODEL,
  embeddingModeNames,
  embeddingProfileFromConfig,
  embeddingSpecFromEnv,
  isEmbeddingMode,
  registerEmbeddingProfile,
} from '../eval/providers.js';

describe('embedding profiles', () => {
  it('keeps the zhipu record as data with its published endpoint and model', () => {
    expect(DEFAULT_HOSTED_EMBEDDING_PROFILE).toBe('zhipu');
    expect(BUILTIN_EMBEDDING_PROFILES['zhipu']).toEqual({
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
    });
    expect(BUILTIN_EMBEDDING_PROFILES['hash']).toEqual({ kind: 'hash' });
  });

  it('turns off, hash, auto and the built-in profile into the expected specs', () => {
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'off' })).toBeUndefined();
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'hash' })).toEqual({ kind: 'hash' });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'hash', NVBENCH2_EMBEDDING_BASE_URL: 'https://x.test' })).toEqual({ kind: 'hash' });
    expect(embeddingSpecFromEnv({})).toEqual({ kind: 'hash' });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'auto' })).toEqual({ kind: 'hash' });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'auto', ZHIPU_API_KEY: '' })).toEqual({ kind: 'hash' });
    expect(embeddingSpecFromEnv({ ZHIPU_API_KEY: 'k' })).toEqual({
      kind: 'http',
      baseUrl: ZHIPU_EMBEDDING_BASE_URL,
      model: ZHIPU_EMBEDDING_MODEL,
      apiKey: 'k',
      retries: 8,
      retryDelayMs: 1500,
      retryJitter: 0.5,
      maxRetryDelayMs: 30000,
      minIntervalMs: 200,
      maxIntervalMs: 5000,
    });
  });

  it('applies generic and endpoint overrides to the hosted profile', () => {
    expect(embeddingSpecFromEnv({
      NVBENCH2_EMBEDDING: 'zhipu',
      ZHIPU_API_KEY: 'profile',
      NVBENCH2_EMBEDDING_API_KEY: 'generic',
      NVBENCH2_EMBEDDING_BASE_URL: 'https://example.test/v1',
      NVBENCH2_EMBEDDING_MODEL: 'embedding-3',
    })).toEqual({
      kind: 'http',
      baseUrl: 'https://example.test/v1',
      model: 'embedding-3',
      apiKey: 'generic',
      retries: 8,
      retryDelayMs: 1500,
      retryJitter: 0.5,
      maxRetryDelayMs: 30000,
      minIntervalMs: 200,
      maxIntervalMs: 5000,
    });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'zhipu', NVBENCH2_EMBEDDING_API_KEY: 'onlyg' }))
      .toMatchObject({ apiKey: 'onlyg', baseUrl: ZHIPU_EMBEDDING_BASE_URL });
    expect(embeddingSpecFromEnv({
      NVBENCH2_EMBEDDING: 'zhipu',
      ZHIPU_API_KEY: 'k',
      NVBENCH2_EMBEDDING_BASE_URL: '',
      NVBENCH2_EMBEDDING_MODEL: '',
    })).toMatchObject({ baseUrl: ZHIPU_EMBEDDING_BASE_URL, model: ZHIPU_EMBEDDING_MODEL });
  });

  it('refuses an explicit hosted profile without a credential and an unknown mode', () => {
    expect(() => embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'zhipu' })).toThrow(
      'NVBENCH2_EMBEDDING=zhipu needs ZHIPU_API_KEY (or NVBENCH2_EMBEDDING_API_KEY)',
    );
    expect(() => embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'zhipu', ZHIPU_API_KEY: '' })).toThrow(
      'NVBENCH2_EMBEDDING=zhipu needs ZHIPU_API_KEY (or NVBENCH2_EMBEDDING_API_KEY)',
    );
    expect(() => embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'nope' })).toThrow(
      `NVBENCH2_EMBEDDING must be one of off, auto, config, hash, zhipu; got 'nope'`,
    );
  });

  it('reads a provider the repository has never heard of from NVBENCH2_EMBEDDING_CONFIG', () => {
    const config = JSON.stringify({
      kind: 'http',
      baseUrl: 'https://host.test/v1',
      model: 'custom-model',
      apiKeyEnv: 'MY_EMBED_KEY',
      dimensions: 256,
      batchSize: 16,
      timeoutMs: 5000,
    });
    const env = { NVBENCH2_EMBEDDING: 'config', NVBENCH2_EMBEDDING_CONFIG: config, MY_EMBED_KEY: 'secret' };
    expect(embeddingSpecFromEnv(env)).toEqual({
      kind: 'http',
      baseUrl: 'https://host.test/v1',
      model: 'custom-model',
      apiKey: 'secret',
      dimensions: 256,
      batchSize: 16,
      timeoutMs: 5000,
    });
    // A literal key wins over the environment variable; a missing variable resolves to no key.
    expect(embeddingProfileFromConfig(JSON.stringify({ kind: 'http', apiKey: 'literal', apiKeyEnv: 'MISSING' }), {})).toEqual({
      kind: 'http',
      apiKey: 'literal',
    });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING_CONFIG: config, MY_EMBED_KEY: '' })).toMatchObject({ kind: 'http' });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'auto', NVBENCH2_EMBEDDING_CONFIG: config, MY_EMBED_KEY: 'k' }))
      .toMatchObject({ baseUrl: 'https://host.test/v1', apiKey: 'k' });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING_CONFIG: '{"kind":"hash"}' })).toEqual({ kind: 'hash' });
  });

  it('lets the environment override retry and pacing options and refuses ill-typed values', () => {
    expect(embeddingSpecFromEnv({
      NVBENCH2_EMBEDDING: 'zhipu',
      ZHIPU_API_KEY: 'k',
      NVBENCH2_EMBEDDING_RETRIES: '10',
      NVBENCH2_EMBEDDING_RETRY_DELAY_MS: '2000',
      NVBENCH2_EMBEDDING_RETRY_JITTER: '0.25',
      NVBENCH2_EMBEDDING_MAX_RETRY_DELAY_MS: '60000',
      NVBENCH2_EMBEDDING_MIN_INTERVAL_MS: '600',
      NVBENCH2_EMBEDDING_MAX_INTERVAL_MS: '15000',
    })).toMatchObject({
      retries: 10,
      retryDelayMs: 2000,
      retryJitter: 0.25,
      maxRetryDelayMs: 60000,
      minIntervalMs: 600,
      maxIntervalMs: 15000,
    });
    expect(embeddingSpecFromEnv({
      NVBENCH2_EMBEDDING: 'zhipu',
      ZHIPU_API_KEY: 'k',
      NVBENCH2_EMBEDDING_RETRIES: '',
      NVBENCH2_EMBEDDING_MIN_INTERVAL_MS: '0',
    })).toMatchObject({ retries: 8, minIntervalMs: 0 });
    for (const [key, value, message] of [
      ['NVBENCH2_EMBEDDING_RETRIES', '0', 'providers: NVBENCH2_EMBEDDING_RETRIES must be an integer >= 1'],
      ['NVBENCH2_EMBEDDING_RETRY_DELAY_MS', '-1', 'providers: NVBENCH2_EMBEDDING_RETRY_DELAY_MS must be an integer >= 0'],
      ['NVBENCH2_EMBEDDING_RETRY_JITTER', '1.5', 'providers: NVBENCH2_EMBEDDING_RETRY_JITTER must be a number in [0, 1]'],
      ['NVBENCH2_EMBEDDING_MAX_RETRY_DELAY_MS', '0', 'providers: NVBENCH2_EMBEDDING_MAX_RETRY_DELAY_MS must be an integer >= 1'],
      ['NVBENCH2_EMBEDDING_MIN_INTERVAL_MS', 'x', 'providers: NVBENCH2_EMBEDDING_MIN_INTERVAL_MS must be an integer >= 0'],
      ['NVBENCH2_EMBEDDING_MAX_INTERVAL_MS', '1.5', 'providers: NVBENCH2_EMBEDDING_MAX_INTERVAL_MS must be an integer >= 0'],
    ] as const) {
      expect(() => embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'zhipu', ZHIPU_API_KEY: 'k', [key]: value })).toThrow(message);
    }
  });

  it('lets a config profile set the retry and pacing options and refuses ill-typed ones', () => {
    const config = {
      kind: 'http', baseUrl: 'https://host.test/v1', model: 'm', apiKey: 'k',
      retries: 5, retryDelayMs: 250, retryJitter: 0.25, maxRetryDelayMs: 4000, minIntervalMs: 100, maxIntervalMs: 900,
    };
    expect(embeddingProfileFromConfig(JSON.stringify(config), {})).toEqual({
      kind: 'http', baseUrl: 'https://host.test/v1', model: 'm', apiKey: 'k',
      retries: 5, retryDelayMs: 250, retryJitter: 0.25, maxRetryDelayMs: 4000, minIntervalMs: 100, maxIntervalMs: 900,
    });
    for (const field of ['retries', 'maxRetryDelayMs']) {
      expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', [field]: 0 }), {})).toThrow(
        `providers: embedding config.${field} must be a positive integer`,
      );
    }
    for (const field of ['retryDelayMs', 'minIntervalMs', 'maxIntervalMs']) {
      expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', [field]: -1 }), {})).toThrow(
        `providers: embedding config.${field} must be a non-negative integer`,
      );
    }
    for (const bad of [1.5, -0.1]) {
      expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', retryJitter: bad }), {})).toThrow(
        'providers: embedding config.retryJitter must be a number in [0, 1]',
      );
    }
    expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', retryJitter: 'x' }), {})).toThrow(
      'providers: embedding config.retryJitter must be a number in [0, 1]',
    );
  });

  it('refuses a missing or malformed config and every ill-typed field', () => {
    expect(() => embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'config' })).toThrow(
      'NVBENCH2_EMBEDDING=config needs NVBENCH2_EMBEDDING_CONFIG (a JSON provider profile)',
    );
    expect(() => embeddingProfileFromConfig('{', {})).toThrow('providers: NVBENCH2_EMBEDDING_CONFIG must be valid JSON');
    expect(() => embeddingProfileFromConfig('[]', {})).toThrow('providers: NVBENCH2_EMBEDDING_CONFIG must be a JSON object');
    expect(() => embeddingProfileFromConfig('null', {})).toThrow('providers: NVBENCH2_EMBEDDING_CONFIG must be a JSON object');
    expect(() => embeddingProfileFromConfig('{}', {})).toThrow('providers: embedding config needs a non-empty kind');
    expect(() => embeddingProfileFromConfig('{"kind":""}', {})).toThrow('providers: embedding config needs a non-empty kind');
    for (const field of ['kind', 'baseUrl', 'model', 'apiKeyEnv', 'apiKey']) {
      expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', [field]: 7 }), {})).toThrow(
        `providers: embedding config.${field} must be a string`,
      );
    }
    for (const field of ['dimensions', 'batchSize', 'timeoutMs']) {
      expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', [field]: 1.5 }), {})).toThrow(
        `providers: embedding config.${field} must be a positive integer`,
      );
      expect(() => embeddingProfileFromConfig(JSON.stringify({ kind: 'http', [field]: 0 }), {})).toThrow(
        `providers: embedding config.${field} must be a positive integer`,
      );
    }
  });

  it('lets a registered profile be named by a CLI and resolved without a hard-coded branch', () => {
    registerEmbeddingProfile('local-test', { kind: 'http', baseUrl: 'https://local.test/v1', model: 'm', apiKeyEnv: 'LOCAL_TEST_KEY' });
    expect(embeddingModeNames()).toContain('local-test');
    expect(embeddingModeNames().indexOf('hash')).toBeLessThan(embeddingModeNames().indexOf('local-test'));
    expect(isEmbeddingMode('local-test')).toBe(true);
    expect(isEmbeddingMode('off')).toBe(true);
    expect(isEmbeddingMode('auto')).toBe(true);
    expect(isEmbeddingMode('config')).toBe(true);
    expect(isEmbeddingMode('zhipu')).toBe(true);
    expect(isEmbeddingMode('unknown')).toBe(false);
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'local-test', LOCAL_TEST_KEY: 'secret' })).toEqual({
      kind: 'http',
      baseUrl: 'https://local.test/v1',
      model: 'm',
      apiKey: 'secret',
    });
    expect(() => embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'local-test' })).toThrow(
      'NVBENCH2_EMBEDDING=local-test needs LOCAL_TEST_KEY (or NVBENCH2_EMBEDDING_API_KEY)',
    );
    // A profile that names no key variable needs no key at all.
    registerEmbeddingProfile('anonymous-test', { kind: 'http', baseUrl: 'https://anon.test/v1', model: 'm' });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'anonymous-test' })).toEqual({
      kind: 'http', baseUrl: 'https://anon.test/v1', model: 'm',
    });
    registerEmbeddingProfile('sized-test', { kind: 'hash', dimensions: 32, batchSize: 8, timeoutMs: 1500 });
    expect(embeddingSpecFromEnv({ NVBENCH2_EMBEDDING: 'sized-test' })).toEqual({
      kind: 'hash', dimensions: 32, batchSize: 8, timeoutMs: 1500,
    });
    expect(() => registerEmbeddingProfile('bad name', { kind: 'hash' })).toThrow("providers: invalid embedding profile name 'bad name'");
    expect(() => registerEmbeddingProfile('', { kind: 'hash' })).toThrow("providers: invalid embedding profile name ''");
  });
});
