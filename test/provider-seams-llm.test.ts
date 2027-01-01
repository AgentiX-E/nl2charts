/**
 * Tests for the chat and judge half of the eval profile seam (`eval/providers.ts`).
 *
 * The embedding half is pinned in `test/nvbench2-providers.test.ts`. The same rule applies here:
 * a vendor is a data record. Every endpoint, model name and credential variable the eval harness
 * ships is a field of a profile, so a harness that resolves a chat model reads the seam instead of
 * spelling a vendor. These tests pin the resolved target of every legacy arm byte for byte, so the
 * migration from a literal to the seam cannot change a request.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JUDGE_ENDPOINT,
  DEFAULT_LLM_PROFILE,
  JUDGE_ENDPOINTS,
  LLM_LEGACY_ROOT_URL,
  LLM_PROFILES,
  SECONDARY_LLM_KEY_ENVS,
  defaultLlmBaseUrl,
  defaultLlmModel,
  judgeEndpointOf,
  llmKeyHint,
  llmTargetFromEnv,
  registerJudgeEndpoint,
  registerLlmProfile,
} from '../eval/providers.js';
import { resolveJudge } from '../eval/text2vis/judge.js';
import { resolveTargets } from '../eval/text2vis/llm.js';
import { buildGenerationProvider } from '../eval/text2vis/generate.js';

describe('chat profiles', () => {
  it('keeps the default chat record as data with its endpoint, model and key variables', () => {
    expect(DEFAULT_LLM_PROFILE).toBe('deepseek');
    expect(LLM_PROFILES['deepseek']).toEqual({
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKeyEnv: ['LLM_API_KEY', 'DEEPSEEK_API_KEY'],
    });
    expect(LLM_LEGACY_ROOT_URL).toBe('https://api.deepseek.com');
    expect(SECONDARY_LLM_KEY_ENVS).toEqual(['ZHIPU_API_KEY']);
    expect(defaultLlmModel()).toBe('deepseek-chat');
  });

  it('resolves the legacy primary target exactly as the text2vis arm did', () => {
    expect(llmTargetFromEnv({})).toEqual({
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
    });
    expect(llmTargetFromEnv({ LLM_MODEL: 'm', LLM_BASE_URL: 'https://x.test/v1', LLM_API_KEY: 'k' })).toEqual({
      model: 'm',
      baseUrl: 'https://x.test/v1',
      apiKey: 'k',
    });
    // The vendor-named variable is the fallback, and an empty override wins over it because the
    // legacy expression used nullish coalescing rather than a truthiness test.
    expect(llmTargetFromEnv({ DEEPSEEK_API_KEY: 'k' }).apiKey).toBe('k');
    expect(llmTargetFromEnv({ LLM_API_KEY: '', DEEPSEEK_API_KEY: 'k' }).apiKey).toBe('');
    // A model named by the dispatch outranks LLM_MODEL, which is what TEXT2VIS_LLM_MODELS relied on.
    expect(llmTargetFromEnv({ LLM_MODEL: 'from-env' }, { model: 'from-dispatch' }).model).toBe('from-dispatch');
    // A per-arm base url sits between the environment override and the profile's own record.
    expect(llmTargetFromEnv({}, { baseUrl: LLM_LEGACY_ROOT_URL }).baseUrl).toBe('https://api.deepseek.com');
    expect(llmTargetFromEnv({ LLM_BASE_URL: 'https://override.test' }, { baseUrl: LLM_LEGACY_ROOT_URL }).baseUrl)
      .toBe('https://override.test');
  });

  it('lets a caller register a profile and resolve it by name, refusing malformed records', () => {
    registerLlmProfile('local-chat', {
      baseUrl: 'https://local.test/v1',
      model: 'local-model',
      apiKeyEnv: ['LOCAL_CHAT_KEY', 'LLM_API_KEY'],
    });
    expect(llmTargetFromEnv({ LOCAL_CHAT_KEY: 'a', LLM_API_KEY: 'b' }, { profile: 'local-chat' }).apiKey).toBe('a');
    expect(llmTargetFromEnv({ LLM_API_KEY: 'b' }, { profile: 'local-chat' })).toEqual({
      model: 'local-model',
      baseUrl: 'https://local.test/v1',
      apiKey: 'b',
    });
    expect(llmTargetFromEnv({}, { profile: 'local-chat' }).apiKey).toBe('');
    expect(() => llmTargetFromEnv({}, { profile: 'missing-profile' })).toThrow(
      "providers: no LLM profile named 'missing-profile'",
    );
    expect(() => registerLlmProfile('bad name', { baseUrl: 'https://x.test', model: 'm', apiKeyEnv: [] })).toThrow(
      "providers: invalid LLM profile name 'bad name'",
    );
    expect(() => registerLlmProfile('empty-url', { baseUrl: '', model: 'm', apiKeyEnv: [] })).toThrow(
      'providers: LLM profile empty-url needs a baseUrl',
    );
    expect(() => registerLlmProfile('empty-model', { baseUrl: 'https://x.test', model: '', apiKeyEnv: [] })).toThrow(
      'providers: LLM profile empty-model needs a model',
    );
  });
});

describe('judge endpoints', () => {
  it('keeps the vision grading endpoint as one data row', () => {
    expect(DEFAULT_JUDGE_ENDPOINT).toBe('zhipu');
    expect(JUDGE_ENDPOINTS.map((endpoint) => endpoint.name)).toEqual(['zhipu']);
    const row = JUDGE_ENDPOINTS[0]!;
    expect(row.baseUrl).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(row.model).toBe('glm-4.5v');
    expect(row.apiKeyEnv).toEqual(['ZHIPU_API_KEY', 'LLM_API_KEY']);
    expect(row.imageDialect).toBe('bare-base64');
    expect(row.temperature).toBeNull();
    expect(row.maxOutputTokens).toBe(4096);
    expect(row.answerBudgetCeiling).toBe(16384);
    expect(row.timeoutMs).toBe(180_000);
    expect(judgeEndpointOf('zhipu')).toBe(row);
    expect(judgeEndpointOf('nope')).toBeUndefined();
  });

  it('resolves the judge through the seam with the same endpoint, model and key order', () => {
    expect(resolveJudge({ ZHIPU_API_KEY: 'z' }).grader).toEqual({ endpoint: 'zhipu', model: 'glm-4.5v' });
    expect(resolveJudge({ LLM_API_KEY: 'l' }).grader.endpoint).toBe('zhipu');
    expect(() => resolveJudge({})).toThrow(/set ZHIPU_API_KEY or LLM_API_KEY/);
    expect(() => resolveJudge({ ZHIPU_API_KEY: 'z' }, 'openai')).toThrow(
      /no endpoint named "openai": this repository declares zhipu/,
    );
  });

  it('accepts a registered endpoint, so a user can grade with a vision model the repo has never heard of', () => {
    registerJudgeEndpoint({
      name: 'local-vision',
      baseUrl: 'https://vision.test/v1',
      model: 'vision-1',
      apiKeyEnv: ['VISION_KEY'],
      imageDialect: 'data-url',
      temperature: 0,
      maxOutputTokens: 512,
      answerBudgetCeiling: 1024,
      timeoutMs: 1000,
    });
    try {
      expect(judgeEndpointOf('local-vision')?.model).toBe('vision-1');
      const resolved = resolveJudge({ VISION_KEY: 'v' }, 'local-vision');
      expect(resolved.grader).toEqual({ endpoint: 'local-vision', model: 'vision-1' });
      expect(resolved.imageDialect).toBe('data-url');
      // A duplicate name is refused rather than silently replacing a graded row.
      expect(() => registerJudgeEndpoint({
        name: 'local-vision',
        baseUrl: 'https://vision.test/v2',
        model: 'vision-2',
        apiKeyEnv: [],
        imageDialect: 'data-url',
        temperature: 0,
        maxOutputTokens: 512,
        answerBudgetCeiling: 1024,
        timeoutMs: 1000,
      })).toThrow("providers: judge endpoint 'local-vision' is already declared");
    } finally {
      // Leave the process-wide table as the suite found it.
      const at = JUDGE_ENDPOINTS.findIndex((endpoint) => endpoint.name === 'local-vision');
      if (at >= 0) (JUDGE_ENDPOINTS as unknown as unknown[]).splice(at, 1);
    }
  });
});

describe('characterization of the migrated arms', () => {
  it('keeps resolveTargets resolving the same two targets it did before the seam', () => {
    expect(resolveTargets({})).toEqual([
      { model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKey: '' },
    ]);
    expect(resolveTargets({
      LLM_MODEL: 'deepseek-reasoner',
      LLM_BASE_URL: 'https://mirror.test/v1',
      DEEPSEEK_API_KEY: 'k',
    })).toEqual([
      { model: 'deepseek-reasoner', baseUrl: 'https://mirror.test/v1', apiKey: 'k' },
    ]);
    expect(resolveTargets({ TEXT2VIS_LLM_MODELS: 'm1,m2', LLM_API_KEY: 'k', ZHIPU_API_KEY: 'z' })).toEqual([
      { model: 'm1', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' },
      { model: 'm2', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'z' },
    ]);
    expect(resolveTargets({ BIRD_SECOND_MODEL: 'second', BIRD_SECOND_API_KEY: 'b', LLM_API_KEY: 'k' })).toEqual([
      { model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' },
      { model: 'second', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'b' },
    ]);
    // With no secondary credential in the environment the arm falls back to the primary's key.
    expect(resolveTargets({ BIRD_SECOND_MODEL: 'second', LLM_API_KEY: 'k' })).toEqual([
      { model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' },
      { model: 'second', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' },
    ]);
  });

  it('keeps the generation dispatch on its older root url', () => {
    const seen: { baseUrl: string; apiKey: string; model: string }[] = [];
    const factory = (options: { baseUrl: string; apiKey: string; model: string }) => {
      seen.push(options);
      return options as never;
    };
    buildGenerationProvider({ DEEPSEEK_API_KEY: 'secret' }, factory);
    expect(seen[0]).toEqual({ baseUrl: 'https://api.deepseek.com', apiKey: 'secret', model: 'deepseek-chat' });
    buildGenerationProvider({ LLM_API_KEY: 'k', LLM_BASE_URL: 'https://x', LLM_MODEL: 'm' }, factory);
    expect(seen[1]).toEqual({ baseUrl: 'https://x', apiKey: 'k', model: 'm' });
    expect(() => buildGenerationProvider({}, factory)).toThrow(/no key/);
  });
});


describe('recorded key orders and the default base url (round 511)', () => {
  it('names the default base url from the profile record rather than a second literal', () => {
    expect(defaultLlmBaseUrl()).toBe(LLM_PROFILES['deepseek']?.baseUrl);
    expect(defaultLlmBaseUrl()).toBe('https://api.deepseek.com/v1');
  });

  it('renders the credential hint for each order from the variable lists themselves', () => {
    expect(llmKeyHint()).toBe('LLM_API_KEY (preferred) or DEEPSEEK_API_KEY');
    expect(llmKeyHint('vendorFirst')).toBe('DEEPSEEK_API_KEY or LLM_API_KEY');
    expect(llmKeyHint('vendorOrProduct')).toBe('DEEPSEEK_API_KEY or NL2CHARTS_API_KEY');
  });

  it('keeps each legacy harness on the order it shipped', () => {
    // vendorFirst: the vendor-named variable wins, as the graph/live/adversarial arms always read it.
    expect(llmTargetFromEnv({ DEEPSEEK_API_KEY: 'vendor', LLM_API_KEY: 'generic' }, { keyOrder: 'vendorFirst' }).apiKey)
      .toBe('vendor');
    // vendorOrProduct: the product's own variable is the fallback (eval/semantic-bench).
    expect(llmTargetFromEnv({ DEEPSEEK_API_KEY: 'vendor', NL2CHARTS_API_KEY: 'product' }, { keyOrder: 'vendorOrProduct' }).apiKey)
      .toBe('vendor');
    expect(llmTargetFromEnv({ NL2CHARTS_API_KEY: 'product' }, { keyOrder: 'vendorOrProduct' }).apiKey).toBe('product');
    expect(llmTargetFromEnv({}, { keyOrder: 'vendorOrProduct' }).apiKey).toBe('');
    // preferred: the generic variable wins (the profile's own order).
    expect(llmTargetFromEnv({ DEEPSEEK_API_KEY: 'vendor', LLM_API_KEY: 'generic' }, { keyOrder: 'preferred' }).apiKey)
      .toBe('generic');
    expect(llmTargetFromEnv({ DEEPSEEK_API_KEY: 'vendor', LLM_API_KEY: 'generic' }).apiKey).toBe('generic');
  });
});
