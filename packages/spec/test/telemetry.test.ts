import { describe, expect, it } from 'vitest';
import {
  ABSOLUTE_DIMENSION_LIMITS,
  DEFAULT_DIMENSION_LIMITS,
  DEFAULT_LOG_CONTENT,
  DEFAULT_LOG_LEVEL,
  DEFAULT_RESERVED_DIMENSION_PREFIXES,
  LOG_EVENT_CODES,
  LOG_EVENT_MESSAGES,
  LOG_LEVELS,
  LOG_LEVEL_SEVERITY,
  MAX_VALIDATION_ISSUES,
  PIPELINE_SURFACES,
  VALIDATION_TARGETS,
  VALIDATION_VALIDATORS,
  dimensionKey,
  logLevelAllows,
  mergeDimensions,
  sanitizeDimensions,
} from '../src/telemetry.js';
import type { Dimensions } from '../src/telemetry.js';

describe('telemetry vocabularies', () => {
  it('exports closed, unique vocabularies and fixed defaults', () => {
    expect(new Set(PIPELINE_SURFACES).size).toBe(PIPELINE_SURFACES.length);
    expect(new Set(VALIDATION_VALIDATORS).size).toBe(VALIDATION_VALIDATORS.length);
    expect(new Set(VALIDATION_TARGETS).size).toBe(VALIDATION_TARGETS.length);
    expect(new Set(LOG_EVENT_CODES).size).toBe(LOG_EVENT_CODES.length);
    expect(VALIDATION_VALIDATORS).toContain('result.schema');
    expect(VALIDATION_VALIDATORS).toContain('llm.reply_shape');
    expect(VALIDATION_TARGETS).toContain('result');
    expect(LOG_EVENT_CODES).toContain('validation.failed');
    expect(LOG_EVENT_CODES).toContain('telemetry.dropped');
    expect(Object.keys(LOG_EVENT_MESSAGES).sort()).toEqual([...LOG_EVENT_CODES].sort());
    for (const code of LOG_EVENT_CODES) expect(LOG_EVENT_MESSAGES[code].length).toBeLessThanOrEqual(40);
    expect(DEFAULT_DIMENSION_LIMITS).toEqual({ maxKeys: 32, maxKeyLength: 64, maxValueLength: 256 });
    expect(ABSOLUTE_DIMENSION_LIMITS.maxKeys).toBeGreaterThan(DEFAULT_DIMENSION_LIMITS.maxKeys);
    expect(DEFAULT_RESERVED_DIMENSION_PREFIXES).toEqual(['nl2charts.', 'otel.']);
    expect(MAX_VALIDATION_ISSUES).toBe(10);
    expect(DEFAULT_LOG_LEVEL).toBe('off');
    expect(DEFAULT_LOG_CONTENT).toBe('none');
    expect(LOG_LEVEL_SEVERITY.error).toBeGreaterThan(LOG_LEVEL_SEVERITY.warn);
    expect(LOG_LEVELS).toEqual(['debug', 'info', 'warn', 'error']);
  });
});

describe('sanitizeDimensions', () => {
  it('returns empty dimensions for missing or non-object input and reports the drop', () => {
    expect(sanitizeDimensions(undefined)).toEqual({ dimensions: {}, dropped: [] });
    expect(sanitizeDimensions(null)).toEqual({ dimensions: {}, dropped: [] });
    expect(sanitizeDimensions(['a'])).toEqual({
      dimensions: {},
      dropped: [{ key: '', reason: 'invalid-value' }],
    });
    expect(sanitizeDimensions('a=1')).toEqual({
      dimensions: {},
      dropped: [{ key: '', reason: 'invalid-value' }],
    });
  });

  it('normalises keys to lowercase and keeps string, number and boolean values', () => {
    const result = sanitizeDimensions({ 'App.Tenant': 'acme', 'App.Route': '/ask', 'App.Retry': 2, Canary: true });
    expect(result.dropped).toEqual([]);
    expect(result.dimensions).toEqual({ 'app.tenant': 'acme', 'app.route': '/ask', 'app.retry': 2, canary: true });
  });

  it('lets a later normalised duplicate overwrite an earlier one without consuming a slot', () => {
    const result = sanitizeDimensions({ 'App.Tenant': 'first', 'app.tenant': 'second' }, { maxKeys: 1 });
    expect(result).toEqual({ dimensions: { 'app.tenant': 'second' }, dropped: [] });
  });

  it('drops invalid keys, reserved prefixes, invalid values, over-long values and over-limit keys', () => {
    const input = {
      '9bad': 'x',
      'has space': 'x',
      '': 'x',
      'nl2charts.surface': 'fake',
      'OTEL.resource': 'fake',
      'bad-array': ['a'],
      'bad-object': { a: 1 },
      'bad-null': null,
      'bad-nan': Number.NaN,
      'bad-inf': Number.POSITIVE_INFINITY,
      'too-long': 'x'.repeat(300),
      a: 1,
      b: 2,
    };
    const result = sanitizeDimensions(input, { maxKeys: 1 });
    expect(result.dimensions).toEqual({ a: 1 });
    expect(result.dropped).toEqual([
      { key: '9bad', reason: 'invalid-key' },
      { key: 'has space', reason: 'invalid-key' },
      { key: '', reason: 'invalid-key' },
      { key: 'nl2charts.surface', reason: 'reserved' },
      { key: 'otel.resource', reason: 'reserved' },
      { key: 'bad-array', reason: 'invalid-value' },
      { key: 'bad-object', reason: 'invalid-value' },
      { key: 'bad-null', reason: 'invalid-value' },
      { key: 'bad-nan', reason: 'invalid-value' },
      { key: 'bad-inf', reason: 'invalid-value' },
      { key: 'too-long', reason: 'too-long' },
      { key: 'b', reason: 'over-limit' },
    ]);
  });

  it('drops an over-long key rather than truncating it', () => {
    const result = sanitizeDimensions({ ['a'.repeat(65)]: 'x' });
    expect(result.dimensions).toEqual({});
    expect(result.dropped).toEqual([{ key: 'a'.repeat(65), reason: 'too-long' }]);
  });

  it('honours custom limits and reserved prefixes and clamps to absolute ceilings', () => {
    const custom = sanitizeDimensions(
      { reserved_x: 'no', ok: 'yes', long: 'abcd' },
      { maxKeys: 1, maxKeyLength: 20, maxValueLength: 3, reservedPrefixes: ['reserved_'] },
    );
    expect(custom.dimensions).toEqual({ ok: 'yes' });
    expect(custom.dropped).toEqual([
      { key: 'reserved_x', reason: 'reserved' },
      { key: 'long', reason: 'too-long' },
    ]);

    const huge = { ...Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${i}`, i])) };
    const clamped = sanitizeDimensions(huge, { maxKeys: 1000, maxKeyLength: 1000, maxValueLength: 1000 });
    expect(Object.keys(clamped.dimensions)).toHaveLength(ABSOLUTE_DIMENSION_LIMITS.maxKeys);
    expect(clamped.dropped).toHaveLength(70 - ABSOLUTE_DIMENSION_LIMITS.maxKeys);
    const hugeValue = sanitizeDimensions({ key: 'x'.repeat(2000) }, { maxValueLength: 5000 });
    expect(hugeValue.dimensions).toEqual({});
    expect(hugeValue.dropped).toEqual([{ key: 'key', reason: 'too-long' }]);

    for (const ignored of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const fallback = sanitizeDimensions({ a: 1 }, { maxKeys: ignored, maxValueLength: ignored });
      expect(fallback.dimensions).toEqual({ a: 1 });
    }
  });

  it('throws TypeError in strict mode for non-object input and the first invalid entry', () => {
    expect(() => sanitizeDimensions('nope', { strict: true })).toThrow(TypeError);
    expect(() => sanitizeDimensions({ 'nl2charts.x': 1 }, { strict: true })).toThrow(/reserved/);
    expect(() => sanitizeDimensions({ '9bad': 1 }, { strict: true })).toThrow(/invalid-key/);
    expect(() => sanitizeDimensions({ ok: 1, x: Number.NaN }, { strict: true })).toThrow(/invalid-value/);
    expect(() => sanitizeDimensions({ ['a'.repeat(65)]: 1 }, { strict: true })).toThrow(/too-long/);
    expect(() => sanitizeDimensions({ a: 1, b: 2 }, { maxKeys: 1, strict: true })).toThrow(/over-limit/);
  });
});

describe('mergeDimensions', () => {
  it('merges low to high precedence and skips undefined layers', () => {
    const resource: Dimensions = { 'app.tenant': 'acme', 'app.env': 'prod' };
    const request: Dimensions = { 'app.tenant': 'other', 'app.route': '/ask' };
    expect(mergeDimensions(resource, undefined, request)).toEqual({
      'app.tenant': 'other',
      'app.env': 'prod',
      'app.route': '/ask',
    });
    expect(mergeDimensions()).toEqual({});
    expect(mergeDimensions(undefined, undefined)).toEqual({});
  });
});

describe('dimensionKey', () => {
  it('builds a canonical sorted key over present keys only', () => {
    const dims: Dimensions = { 'app.tenant': 'acme', 'app.route': '/ask', 'app.retry': 2 };
    expect(dimensionKey(dims, ['app.route', 'app.tenant'])).toBe('app.route=/ask,app.tenant=acme');
    expect(dimensionKey(dims, ['app.tenant', 'app.missing'])).toBe('app.tenant=acme');
    expect(dimensionKey(dims, [])).toBe('');
    expect(dimensionKey({}, ['app.tenant'])).toBe('');
    expect(dimensionKey(dims, ['app.retry', 'app.tenant'])).toBe('app.retry=2,app.tenant=acme');
  });
});

describe('validateResult', () => {
  it('accepts a valid result and reports no issues', async () => {
    const { validateResult } = await import('../src/result.js');
    expect(validateResult({ columns: ['a'], rows: [[1]], rowCount: 1, truncated: false })).toEqual({
      ok: true,
      issues: [],
    });
  });

  it('reports bounded issues with dotted paths for an invalid result', async () => {
    const { validateResult } = await import('../src/result.js');
    const outcome = validateResult({ columns: [1, 2], rows: 'nope', rowCount: -1, truncated: false, extra: true });
    expect(outcome.ok).toBe(false);
    expect(outcome.issues.length).toBeGreaterThan(0);
    for (const issue of outcome.issues) {
      expect(issue.severity).toBe('error');
      expect(issue.code.length).toBeGreaterThan(0);
    }
    expect(outcome.issues.every((issue) => issue.path === undefined || !issue.path.startsWith('.'))).toBe(true);

    const limited = validateResult({ columns: [1, 2], rows: 'nope', rowCount: -1, truncated: false, extra: true }, { maxIssues: 1 });
    expect(limited.issues).toHaveLength(1);
    expect(validateResult(null, { maxIssues: 0 }).issues).toEqual([]);
    expect(validateResult(null, { maxIssues: -3 }).issues.length).toBeLessThanOrEqual(MAX_VALIDATION_ISSUES);
    expect(validateResult('x', { maxIssues: Number.NaN }).issues.length).toBeGreaterThan(0);
  });
});

describe('logLevelAllows', () => {
  it('filters by severity threshold and treats off as nothing', () => {
    expect(logLevelAllows('off', 'error')).toBe(false);
    expect(logLevelAllows('error', 'error')).toBe(true);
    expect(logLevelAllows('error', 'warn')).toBe(false);
    expect(logLevelAllows('warn', 'warn')).toBe(true);
    expect(logLevelAllows('warn', 'info')).toBe(false);
    expect(logLevelAllows('info', 'debug')).toBe(false);
    expect(logLevelAllows('debug', 'debug')).toBe(true);
  });
});
