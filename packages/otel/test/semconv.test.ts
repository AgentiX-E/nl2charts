import { describe, expect, it } from 'vitest';
import { METRIC_DEFINITIONS } from '../src/metrics.js';
import {
  DEFAULT_ATTRIBUTE_PREFIX,
  DEFAULT_HISTOGRAM_BUCKETS,
  DEFAULT_LOG_CONTENT,
  DEFAULT_LOGS_LEVEL,
  DEFAULT_MAX_LOG_VALUE_CHARS,
  DEFAULT_METRIC_DIMENSIONS,
  OTEL_ATTRIBUTE_MAP,
  OTEL_SCOPE_NAME,
  OTEL_SCOPE_VERSION,
  OTEL_SEMCONV_VERSION,
  libraryAttribute,
  prefixAttributeKey,
  resolveHistogramBuckets,
} from '../src/semconv.js';

describe('semantic convention table', () => {
  it('pins the semantic convention release and defaults', () => {
    expect(OTEL_SEMCONV_VERSION).toBe('1.45.0');
    expect(OTEL_SCOPE_NAME).toBe('@agentix-e/nl2charts-otel');
    expect(OTEL_SCOPE_VERSION).toBe('1.0.0');
    expect(DEFAULT_ATTRIBUTE_PREFIX).toBe('nl2charts.');
    expect(DEFAULT_MAX_LOG_VALUE_CHARS).toBe(512);
    expect(DEFAULT_LOGS_LEVEL).toBe('error');
    expect(DEFAULT_LOG_CONTENT).toBe('none');
    expect(DEFAULT_METRIC_DIMENSIONS).toBe('all');
  });

  it('pins every GenAI, HTTP and DB attribute name', () => {
    expect(OTEL_ATTRIBUTE_MAP).toEqual({
      genAi: {
        system: 'gen_ai.system',
        requestModel: 'gen_ai.request.model',
        responseModel: 'gen_ai.response.model',
        operationName: 'gen_ai.operation.name',
        inputTokens: 'gen_ai.usage.input_tokens',
        outputTokens: 'gen_ai.usage.output_tokens',
        cacheReadInputTokens: 'gen_ai.usage.cache_read.input_tokens',
        reasoningTokens: 'gen_ai.usage.reasoning_tokens',
        finishReasons: 'gen_ai.response.finish_reasons',
      },
      http: {
        method: 'http.request.method',
        serverAddress: 'server.address',
        statusCode: 'http.response.status_code',
        resendCount: 'http.request.resend_count',
        errorType: 'error.type',
      },
      db: {
        system: 'db.system',
        operationName: 'db.operation.name',
      },
      error: {
        type: 'error.type',
      },
    });
    expect(Object.isFrozen(OTEL_ATTRIBUTE_MAP)).toBe(true);
    expect(Object.isFrozen(OTEL_ATTRIBUTE_MAP.genAi)).toBe(true);
  });

  it('defines exactly the sixteen wired metrics with stable units', () => {
    expect(Object.keys(METRIC_DEFINITIONS).sort()).toEqual([
      'nl2charts.callback.errors',
      'nl2charts.llm.calls',
      'nl2charts.llm.duration',
      'nl2charts.llm.errors',
      'nl2charts.llm.tokens',
      'nl2charts.request.duration',
      'nl2charts.requests',
      'nl2charts.requests.active',
      'nl2charts.rows.returned',
      'nl2charts.stage.duration',
      'nl2charts.stage.failures',
      'nl2charts.telemetry.dropped',
      'nl2charts.transport.attempts',
      'nl2charts.transport.duration',
      'nl2charts.validation.checks',
      'nl2charts.validation.failures',
    ]);
    expect(METRIC_DEFINITIONS['nl2charts.requests']).toMatchObject({ kind: 'counter', unit: '{request}' });
    expect(METRIC_DEFINITIONS['nl2charts.request.duration']).toMatchObject({
      kind: 'histogram',
      unit: 'ms',
      buckets: 'durationMs',
    });
    expect(METRIC_DEFINITIONS['nl2charts.requests.active'].kind).toBe('updowncounter');
    expect(METRIC_DEFINITIONS['nl2charts.rows.returned']).toMatchObject({ unit: '{row}', buckets: 'rows' });
    expect(METRIC_DEFINITIONS['nl2charts.llm.tokens'].unit).toBe('{token}');
    expect('nl2charts.callback.duration' in METRIC_DEFINITIONS).toBe(false);
  });

  it('keeps default histogram buckets strictly ascending and frozen', () => {
    for (const group of [DEFAULT_HISTOGRAM_BUCKETS.durationMs, DEFAULT_HISTOGRAM_BUCKETS.tokens, DEFAULT_HISTOGRAM_BUCKETS.rows]) {
      expect(group.length).toBeGreaterThan(3);
      for (let index = 1; index < group.length; index += 1) {
        expect(group[index]).toBeGreaterThan(group[index - 1] ?? Number.NEGATIVE_INFINITY);
      }
      expect(Object.isFrozen(group)).toBe(true);
    }
    expect(Object.isFrozen(DEFAULT_HISTOGRAM_BUCKETS)).toBe(true);
  });

  it('resolves bucket overrides: sorts, copies and falls back on invalid input', () => {
    const resolved = resolveHistogramBuckets({ durationMs: [30, 1, 10], tokens: [] });
    expect(resolved.durationMs).toEqual([1, 10, 30]);
    expect(resolved.tokens).toBe(DEFAULT_HISTOGRAM_BUCKETS.tokens);
    expect(resolved.rows).toBe(DEFAULT_HISTOGRAM_BUCKETS.rows);

    const invalid = resolveHistogramBuckets({ durationMs: [1, Number.NaN] });
    expect(invalid.durationMs).toBe(DEFAULT_HISTOGRAM_BUCKETS.durationMs);

    const negative = resolveHistogramBuckets({ rows: [0, -1] });
    expect(negative.rows).toBe(DEFAULT_HISTOGRAM_BUCKETS.rows);

    const defaults = resolveHistogramBuckets(undefined);
    expect(defaults.durationMs).toBe(DEFAULT_HISTOGRAM_BUCKETS.durationMs);
  });

  it('rewrites library-owned attribute keys with the configured prefix only', () => {
    expect(prefixAttributeKey('nl2charts.surface', 'nl2charts.')).toBe('nl2charts.surface');
    expect(prefixAttributeKey('nl2charts.surface', 'acme.')).toBe('acme.surface');
    expect(prefixAttributeKey('app.tenant', 'acme.')).toBe('app.tenant');
    expect(prefixAttributeKey('gen_ai.system', 'acme.')).toBe('gen_ai.system');
    expect(libraryAttribute('acme.', 'stage')).toBe('acme.stage');
    expect(libraryAttribute('nl2charts.', 'stage')).toBe('nl2charts.stage');
  });
});
