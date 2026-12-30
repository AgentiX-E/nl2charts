/**
 * Structured log mapping for the OpenTelemetry adapter.
 *
 * The telemetry contract already guarantees that log records carry a fixed template per event
 * code and code/count attributes only. This mapper adds the adapter's content policy on top:
 * `none` drops any unexpectedly long string, `redacted` runs the host redactor and truncates,
 * `full` forwards as-is. `eventName`, `severityNumber`, `severityText` and the record timestamp
 * are mapped one-to-one so a backend can join a log line with the exported span.
 */
import { LOG_EVENT_MESSAGES } from '@agentix-e/nl2charts-spec';
import type { Dimensions, LogContent, LogLevel, LogRecord } from '@agentix-e/nl2charts-spec';
import type { AttributeValue, Attributes } from '@opentelemetry/api';
import { libraryAttribute, prefixAttributeKey } from './semconv.js';

/** OTEL SeverityNumber and text for the four nl2charts log levels. */
export const LOG_SEVERITY: Readonly<Record<LogLevel, { readonly number: number; readonly text: string }>> =
  Object.freeze({
    debug: Object.freeze({ number: 5, text: 'DEBUG' }),
    info: Object.freeze({ number: 9, text: 'INFO' }),
    warn: Object.freeze({ number: 13, text: 'WARN' }),
    error: Object.freeze({ number: 17, text: 'ERROR' }),
  });

export interface LogMapOptions {
  readonly content: LogContent;
  readonly redact?: (text: string) => string;
  readonly maxLogValueChars: number;
  readonly attributePrefix: string;
  /** Adapter-level dimensions used when a record carries no `dimensions` of its own. */
  readonly dimensions?: Dimensions;
}

/** The transport-independent part of an OTEL log record ready for `logger.emit`. */
export interface ConvertedLogRecord {
  readonly eventName: string;
  readonly timestamp: number;
  readonly severityNumber: number;
  readonly severityText: string;
  readonly body: string;
  readonly attributes: Attributes;
}

function sanitizeString(
  value: string,
  options: LogMapOptions,
): string | undefined {
  if (options.content === 'full') return value;
  if (options.content === 'redacted') {
    const redacted = options.redact !== undefined ? options.redact(value) : value;
    return redacted.length > options.maxLogValueChars
      ? redacted.slice(0, options.maxLogValueChars)
      : redacted;
  }
  // `content: 'none'`: codes and counts are short; an unexpectedly long value is dropped rather
  // than truncated so a leaked statement cannot survive as a prefix.
  return value.length > options.maxLogValueChars ? undefined : value;
}

function sanitizeValue(
  value: AttributeValue | null | undefined,
  options: LogMapOptions,
): AttributeValue | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return sanitizeString(value, options);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  return value;
}

function bodyOf(record: LogRecord, options: LogMapOptions): string {
  const template = LOG_EVENT_MESSAGES[record.event] ?? record.event;
  // With `content: 'none'` the canonical template is used even if a caller supplied a message.
  const raw = options.content === 'none' ? template : (record.message ?? template);
  if (options.content === 'redacted') {
    const redacted = options.redact !== undefined ? options.redact(raw) : raw;
    return redacted.length > options.maxLogValueChars ? redacted.slice(0, options.maxLogValueChars) : redacted;
  }
  return raw;
}

/**
 * Map one structured log record. Pure: no logger and no span context are touched here; the
 * adapter adds the OTEL `Context` from its span table.
 */
export function logRecordOf(record: LogRecord, options: LogMapOptions): ConvertedLogRecord {
  const attributes: Attributes = {};
  const dimensions = record.dimensions ?? options.dimensions;
  if (dimensions !== undefined) {
    for (const key of Object.keys(dimensions).sort()) {
      const value = dimensions[key];
      if (value === undefined) continue;
      attributes[key] = value;
    }
  }
  if (record.attributes !== undefined) {
    for (const key of Object.keys(record.attributes).sort()) {
      const value = sanitizeValue(record.attributes[key], options);
      if (value === undefined) continue;
      attributes[prefixAttributeKey(key, options.attributePrefix)] = value;
    }
  }
  const prefix = options.attributePrefix;
  if (record.stage !== undefined) attributes[libraryAttribute(prefix, 'stage')] = record.stage;
  if (record.traceId !== undefined && record.traceId !== '') {
    attributes[libraryAttribute(prefix, 'trace.id')] = record.traceId;
  }
  if (record.spanId !== undefined && record.spanId !== '') {
    attributes[libraryAttribute(prefix, 'span.id')] = record.spanId;
  }
  const severity = LOG_SEVERITY[record.level];
  return {
    eventName: record.event,
    timestamp: record.timestampMs,
    severityNumber: severity.number,
    severityText: severity.text,
    body: bodyOf(record, options),
    attributes,
  };
}
