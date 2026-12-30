/**
 * W3C trace context identifiers shared by every nl2charts surface.
 *
 * One format for the whole library: a 32-hex trace id, a 16-hex span id and the
 * `traceparent` header (`00-<traceId>-<spanId>-<flags>`). Keeping the internal ids in the same
 * shape an OpenTelemetry or W3C exporter expects means a host never has to translate them, and a
 * trace id handed to a memory store or a log line is the same value that appears in the span.
 */
import { Nl2ChartsError } from './errors.js';

export const TRACE_ID_HEX_LENGTH = 32;
export const SPAN_ID_HEX_LENGTH = 16;
export const TRACEPARENT_VERSION = '00';
export const TRACEPARENT_FLAG_SAMPLED = 1;
export const DEFAULT_TRACE_FLAGS = TRACEPARENT_FLAG_SAMPLED;

const ZERO_TRACE_ID = '0'.repeat(TRACE_ID_HEX_LENGTH);
const ZERO_SPAN_ID = '0'.repeat(SPAN_ID_HEX_LENGTH);
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** Inbound W3C context, as a host reads it from an HTTP request or message header. */
export interface TraceContext {
  readonly traceparent?: string;
  readonly tracestate?: string;
}

/** Parsed fields of a valid `traceparent` header. */
export interface ParsedTraceparent {
  readonly traceId: string;
  readonly spanId: string;
  readonly flags: number;
  readonly sampled: boolean;
}

/** Source of new trace and span identifiers. Hosts may inject a deterministic generator. */
export interface TraceIdGenerator {
  traceId(): string;
  spanId(): string;
}

/** Identifiers generated for one new trace. */
export interface GeneratedTraceIds {
  readonly traceId: string;
  readonly spanId: string;
  readonly flags: number;
}

function randomHex(length: number): string {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array } }).crypto;
  const bytes = new Uint8Array(Math.ceil(length / 2));
  if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out.slice(0, length);
}

function randomHexNonZero(length: number): string {
  // A zero trace or span id is invalid in W3C trace context, so flip the first nibble when the
  // random draw is all zeros. The retry cannot loop: one flipped nibble is never all zeros.
  let value = randomHex(length);
  if (/^0+$/.test(value)) value = `1${value.slice(1)}`;
  return value;
}

/**
 * The default generator: `crypto.getRandomValues` when available, `Math.random` otherwise (older
 * runtimes or locked-down sandboxes). Both paths produce lowercase hex of the exact W3C lengths.
 */
export const DEFAULT_TRACE_ID_GENERATOR: TraceIdGenerator = {
  traceId: () => randomHexNonZero(TRACE_ID_HEX_LENGTH),
  spanId: () => randomHexNonZero(SPAN_ID_HEX_LENGTH),
};

/** Parse a `traceparent` header. Returns `undefined` for anything that is not a W3C v00 header. */
export function parseTraceparent(input: string | undefined): ParsedTraceparent | undefined {
  if (typeof input !== 'string') return undefined;
  const match = TRACEPARENT_PATTERN.exec(input);
  if (match === null) return undefined;
  const [, version, traceId, spanId, flags] = match as unknown as [string, string, string, string, string];
  if (version !== TRACEPARENT_VERSION) return undefined;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return undefined;
  const flagValue = Number.parseInt(flags, 16);
  return { traceId, spanId, flags: flagValue, sampled: (flagValue & TRACEPARENT_FLAG_SAMPLED) === TRACEPARENT_FLAG_SAMPLED };
}

function assertTraceId(traceId: string): void {
  if (!TRACE_ID_PATTERN.test(traceId) || traceId === ZERO_TRACE_ID) {
    throw new Nl2ChartsError('NL2C_E_INVALID_INPUT', `invalid trace id: ${JSON.stringify(traceId)}`);
  }
}

function assertSpanId(spanId: string): void {
  if (!SPAN_ID_PATTERN.test(spanId) || spanId === ZERO_SPAN_ID) {
    throw new Nl2ChartsError('NL2C_E_INVALID_INPUT', `invalid span id: ${JSON.stringify(spanId)}`);
  }
}

/** Format a W3C `traceparent` header. Rejects malformed or all-zero ids. */
export function formatTraceparent(traceId: string, spanId: string, flags: number = DEFAULT_TRACE_FLAGS): string {
  assertTraceId(traceId);
  assertSpanId(spanId);
  const flag = Number.isInteger(flags) && flags >= 0 && flags <= 0xff ? flags : -1;
  if (flag < 0) {
    throw new Nl2ChartsError('NL2C_E_INVALID_INPUT', `invalid trace flags: ${String(flags)}`);
  }
  return `${TRACEPARENT_VERSION}-${traceId}-${spanId}-${flag.toString(16).padStart(2, '0')}`;
}

/** Generate the ids for a new trace, optionally with a host-supplied generator. */
export function createTraceIds(generator: TraceIdGenerator = DEFAULT_TRACE_ID_GENERATOR): GeneratedTraceIds {
  return { traceId: generator.traceId(), spanId: generator.spanId(), flags: DEFAULT_TRACE_FLAGS };
}

/** Lowercase hex string, exported for hosts that validate ids received out of band. */
export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID_PATTERN.test(value) && value !== ZERO_TRACE_ID;
}

/** Lowercase hex string, exported for hosts that validate ids received out of band. */
export function isSpanId(value: unknown): value is string {
  return typeof value === 'string' && SPAN_ID_PATTERN.test(value) && value !== ZERO_SPAN_ID;
}
