import { describe, expect, it } from 'vitest';
import type { FailureEvent, LogRecord, ObservabilityEvent, ObservabilityOptions, TraceEvent } from '@agentix-e/nl2charts-spec';
import { combineObservability } from '../src/combine.js';

const TRACE = 'a'.repeat(32);
const ROOT = '1'.repeat(16);

function traceStart(): TraceEvent {
  return { kind: 'trace', phase: 'start', traceId: TRACE, spanId: ROOT, surface: 'ask', startMs: 10 };
}

function logRecord(level: LogRecord['level'], event: LogRecord['event'] = 'stage.failed'): LogRecord {
  return { timestampMs: 5, level, event, message: 'm', traceId: TRACE };
}

function failureEvent(): FailureEvent {
  return {
    kind: 'stage',
    traceId: TRACE,
    spanId: ROOT,
    stage: 'generate',
    terminal: true,
    startMs: 1,
    endMs: 2,
    durationMs: 1,
  };
}

describe('combineObservability', () => {
  it('returns an empty configuration when both sides are absent', () => {
    expect(combineObservability(undefined, undefined)).toEqual({});
  });

  it('dispatches events, failures and logs in order and isolates throwing handlers', () => {
    const calls: string[] = [];
    const a: ObservabilityOptions = {
      onEvent: () => {
        calls.push('event:a');
        throw new Error('boom');
      },
      onFailure: () => {
        calls.push('failure:a');
      },
      onLog: (record) => calls.push(`log:a:${record.level}`),
      logLevel: 'info',
    };
    const b: ObservabilityOptions = {
      onEvent: () => calls.push('event:b'),
      onFailure: () => {
        calls.push('failure:b');
        throw new Error('boom');
      },
      onLog: (record) => calls.push(`log:b:${record.level}`),
      logLevel: 'warn',
    };
    const combined = combineObservability(a, b);
    expect(() => combined.onEvent?.(traceStart())).not.toThrow();
    expect(() => combined.onFailure?.(failureEvent())).not.toThrow();
    expect(combined.onEvent).toBeTypeOf('function');
    combined.onLog?.(logRecord('warn'));
    combined.onLog?.(logRecord('info'));
    expect(calls).toEqual([
      'event:a',
      'event:b',
      'failure:a',
      'failure:b',
      'log:a:warn',
      'log:b:warn',
      'log:a:info',
    ]);
    // The combined level is the most verbose side (info) so the observer does not pre-filter.
    expect(combined.logLevel).toBe('info');
  });

  it('keeps per-side log level gates and defaults to off when a side has no onLog', () => {
    const received: string[] = [];
    const combined = combineObservability(
      { onLog: (record) => received.push(`a:${record.level}`) },
      { onLog: (record) => received.push(`b:${record.level}`), logLevel: 'error' },
    );
    // First side has no explicit logLevel, so the observer default 'off' applies to it.
    expect(combined.logLevel).toBe('error');
    combined.onLog?.(logRecord('warn'));
    combined.onLog?.(logRecord('error'));
    expect(received).toEqual(['b:error']);

    const debugSide = combineObservability({ onEvent: () => {}, logLevel: 'debug' }, { onLog: () => {}, logLevel: 'error' });
    expect(debugSide.logLevel).toBe('error');
    const bothLog = combineObservability({ onLog: () => {}, logLevel: 'debug' }, { onLog: () => {}, logLevel: 'error' });
    expect(bothLog.logLevel).toBe('debug');
  });

  it('returns only the fields a single side defines', () => {
    const onlyA: ObservabilityOptions = {
      onEvent: () => {},
      content: 'redacted',
      dimensions: { 'app.tenant': 'acme' },
      traceContext: { traceparent: `00-${TRACE}-${ROOT}-01` },
      idGenerator: { traceId: () => TRACE, spanId: () => ROOT },
      limits: { maxLogValueChars: 64, dimensions: { maxKeys: 8 } },
    };
    const combined = combineObservability(onlyA, undefined);
    expect(combined.content).toBe('redacted');
    expect(combined.dimensions).toEqual({ 'app.tenant': 'acme' });
    expect(combined.traceContext).toEqual(onlyA.traceContext);
    expect(combined.idGenerator).toBe(onlyA.idGenerator);
    expect(combined.limits).toEqual({ maxLogValueChars: 64, dimensions: { maxKeys: 8 } });
    expect(combined.onEvent).toBeTypeOf('function');
    combined.onEvent?.(traceStart());
    expect(combined).not.toHaveProperty('onLog');
    expect(combined).not.toHaveProperty('logLevel');

    expect(combineObservability(undefined, onlyA).dimensions).toEqual({ 'app.tenant': 'acme' });
  });

  it('merges dimensions, limits and optional fields with the second side winning', () => {
    const a: ObservabilityOptions = {
      dimensions: { 'app.tenant': 'acme', 'app.region': 'eu' },
      content: 'none',
      traceContext: { traceparent: `00-${TRACE}-${ROOT}-01` },
      idGenerator: { traceId: () => TRACE, spanId: () => ROOT },
      limits: { maxLogValueChars: 16, dimensions: { maxKeys: 8, maxKeyLength: 32 } },
      onLog: () => {},
      logLevel: 'warn',
    };
    const b: ObservabilityOptions = {
      dimensions: { 'app.tenant': 'globex', 'app.route': '/ask' },
      content: 'full',
      traceContext: { traceparent: `00-${'b'.repeat(32)}-${ROOT}-01` },
      idGenerator: { traceId: () => 'b'.repeat(32), spanId: () => ROOT },
      limits: { maxLogValueChars: 128, dimensions: { maxKeyLength: 48 } },
      onLog: () => {},
      logLevel: 'error',
    };
    const combined = combineObservability(a, b);
    expect(combined.dimensions).toEqual({
      'app.tenant': 'globex',
      'app.region': 'eu',
      'app.route': '/ask',
    });
    expect(combined.content).toBe('full');
    expect(combined.traceContext).toEqual(b.traceContext);
    expect(combined.idGenerator).toBe(b.idGenerator);
    expect(combined.limits).toEqual({
      maxLogValueChars: 128,
      dimensions: { maxKeys: 8, maxKeyLength: 48 },
    });
    expect(combined.logLevel).toBe('warn');

    const bOnlyLimits = combineObservability({}, { limits: { maxLogValueChars: 10 } });
    expect(bOnlyLimits.limits).toEqual({ maxLogValueChars: 10 });
    const noLimits = combineObservability({ onEvent: () => {} }, { onEvent: () => {} });
    expect(noLimits).not.toHaveProperty('limits');
    expect(noLimits).not.toHaveProperty('dimensions');
  });

  it('keeps combined dispatch safe when an event handler is missing on one side', () => {
    const seen: ObservabilityEvent[] = [];
    const combined = combineObservability({ onEvent: (event) => seen.push(event) }, { onLog: () => {} });
    expect(() => combined.onEvent?.(traceStart())).not.toThrow();
    expect(seen).toHaveLength(1);
    expect(() => combineObservability({ onFailure: () => {} }, {}).onFailure?.(failureEvent())).not.toThrow();
  });

  it('merges limits that carry only dimension bounds without a log value limit', () => {
    const combined = combineObservability(
      { limits: { dimensions: { maxKeys: 4 } } },
      { limits: { dimensions: { maxKeyLength: 24 } } },
    );
    expect(combined.limits).toEqual({ dimensions: { maxKeys: 4, maxKeyLength: 24 } });

    const bOnly = combineObservability(undefined, { limits: { dimensions: { maxKeys: 2 } } });
    expect(bOnly.limits).toEqual({ dimensions: { maxKeys: 2 } });
  });
});
