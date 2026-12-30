/**
 * Event to OpenTelemetry trace mapping.
 *
 * The mappers (`spanDescriptorOf`, `validationAttributesOf`) are pure functions so a test can pin
 * every attribute without a tracer. The stateful bridge around them only does three things:
 * create host-tracer spans at the timestamps carried by events, connect them to the span they
 * name as parent, and keep a bounded table so a log record can reference the exported span context.
 *
 * Identity note: the OTEL API does not let an instrumentation choose a span id (only a tracer
 * provider's id generator can). The adapter therefore forces the *trace* id to equal the internal
 * trace id by seeding the parent context, and exports the internal span id as an attribute so a
 * backend can still join a span with the id a callback or log reported.
 */
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, trace } from '@opentelemetry/api';
import type { Attributes, Context, Span, SpanContext, Tracer } from '@opentelemetry/api';
import { isSpanId, isTraceId, parseTraceparent } from '@agentix-e/nl2charts-spec';
import type {
  Dimensions,
  EventAttrs,
  LlmCallEvent,
  ObservabilityEvent,
  PipelineSurface,
  StageEvent,
  TraceContext,
  TraceEvent,
  TransportEvent,
  ValidationEvent,
} from '@agentix-e/nl2charts-spec';
import { OTEL_ATTRIBUTE_MAP, libraryAttribute, prefixAttributeKey } from './semconv.js';

/** Maximum number of finished span contexts kept for log correlation. */
export const MAX_CACHED_SPAN_CONTEXTS = 512;

export interface SpanDescriptorOptions {
  readonly attributePrefix: string;
  readonly dimensions?: Dimensions;
  readonly version: string;
  readonly spanKind?: Partial<Record<PipelineSurface, SpanKind>>;
  readonly traceContext?: TraceContext;
}

export type SpanRole = 'root' | 'stage' | 'llm' | 'transport';

export type SpanDescriptor =
  | {
      readonly action: 'start';
      readonly role: 'root' | 'stage';
      readonly traceId: string;
      readonly spanId: string;
      readonly parentSpanId?: string;
      readonly name: string;
      readonly kind: SpanKind;
      readonly startMs: number;
      readonly attributes: Attributes;
    }
  | {
      readonly action: 'end';
      readonly role: 'root' | 'stage';
      readonly traceId: string;
      readonly spanId: string;
      readonly endMs: number;
      readonly statusCode: SpanStatusCode;
      readonly attributes: Attributes;
    }
  | {
      readonly action: 'record';
      readonly role: 'llm' | 'transport';
      readonly traceId: string;
      readonly spanId: string;
      readonly parentSpanId?: string;
      readonly name: string;
      readonly kind: SpanKind;
      readonly startMs: number;
      readonly endMs: number;
      readonly statusCode: SpanStatusCode;
      readonly attributes: Attributes;
    };

function readString(attrs: EventAttrs | undefined, key: string): string | undefined {
  if (attrs === undefined) return undefined;
  const value = attrs[key];
  return typeof value === 'string' ? value : undefined;
}

/** Deterministic flags for seeding an exported context: honour the inbound sampled bit. */
export function traceFlagsFor(traceId: string, traceContext: TraceContext | undefined): number {
  const parsed = parseTraceparent(traceContext?.traceparent);
  const matched = parsed !== undefined && parsed.traceId === traceId;
  const sampled = matched ? parsed.sampled : true;
  return sampled ? TraceFlags.SAMPLED : TraceFlags.NONE;
}

function baseAttributes(
  event: { readonly attrs?: EventAttrs; readonly dimensions?: Dimensions },
  options: SpanDescriptorOptions,
): Attributes {
  const out: Attributes = {};
  const dims: Record<string, string | number | boolean> = {
    ...(options.dimensions ?? {}),
    ...(event.dimensions ?? {}),
  };
  for (const key of Object.keys(dims).sort()) {
    const value = dims[key];
    if (value !== undefined) out[key] = value;
  }
  if (event.attrs !== undefined) {
    for (const key of Object.keys(event.attrs).sort()) {
      const value = event.attrs[key];
      if (value !== null && value !== undefined) {
        out[prefixAttributeKey(key, options.attributePrefix)] = value;
      }
    }
  }
  return out;
}

const DB_SYSTEM_BY_ENGINE: Readonly<Record<string, string>> = Object.freeze({
  sqlite: 'sqlite',
  'better-sqlite3': 'sqlite',
  node_sqlite: 'sqlite',
  postgres: 'postgresql',
  postgresql: 'postgresql',
  pg: 'postgresql',
  mysql: 'mysql',
  mysql2: 'mysql',
  mariadb: 'mysql',
  duckdb: 'duckdb',
  clickhouse: 'clickhouse',
  bigquery: 'bigquery',
  snowflake: 'snowflake',
  mssql: 'mssql',
  sqlserver: 'mssql',
});

const DB_OPERATION_BY_PATH: Readonly<Record<string, string>> = Object.freeze({
  sql: 'query',
  nl: 'query',
  read: 'read',
  write: 'write',
});

/** Map an engine id or dialect to a `db.system` convention value; undefined when unknown. */
export function dbSystemOf(engine: string | undefined, dialect: string | undefined): string | undefined {
  for (const candidate of [engine, dialect]) {
    if (candidate === undefined) continue;
    const normalized = candidate.toLowerCase();
    if (normalized in DB_SYSTEM_BY_ENGINE) return DB_SYSTEM_BY_ENGINE[normalized];
    for (const [key, value] of Object.entries(DB_SYSTEM_BY_ENGINE)) {
      if (normalized.includes(key)) return value;
    }
  }
  return undefined;
}

function addDbAttributes(attributes: Attributes, event: StageEvent): void {
  if (event.stage !== 'execute') return;
  const system = dbSystemOf(
    readString(event.attrs, 'nl2charts.engine'),
    readString(event.attrs, 'nl2charts.dialect'),
  );
  if (system !== undefined) attributes[OTEL_ATTRIBUTE_MAP.db.system] = system;
  const path = readString(event.attrs, 'nl2charts.path');
  if (path !== undefined && path in DB_OPERATION_BY_PATH) {
    attributes[OTEL_ATTRIBUTE_MAP.db.operationName] = DB_OPERATION_BY_PATH[path];
  }
}

function rootAttributes(event: TraceEvent, options: SpanDescriptorOptions, phase: 'start' | 'end'): Attributes {
  const attrs = baseAttributes(event, options);
  const prefix = options.attributePrefix;
  attrs[libraryAttribute(prefix, 'surface')] = event.surface;
  attrs[libraryAttribute(prefix, 'trace.id')] = event.traceId;
  attrs[libraryAttribute(prefix, 'span.id')] = event.spanId;
  attrs[libraryAttribute(prefix, 'version')] = options.version;
  if (phase === 'end') {
    const status = event.status ?? 'ok';
    attrs[libraryAttribute(prefix, 'status')] = status;
    if (event.failureClass !== undefined) {
      attrs[libraryAttribute(prefix, 'failure_class')] = event.failureClass;
    }
    if (event.errorCode !== undefined) {
      attrs[libraryAttribute(prefix, 'error_code')] = event.errorCode;
    }
    if (status !== 'ok') {
      attrs[OTEL_ATTRIBUTE_MAP.error.type] = event.errorCode ?? event.failureClass ?? status;
    }
  }
  return attrs;
}

function stageAttributes(event: StageEvent, options: SpanDescriptorOptions): Attributes {
  const attrs = baseAttributes(event, options);
  const prefix = options.attributePrefix;
  attrs[libraryAttribute(prefix, 'stage')] = event.stage;
  attrs[libraryAttribute(prefix, 'span.id')] = event.spanId;
  if (event.attempt !== undefined) attrs[libraryAttribute(prefix, 'attempt')] = event.attempt;
  if (event.phase === 'end') {
    const status = event.status ?? 'ok';
    attrs[libraryAttribute(prefix, 'status')] = status;
    if (event.terminal !== undefined) attrs[libraryAttribute(prefix, 'terminal')] = event.terminal;
    if (event.failureClass !== undefined) {
      attrs[libraryAttribute(prefix, 'failure_class')] = event.failureClass;
    }
    if (event.errorCode !== undefined) {
      attrs[libraryAttribute(prefix, 'error_code')] = event.errorCode;
    }
    if (status === 'error') {
      attrs[OTEL_ATTRIBUTE_MAP.error.type] = event.errorCode ?? event.failureClass ?? 'error';
    }
  }
  addDbAttributes(attrs, event);
  return attrs;
}

/** LLM span attributes: GenAI semantic conventions plus the preserved `nl2charts.*` attributes. */
export function llmAttributesOf(event: LlmCallEvent, options: SpanDescriptorOptions): Attributes {
  const attrs = baseAttributes(event, options);
  const prefix = options.attributePrefix;
  const genAi = OTEL_ATTRIBUTE_MAP.genAi;
  attrs[genAi.system] = event.provider;
  attrs[genAi.requestModel] = event.model;
  attrs[genAi.operationName] = 'chat';
  if (event.usage !== undefined) {
    attrs[genAi.inputTokens] = event.usage.promptTokens;
    attrs[genAi.outputTokens] = event.usage.completionTokens;
    if (event.usage.cachedPromptTokens !== undefined) {
      attrs[genAi.cacheReadInputTokens] = event.usage.cachedPromptTokens;
    }
    if (event.usage.reasoningTokens !== undefined) {
      attrs[genAi.reasoningTokens] = event.usage.reasoningTokens;
    }
  }
  if (event.finishReason !== undefined) attrs[genAi.finishReasons] = [event.finishReason];
  attrs[libraryAttribute(prefix, 'stage')] = event.stage;
  attrs[libraryAttribute(prefix, 'span.id')] = event.spanId;
  attrs[libraryAttribute(prefix, 'status')] = event.status;
  attrs[libraryAttribute(prefix, 'chars')] = event.chars;
  attrs[libraryAttribute(prefix, 'images')] = event.images;
  if (event.purpose !== undefined) attrs[libraryAttribute(prefix, 'purpose')] = event.purpose;
  if (event.attempt !== undefined) attrs[libraryAttribute(prefix, 'attempt')] = event.attempt;
  if (event.status === 'error') {
    if (event.errorCode !== undefined) attrs[libraryAttribute(prefix, 'error_code')] = event.errorCode;
    attrs[OTEL_ATTRIBUTE_MAP.error.type] = event.errorCode ?? 'error';
  }
  return attrs;
}

/** Transport span attributes: HTTP semantic conventions plus preserved `nl2charts.*` attributes. */
export function transportAttributesOf(event: TransportEvent, options: SpanDescriptorOptions): Attributes {
  const attrs = baseAttributes(event, options);
  const prefix = options.attributePrefix;
  const http = OTEL_ATTRIBUTE_MAP.http;
  const method = readString(event.attrs, 'http.request.method') ?? readString(event.attrs, 'http.method') ?? 'POST';
  attrs[http.method] = method;
  const address = readString(event.attrs, 'server.address');
  if (address !== undefined) attrs[http.serverAddress] = address;
  if (event.httpStatus !== undefined) attrs[http.statusCode] = event.httpStatus;
  attrs[http.resendCount] = Math.max(0, event.attempt - 1);
  attrs[libraryAttribute(prefix, 'attempt')] = event.attempt;
  attrs[libraryAttribute(prefix, 'max_attempts')] = event.maxAttempts;
  attrs[libraryAttribute(prefix, 'status')] = event.status;
  attrs[libraryAttribute(prefix, 'span.id')] = event.spanId;
  if (event.retrying !== undefined) attrs[libraryAttribute(prefix, 'retrying')] = event.retrying;
  if (event.terminal !== undefined) attrs[libraryAttribute(prefix, 'terminal')] = event.terminal;
  if (event.status === 'error') {
    if (event.errorCode !== undefined) attrs[libraryAttribute(prefix, 'error_code')] = event.errorCode;
    attrs[http.errorType] = event.errorCode ?? (event.httpStatus !== undefined ? `http_${event.httpStatus}` : 'error');
  }
  return attrs;
}

/** Attributes attached to a `validation` span event (no new span is created). */
export function validationAttributesOf(event: ValidationEvent, options: SpanDescriptorOptions): Attributes {
  const attrs = baseAttributes(event, options);
  const prefix = options.attributePrefix;
  attrs[libraryAttribute(prefix, 'validation.validator')] = event.validator;
  attrs[libraryAttribute(prefix, 'validation.target')] = event.target;
  attrs[libraryAttribute(prefix, 'validation.ok')] = event.ok;
  attrs[libraryAttribute(prefix, 'stage')] = event.stage;
  if (event.reason !== undefined) attrs[libraryAttribute(prefix, 'validation.reason')] = event.reason;
  if (event.issues !== undefined) {
    attrs[libraryAttribute(prefix, 'validation.issue_count')] = event.issues.length;
    attrs[libraryAttribute(prefix, 'validation.issue_codes')] = event.issues.map((issue) => issue.code);
  }
  if (event.attempt !== undefined) attrs[libraryAttribute(prefix, 'validation.attempt')] = event.attempt;
  return attrs;
}

function traceStatusCode(status: TraceEvent['status']): SpanStatusCode {
  return status === undefined || status === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR;
}

function stageStatusCode(status: StageEvent['status']): SpanStatusCode {
  return status === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.OK;
}

/**
 * Pure event-to-span descriptor. Returns undefined for event kinds that do not own a span
 * (validation attaches as a span event; callback errors are metrics plus logs only).
 */
export function spanDescriptorOf(
  event: ObservabilityEvent,
  options: SpanDescriptorOptions,
): SpanDescriptor | undefined {
  switch (event.kind) {
    case 'trace': {
      if (event.phase === 'start') {
        return {
          action: 'start',
          role: 'root',
          traceId: event.traceId,
          spanId: event.spanId,
          ...(event.parentSpanId === undefined ? {} : { parentSpanId: event.parentSpanId }),
          name: `nl2charts.${event.surface}`,
          kind: options.spanKind?.[event.surface] ?? SpanKind.INTERNAL,
          startMs: event.startMs,
          attributes: rootAttributes(event, options, 'start'),
        };
      }
      return {
        action: 'end',
        role: 'root',
        traceId: event.traceId,
        spanId: event.spanId,
        endMs: event.endMs ?? event.startMs,
        statusCode: traceStatusCode(event.status),
        attributes: rootAttributes(event, options, 'end'),
      };
    }
    case 'stage': {
      if (event.phase === 'start') {
        return {
          action: 'start',
          role: 'stage',
          traceId: event.traceId,
          spanId: event.spanId,
          ...(event.parentSpanId === undefined ? {} : { parentSpanId: event.parentSpanId }),
          name: `nl2charts.stage.${event.stage}`,
          kind: SpanKind.INTERNAL,
          startMs: event.startMs,
          attributes: stageAttributes(event, options),
        };
      }
      return {
        action: 'end',
        role: 'stage',
        traceId: event.traceId,
        spanId: event.spanId,
        endMs: event.endMs ?? event.startMs,
        statusCode: stageStatusCode(event.status),
        attributes: stageAttributes(event, options),
      };
    }
    case 'llm': {
      return {
        action: 'record',
        role: 'llm',
        traceId: event.traceId,
        spanId: event.spanId,
        ...(event.parentSpanId === undefined ? {} : { parentSpanId: event.parentSpanId }),
        name: `nl2charts.llm.${event.purpose ?? 'call'}`,
        kind: SpanKind.CLIENT,
        startMs: event.startMs,
        endMs: event.endMs,
        statusCode: event.status === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        attributes: llmAttributesOf(event, options),
      };
    }
    case 'transport': {
      return {
        action: 'record',
        role: 'transport',
        traceId: event.traceId,
        spanId: event.spanId,
        ...(event.parentSpanId === undefined ? {} : { parentSpanId: event.parentSpanId }),
        name: 'nl2charts.transport',
        kind: SpanKind.CLIENT,
        startMs: event.startMs,
        endMs: event.endMs,
        statusCode: event.status === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        attributes: transportAttributesOf(event, options),
      };
    }
    default:
      return undefined;
  }
}

export interface BridgeDiagnostics {
  readonly activeTraces: number;
  readonly activeSpans: number;
  readonly cachedSpanContexts: number;
  readonly missingStart: number;
  readonly duplicateEnd: number;
  readonly invalidEvent: number;
}

export interface SpanBridgeOptions {
  readonly tracer: Tracer;
  readonly descriptor: SpanDescriptorOptions;
}

export interface SpanBridge {
  handleEvent(event: ObservabilityEvent): void;
  contextForLog(traceId: string | undefined, spanId: string | undefined): Context;
  diagnostics(): BridgeDiagnostics;
}

interface ActiveSpanRecord {
  readonly span: Span;
  readonly role: SpanRole;
}

interface TraceState {
  readonly spans: Map<string, ActiveSpanRecord>;
  readonly roots: Set<string>;
  readonly ended: Set<string>;
  rootSpanId?: string;
}

/** Create the stateful bridge that keeps host tracer spans aligned with telemetry events. */
export function createSpanBridge(options: SpanBridgeOptions): SpanBridge {
  const { tracer, descriptor } = options;
  const traces = new Map<string, TraceState>();
  const cache = new Map<string, SpanContext>();
  const endedTraces = new Map<string, true>();
  let missingStart = 0;
  let duplicateEnd = 0;
  let invalidEvent = 0;

  const cacheKey = (traceId: string, spanId: string): string => `${traceId}:${spanId}`;

  const rememberContext = (traceId: string, spanId: string, span: Span): void => {
    if (!span.isRecording()) return;
    const key = cacheKey(traceId, spanId);
    cache.delete(key);
    cache.set(key, span.spanContext());
    if (cache.size > MAX_CACHED_SPAN_CONTEXTS) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
  };

  const dropContexts = (traceId: string): void => {
    const prefix = `${traceId}:`;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  };

  const rememberEndedTrace = (traceId: string): void => {
    endedTraces.delete(traceId);
    endedTraces.set(traceId, true);
    if (endedTraces.size > MAX_CACHED_SPAN_CONTEXTS) {
      const oldest = endedTraces.keys().next();
      if (oldest.done !== true) endedTraces.delete(oldest.value);
    }
  };

  const stateFor = (traceId: string): TraceState => {
    let state = traces.get(traceId);
    if (state === undefined) {
      endedTraces.delete(traceId);
      state = { spans: new Map(), roots: new Set(), ended: new Set() };
      traces.set(traceId, state);
    }
    return state;
  };

  const cleanupIfEmpty = (traceId: string, state: TraceState): void => {
    if (state.spans.size === 0) {
      traces.delete(traceId);
      dropContexts(traceId);
      if (state.ended.size > 0) rememberEndedTrace(traceId);
    }
  };

  const seedContext = (traceId: string, seedSpanId: string): Context => {
    const spanContext: SpanContext = {
      traceId,
      spanId: seedSpanId,
      traceFlags: traceFlagsFor(traceId, descriptor.traceContext),
      isRemote: true,
    };
    return trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(spanContext));
  };

  const parentContextFor = (
    state: TraceState | undefined,
    traceId: string,
    ownSpanId: string,
    parentSpanId: string | undefined,
    isRootStart: boolean,
  ): Context => {
    if (state !== undefined) {
      if (parentSpanId !== undefined) {
        const parent = state.spans.get(parentSpanId);
        if (parent !== undefined) return trace.setSpan(ROOT_CONTEXT, parent.span);
      }
      if (!isRootStart && state.rootSpanId !== undefined && state.rootSpanId !== ownSpanId) {
        const root = state.spans.get(state.rootSpanId);
        if (root !== undefined) return trace.setSpan(ROOT_CONTEXT, root.span);
      }
    }
    return seedContext(traceId, parentSpanId ?? ownSpanId);
  };

  const validParentOf = (parentSpanId: string | undefined): string | undefined =>
    parentSpanId !== undefined && isSpanId(parentSpanId) ? parentSpanId : undefined;

  const startSpan = (d: Extract<SpanDescriptor, { readonly action: 'start' }>): void => {
    if (!isTraceId(d.traceId) || !isSpanId(d.spanId)) {
      invalidEvent += 1;
      return;
    }
    const existing = traces.get(d.traceId);
    if (existing !== undefined && existing.spans.has(d.spanId)) {
      invalidEvent += 1;
      return;
    }
    const parentSpanId = validParentOf(d.parentSpanId);
    const isRootStart = d.role === 'root';
    const parentContext = parentContextFor(existing, d.traceId, d.spanId, parentSpanId, isRootStart);
    const span = tracer.startSpan(
      d.name,
      { kind: d.kind, startTime: new Date(d.startMs), attributes: d.attributes },
      parentContext,
    );
    const state = stateFor(d.traceId);
    state.spans.set(d.spanId, { span, role: d.role });
    if (isRootStart) {
      state.roots.add(d.spanId);
      if (state.rootSpanId === undefined) state.rootSpanId = d.spanId;
    }
    rememberContext(d.traceId, d.spanId, span);
  };

  const endSpan = (d: Extract<SpanDescriptor, { readonly action: 'end' }>): void => {
    if (!isTraceId(d.traceId) || !isSpanId(d.spanId)) {
      invalidEvent += 1;
      return;
    }
    const state = traces.get(d.traceId);
    if (state === undefined) {
      if (endedTraces.has(d.traceId)) duplicateEnd += 1;
      else missingStart += 1;
      return;
    }
    const active = state.spans.get(d.spanId);
    if (active === undefined) {
      if (state.ended.has(d.spanId)) duplicateEnd += 1;
      else missingStart += 1;
      cleanupIfEmpty(d.traceId, state);
      return;
    }
    const wasRoot = active.role === 'root';
    state.spans.delete(d.spanId);
    state.ended.add(d.spanId);
    state.roots.delete(d.spanId);
    active.span.setStatus({ code: d.statusCode });
    active.span.setAttributes(d.attributes);
    active.span.end(new Date(d.endMs));
    if (wasRoot && state.roots.size === 0) {
      for (const [id, record] of state.spans) {
        record.span.end(new Date(d.endMs));
        state.ended.add(id);
      }
      state.spans.clear();
    }
    cleanupIfEmpty(d.traceId, state);
  };

  const recordSpan = (d: Extract<SpanDescriptor, { readonly action: 'record' }>): void => {
    if (!isTraceId(d.traceId) || !isSpanId(d.spanId)) {
      invalidEvent += 1;
      return;
    }
    const state = traces.get(d.traceId);
    const parentSpanId = validParentOf(d.parentSpanId);
    const parentContext = parentContextFor(state, d.traceId, d.spanId, parentSpanId, false);
    const span = tracer.startSpan(
      d.name,
      { kind: d.kind, startTime: new Date(d.startMs), attributes: d.attributes },
      parentContext,
    );
    rememberContext(d.traceId, d.spanId, span);
    span.setStatus({ code: d.statusCode });
    span.end(new Date(d.endMs));
  };

  const recordValidation = (event: ValidationEvent): void => {
    if (!isTraceId(event.traceId)) {
      invalidEvent += 1;
      return;
    }
    const state = traces.get(event.traceId);
    if (state === undefined) return;
    let record = isSpanId(event.spanId) ? state.spans.get(event.spanId) : undefined;
    if (record === undefined && state.rootSpanId !== undefined) {
      record = state.spans.get(state.rootSpanId);
    }
    if (record === undefined) return;
    record.span.addEvent('validation', validationAttributesOf(event, descriptor));
  };

  const handleEvent = (event: ObservabilityEvent): void => {
    const d = spanDescriptorOf(event, descriptor);
    if (d !== undefined) {
      if (d.action === 'start') startSpan(d);
      else if (d.action === 'end') endSpan(d);
      else recordSpan(d);
      return;
    }
    if (event.kind === 'validation') recordValidation(event);
  };

  const contextForLog = (traceId: string | undefined, spanId: string | undefined): Context => {
    if (traceId === undefined || !isTraceId(traceId)) return ROOT_CONTEXT;
    if (spanId !== undefined && isSpanId(spanId)) {
      const cached = cache.get(cacheKey(traceId, spanId));
      if (cached !== undefined) {
        return trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(cached));
      }
      const fallback: SpanContext = {
        traceId,
        spanId,
        traceFlags: traceFlagsFor(traceId, descriptor.traceContext),
        isRemote: false,
      };
      return trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(fallback));
    }
    const state = traces.get(traceId);
    if (state?.rootSpanId !== undefined) {
      const cached = cache.get(cacheKey(traceId, state.rootSpanId));
      if (cached !== undefined) return trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(cached));
    }
    return ROOT_CONTEXT;
  };

  const diagnostics = (): BridgeDiagnostics => {
    let activeSpans = 0;
    for (const state of traces.values()) activeSpans += state.spans.size;
    return {
      activeTraces: traces.size,
      activeSpans,
      cachedSpanContexts: cache.size,
      missingStart,
      duplicateEnd,
      invalidEvent,
    };
  };

  return { handleEvent, contextForLog, diagnostics };
}
