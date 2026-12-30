import { describe, expect, it, vi } from 'vitest';
import type { LogRecord } from '@agentix-e/nl2charts-spec';
import { LOG_SEVERITY, logRecordOf } from '../src/logs.js';
import type { LogMapOptions } from '../src/logs.js';

const TRACE = 'a'.repeat(32);
const SPAN = '2'.repeat(16);

const baseOptions: LogMapOptions = {
  content: 'none',
  maxLogValueChars: 512,
  attributePrefix: 'nl2charts.',
};

function record(extra: Partial<LogRecord> = {}): LogRecord {
  return {
    timestampMs: 1_700_000_000_000,
    level: 'warn',
    event: 'validation.failed',
    message: 'validation failed',
    traceId: TRACE,
    spanId: SPAN,
    stage: 'guard',
    dimensions: { 'app.tenant': 'acme' },
    attributes: {
      'nl2charts.validation.validator': 'sql.guard',
      'nl2charts.validation.target': 'sql',
      'nl2charts.validation.reason': 'write-statement',
    },
    ...extra,
  };
}

describe('logRecordOf', () => {
  it('maps the four log levels to OTEL severity numbers and text', () => {
    expect(LOG_SEVERITY).toEqual({
      debug: { number: 5, text: 'DEBUG' },
      info: { number: 9, text: 'INFO' },
      warn: { number: 13, text: 'WARN' },
      error: { number: 17, text: 'ERROR' },
    });
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      const converted = logRecordOf(record({ level }), baseOptions);
      expect(converted.severityNumber).toBe(LOG_SEVERITY[level].number);
      expect(converted.severityText).toBe(LOG_SEVERITY[level].text);
    }
  });

  it('maps identity fields, template body and attributes', () => {
    const converted = logRecordOf(record(), baseOptions);
    expect(converted).toEqual({
      eventName: 'validation.failed',
      timestamp: 1_700_000_000_000,
      severityNumber: 13,
      severityText: 'WARN',
      body: 'validation failed',
      attributes: {
        'app.tenant': 'acme',
        'nl2charts.validation.validator': 'sql.guard',
        'nl2charts.validation.target': 'sql',
        'nl2charts.validation.reason': 'write-statement',
        'nl2charts.stage': 'guard',
        'nl2charts.trace.id': TRACE,
        'nl2charts.span.id': SPAN,
      },
    });
  });

  it('uses the canonical template when content is none even if a message was supplied', () => {
    const converted = logRecordOf(
      record({ event: 'stage.failed', message: 'SELECT * FROM secrets', stage: undefined, traceId: '', spanId: undefined }),
      baseOptions,
    );
    expect(converted.body).toBe('stage failed');
    expect(converted.attributes).not.toHaveProperty('nl2charts.stage');
    expect(converted.attributes).not.toHaveProperty('nl2charts.trace.id');
    expect(converted.attributes).not.toHaveProperty('nl2charts.span.id');
  });

  it('drops null, undefined and non-finite attribute values and supports a custom prefix', () => {
    const converted = logRecordOf(
      record({
        attributes: {
          'nl2charts.a': 'x',
          'nl2charts.null': null,
          'nl2charts.nan': Number.NaN,
          'nl2charts.num': 3,
          'nl2charts.flag': true,
          'other.key': 'kept',
        },
        traceId: undefined,
        spanId: undefined,
        stage: undefined,
      }),
      { ...baseOptions, attributePrefix: 'gold.' },
    );
    expect(converted.attributes).toEqual({
      'app.tenant': 'acme',
      'gold.a': 'x',
      'gold.num': 3,
      'gold.flag': true,
      'other.key': 'kept',
    });
    expect(converted.attributes).not.toHaveProperty('gold.trace.id');
  });

  it('enforces content none by dropping oversized strings', () => {
    const converted = logRecordOf(
      record({
        attributes: {
          'nl2charts.code': 'short',
          'nl2charts.big': 'x'.repeat(600),
        },
      }),
      { ...baseOptions, maxLogValueChars: 64 },
    );
    expect(converted.attributes).toMatchObject({ 'nl2charts.code': 'short' });
    expect(converted.attributes).not.toHaveProperty('nl2charts.big');
  });

  it('redacts and truncates strings under content redacted', () => {
    const redact = vi.fn((text: string) => text.replaceAll('secret', '***'));
    const converted = logRecordOf(
      record({
        message: 'a secret message',
        attributes: {
          'nl2charts.code': 'secret-code-value',
          'nl2charts.other': 'plain',
          'nl2charts.num': 5,
        },
      }),
      { ...baseOptions, content: 'redacted', redact, maxLogValueChars: 8 },
    );
    expect(converted.body).toBe('a *** me');
    expect(converted.attributes).toMatchObject({
      'nl2charts.code': '***-code',
      'nl2charts.other': 'plain',
      'nl2charts.num': 5,
    });
    expect(redact).toHaveBeenCalledWith('secret-code-value');
    expect(redact).toHaveBeenCalledWith('plain');
  });

  it('passes values through unchanged under content full and tolerates absent redactor', () => {
    const long = 'y'.repeat(700);
    const full = logRecordOf(
      record({ message: 'raw secret', attributes: { 'nl2charts.big': long } }),
      { ...baseOptions, content: 'full', maxLogValueChars: 16 },
    );
    expect(full.body).toBe('raw secret');
    expect(full.attributes['nl2charts.big']).toBe(long);

    const redactedNoFn = logRecordOf(
      record({ message: 'kept template', attributes: { 'nl2charts.big': long } }),
      { ...baseOptions, content: 'redacted', maxLogValueChars: 16 },
    );
    expect(redactedNoFn.body).toBe('kept template');
    expect(redactedNoFn.attributes['nl2charts.big']).toBe('y'.repeat(16));
  });

  it('falls back to adapter dimensions when the record has none', () => {
    const converted = logRecordOf(
      record({ dimensions: undefined }),
      { ...baseOptions, dimensions: { 'app.region': 'eu' } },
    );
    expect(converted.attributes).toMatchObject({ 'app.region': 'eu' });
  });

  it('handles unknown event codes, missing messages, undefined values and empty records', () => {
    const unknown = logRecordOf(
      record({ event: 'custom.event' as LogRecord['event'], message: undefined }),
      baseOptions,
    );
    expect(unknown.body).toBe('custom.event');

    const fullTemplate = logRecordOf(
      record({ message: undefined, attributes: undefined, dimensions: undefined }),
      { ...baseOptions, content: 'full' },
    );
    expect(fullTemplate.body).toBe('validation failed');
    expect(fullTemplate.attributes).toMatchObject({
      'nl2charts.stage': 'guard',
      'nl2charts.trace.id': TRACE,
      'nl2charts.span.id': SPAN,
    });

    const undefinedDimension = logRecordOf(
      record({ dimensions: { 'app.a': undefined, 'app.b': 'kept' } as unknown as LogRecord['dimensions'] }),
      baseOptions,
    );
    expect(undefinedDimension.attributes).toMatchObject({ 'app.b': 'kept' });
    expect(undefinedDimension.attributes).not.toHaveProperty('app.a');
  });
});
