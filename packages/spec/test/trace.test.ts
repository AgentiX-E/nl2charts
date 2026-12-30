import { describe, expect, it, vi } from 'vitest';
import { Nl2ChartsError } from '../src/errors.js';
import {
  DEFAULT_TRACE_ID_GENERATOR,
  SPAN_ID_HEX_LENGTH,
  TRACE_ID_HEX_LENGTH,
  createTraceIds,
  formatTraceparent,
  isSpanId,
  isTraceId,
  parseTraceparent,
} from '../src/trace.js';
import type { TraceIdGenerator } from '../src/trace.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';

describe('parseTraceparent', () => {
  it('parses a valid v00 header and reports the sampled flag', () => {
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      flags: 1,
      sampled: true,
    });
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-00`)).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      flags: 0,
      sampled: false,
    });
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-03`)?.flags).toBe(3);
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-03`)?.sampled).toBe(true);
  });

  it('rejects missing, malformed, uppercase, unsupported-version and all-zero headers', () => {
    const invalid: (string | undefined)[] = [
      undefined,
      '',
      `${TRACE_ID}-${SPAN_ID}-01`,
      `01-${TRACE_ID}-${SPAN_ID}-01`,
      `ff-${TRACE_ID}-${SPAN_ID}-01`,
      `00-${TRACE_ID.toUpperCase()}-${SPAN_ID}-01`,
      `00-${TRACE_ID}-${SPAN_ID.toUpperCase()}-01`,
      `00-${'0'.repeat(32)}-${SPAN_ID}-01`,
      `00-${TRACE_ID}-${'0'.repeat(16)}-01`,
      `00-${TRACE_ID}-${SPAN_ID}-1`,
      `00-${TRACE_ID}-${SPAN_ID}-01-extra`,
      ` 00-${TRACE_ID}-${SPAN_ID}-01`,
    ];
    for (const input of invalid) expect(parseTraceparent(input)).toBeUndefined();
  });
});

describe('formatTraceparent', () => {
  it('formats a lowercase header with a default sampled flag and respects explicit flags', () => {
    expect(formatTraceparent(TRACE_ID, SPAN_ID)).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
    expect(formatTraceparent(TRACE_ID, SPAN_ID, 0)).toBe(`00-${TRACE_ID}-${SPAN_ID}-00`);
    expect(formatTraceparent(TRACE_ID, SPAN_ID, 255)).toBe(`00-${TRACE_ID}-${SPAN_ID}-ff`);
  });

  it('rejects malformed ids and flags with NL2C_E_INVALID_INPUT', () => {
    const badTrace = (): string => formatTraceparent('not-a-trace', SPAN_ID);
    const badSpan = (): string => formatTraceparent(TRACE_ID, 'zz');
    const zeroTrace = (): string => formatTraceparent('0'.repeat(32), SPAN_ID);
    const zeroSpan = (): string => formatTraceparent(TRACE_ID, '0'.repeat(16));
    const badFlags = (): string => formatTraceparent(TRACE_ID, SPAN_ID, 256);
    const negativeFlags = (): string => formatTraceparent(TRACE_ID, SPAN_ID, -1);
    const fractionFlags = (): string => formatTraceparent(TRACE_ID, SPAN_ID, 1.5);
    for (const call of [badTrace, badSpan, zeroTrace, zeroSpan, badFlags, negativeFlags, fractionFlags]) {
      expect(call).toThrow(Nl2ChartsError);
      try {
        call();
      } catch (error) {
        expect((error as Nl2ChartsError).code).toBe('NL2C_E_INVALID_INPUT');
      }
    }
  });

  it('round-trips through parseTraceparent', () => {
    const header = formatTraceparent(TRACE_ID, SPAN_ID, 1);
    expect(parseTraceparent(header)).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, flags: 1, sampled: true });
  });
});

describe('id validation helpers', () => {
  it('accepts lowercase hex ids of the exact length and rejects zeros or wrong shapes', () => {
    expect(isTraceId(TRACE_ID)).toBe(true);
    expect(isTraceId('0'.repeat(32))).toBe(false);
    expect(isTraceId(TRACE_ID.toUpperCase())).toBe(false);
    expect(isTraceId(123)).toBe(false);
    expect(isTraceId(TRACE_ID.slice(0, 31))).toBe(false);
    expect(isSpanId(SPAN_ID)).toBe(true);
    expect(isSpanId('0'.repeat(16))).toBe(false);
    expect(isSpanId(null)).toBe(false);
    expect(isSpanId('00f067aa0ba902b7a')).toBe(false);
  });
});

describe('trace id generation', () => {
  it('produces lowercase W3C-length ids that are not all zeros', () => {
    expect(TRACE_ID_HEX_LENGTH).toBe(32);
    expect(SPAN_ID_HEX_LENGTH).toBe(16);
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const ids = createTraceIds();
      expect(ids.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(ids.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(ids.traceId).not.toBe('0'.repeat(32));
      expect(ids.spanId).not.toBe('0'.repeat(16));
      expect(ids.flags).toBe(1);
      seen.add(ids.traceId);
    }
    expect(seen.size).toBe(20);
  });

  it('uses a host-supplied generator verbatim', () => {
    const generator: TraceIdGenerator = { traceId: () => TRACE_ID, spanId: () => SPAN_ID };
    expect(createTraceIds(generator)).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, flags: 1 });
  });

  it('falls back to Math.random when crypto is unavailable and keeps ids non-zero', () => {
    const original = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const ids = DEFAULT_TRACE_ID_GENERATOR;
      expect(ids.traceId()).toBe(`1${'0'.repeat(31)}`);
      expect(ids.spanId()).toBe(`1${'0'.repeat(15)}`);
    } finally {
      random.mockRestore();
      vi.stubGlobal('crypto', original);
    }
  });

  it('uses crypto.getRandomValues when present', () => {
    const original = globalThis.crypto;
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0xab);
        return bytes;
      },
    });
    try {
      expect(DEFAULT_TRACE_ID_GENERATOR.traceId()).toBe('ab'.repeat(16));
      expect(DEFAULT_TRACE_ID_GENERATOR.spanId()).toBe('ab'.repeat(8));
    } finally {
      vi.stubGlobal('crypto', original);
    }
  });
});
