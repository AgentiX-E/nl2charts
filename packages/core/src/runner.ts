import {
  DEFAULT_TRACE_ID_GENERATOR,
  Nl2ChartsError,
  createCallbackRuntime,
  isNl2ChartsError,
  mergeDimensions,
  toNl2ChartsError,
} from '@agentix-e/nl2charts-spec';
import type {
  Dimensions,
  ErrorCode,
  ObservabilityOptions,
  PipelineCallbacks,
  Provenance,
  SpanEvent,
} from '@agentix-e/nl2charts-spec';
import type { Engine, EngineResult } from './engine.js';
import { DEFAULT_POLICY, inspectSql, withRowLimit } from './guard.js';
import type { GuardPolicy } from './guard.js';
import { canonicalRow } from './normalize.js';
import type { CanonicalValue } from './normalize.js';

export interface RunnerConfig {
  readonly engine: Engine;
  readonly maxRows?: number;
  readonly timeoutMs?: number;
  readonly policy?: GuardPolicy;
  readonly onSpan?: (span: SpanEvent) => void;
  /** Real-time stage events, failure callbacks and the shared metrics contract. */
  readonly observability?: ObservabilityOptions;
  /** Pipeline node callbacks for request, guard, execute and the trace lifecycle. */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions attached to every event and node of this runner. */
  readonly dimensions?: Dimensions;
}

export interface SqlOptions {
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly chart?: boolean;
  /** Per-request host dimensions, merged over the runner's and sanitised by the runtime. */
  readonly dimensions?: Dimensions;
  /** Inbound W3C `traceparent`; a valid value makes this query a child of that trace. */
  readonly traceparent?: string;
}

export interface SqlResult {
  readonly sql: string;
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, CanonicalValue>>[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly provenance: Provenance;
}

export interface Runner {
  sql(text: string, options?: SqlOptions): Promise<SqlResult>;
  stream(text: string, options?: SqlOptions): AsyncIterable<readonly Readonly<Record<string, CanonicalValue>>[]>;
  close(): Promise<void>;
  readonly capabilities: {
    readonly engine: string;
    readonly dialect: string;
    readonly streaming: boolean;
    readonly maxRows: number;
  };
}

function emit(
  onSpan: RunnerConfig['onSpan'],
  event: Omit<SpanEvent, 'traceId' | 'spanId' | 'startMs' | 'endMs'> & { startMs: number },
): void {
  if (!onSpan) return;
  const span: SpanEvent = {
    ...event,
    traceId: DEFAULT_TRACE_ID_GENERATOR.traceId(),
    spanId: `span-${event.name}`,
    endMs: Date.now(),
  };
  try {
    onSpan(span);
  } catch {
    // Observability must never take down a query.
  }
}

export function createRunner(config: RunnerConfig): Runner {
  const maxRows = config.maxRows ?? 10_000;
  const timeoutMs = config.timeoutMs ?? 30_000;
  const policy = config.policy ?? DEFAULT_POLICY;
  const { engine } = config;

  const runtimeFor = (options: SqlOptions, surface: 'sql' | 'stream') =>
    createCallbackRuntime({
      ...(config.callbacks === undefined ? {} : { callbacks: config.callbacks }),
      ...(config.observability === undefined ? {} : { observability: config.observability }),
      ...(config.dimensions === undefined && options.dimensions === undefined
        ? {}
        : { dimensions: mergeDimensions(config.dimensions, options.dimensions) }),
      ...(options.traceparent === undefined ? {} : { traceContext: { traceparent: options.traceparent } }),
      surface,
    });

  const traceFailure = (error: unknown): { status: 'refused' | 'aborted' | 'error'; errorCode?: ErrorCode } => {
    const code = isNl2ChartsError(error) ? error.code : undefined;
    const status = code === 'NL2C_E_GUARD_REJECTED' ? 'refused' : code === 'NL2C_E_TIMEOUT' ? 'aborted' : 'error';
    return { status, ...(code === undefined ? {} : { errorCode: code }) };
  };

  const execute = async (text: string, options: SqlOptions = {}): Promise<SqlResult> => {
    const runtime = runtimeFor(options, 'sql');
    const observer = runtime.observer;
    const path = options.chart === true ? 'nl' : 'sql';
    const trace = runtime.startTrace('sql', { attrs: { 'nl2charts.path': path } });
    const requestNode = runtime.startNode('request', { surface: 'sql' });
    const run = async (): Promise<SqlResult> => {
      const verdict = inspectSql(text, policy);
      const guardSpan = observer.start('guard', { 'nl2charts.path': path, 'nl2charts.sql.length': text.length });
      const guardNode = runtime.startNode('guard', { sqlChars: text.length });
      runtime.validation({
        stage: 'guard',
        validator: 'sql.guard',
        target: 'sql',
        ok: verdict.ok,
        ...(verdict.ok ? {} : { reason: verdict.reason }),
      });
      if (!verdict.ok) {
        guardSpan.end({
          status: 'error',
          errorCode: 'NL2C_E_GUARD_REJECTED',
          failureClass: 'guard',
          terminal: true,
          attrs: { 'nl2charts.guard.reason': verdict.reason, 'nl2charts.guard.detail': verdict.detail },
        });
        guardNode.end({
          payload: { ok: false, reason: verdict.reason },
          status: 'error',
          errorCode: 'NL2C_E_GUARD_REJECTED',
          failureClass: 'guard',
        });
        throw new Nl2ChartsError('NL2C_E_GUARD_REJECTED', `statement rejected: ${verdict.reason}`, {
          details: { reason: verdict.reason, detail: verdict.detail },
        });
      }
      guardSpan.end({ status: 'ok' });
      guardNode.end({ payload: { ok: true } });
      const limit = Math.max(1, Math.trunc(options.limit ?? maxRows));
      const capped = withRowLimit(verdict.sql, limit + 1);
      const started = Date.now();
      const controller = new AbortController();
      const external = options.signal;
      const onExternalAbort = (): void => controller.abort(external?.reason);
      if (external) {
        if (external.aborted) controller.abort(external.reason);
        else external.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
      let rejectOnAbort: ((reason: unknown) => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectOnAbort = reject;
      });
      const onAbort = (): void => rejectOnAbort?.(controller.signal.reason ?? new Error('aborted'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      const attrs: Record<string, string | number | boolean | null> = {
        'nl2charts.engine': engine.id,
        'nl2charts.dialect': engine.dialect,
        'nl2charts.sql.length': text.length,
        'nl2charts.path': path,
      };
      const executeSpan = observer.start('execute', attrs, undefined);
      const executedAt = Date.now();
      const executeNode = runtime.startNode('execute', { engine: engine.id, dialect: engine.dialect });

      let raw: EngineResult;
      try {
        // Racing guarantees the caller regains control even when the engine
        // ignores the abort signal (native drivers often do).
        raw = await Promise.race([engine.run(capped, { signal: controller.signal }), aborted]);
      } catch (error) {
        const code: ErrorCode = controller.signal.aborted ? 'NL2C_E_TIMEOUT' : 'NL2C_E_ENGINE_FAILED';
        executeSpan.end({
          status: 'error',
          errorCode: code,
          failureClass: controller.signal.aborted ? 'timeout' : 'unknown',
          terminal: true,
          attrs: { 'nl2charts.aborted': controller.signal.aborted },
        });
        executeNode.end({
          payload: { ok: false, durationMs: Date.now() - executedAt },
          status: 'error',
          errorCode: code,
          failureClass: controller.signal.aborted ? 'timeout' : 'unknown',
        });
        emit(config.onSpan, {
          name: 'execute',
          attrs: { ...attrs, 'nl2charts.aborted': controller.signal.aborted },
          status: 'error',
          errorCode: code,
          startMs: started,
        });
        throw toNl2ChartsError(code, controller.signal.aborted ? 'query aborted' : 'engine failed', error, {
          engine: engine.id,
        });
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        external?.removeEventListener('abort', onExternalAbort);
      }

      const rows = raw.rows.slice(0, limit).map((row) => canonicalRow(row));
      attrs['nl2charts.rows'] = rows.length;
      attrs['nl2charts.truncated'] = raw.rows.length > limit;
      executeSpan.end({ status: 'ok', attrs });
      executeNode.end({
        payload: {
          ok: true,
          rowCount: rows.length,
          truncated: raw.rows.length > limit,
          durationMs: Date.now() - executedAt,
        },
      });
      emit(config.onSpan, { name: 'execute', attrs, status: 'ok', startMs: started });

      return {
        sql: capped,
        columns: [...raw.columns],
        rows,
        rowCount: rows.length,
        truncated: raw.rows.length > limit,
        provenance: { path, chart: options.chart === true },
      };
    };
    try {
      const result = await run();
      runtime.finishTrace(trace, {
        status: 'ok',
        sql: result.sql,
        rowCount: result.rowCount,
        columns: result.columns,
      });
      requestNode.end({ payload: { status: 'ok', traceId: runtime.traceId } });
      return result;
    } catch (error) {
      const outcome = traceFailure(error);
      runtime.finishTrace(trace, {
        status: outcome.status,
        ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
      });
      requestNode.end({
        payload: { status: outcome.status, traceId: runtime.traceId },
        status: 'error',
        ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
      });
      throw error;
    }
  };

  return {
    sql: execute,
    async *stream(text, options = {}) {
      if (engine.stream === undefined) {
        const result = await execute(text, options);
        yield result.rows;
        return;
      }
      const runtime = runtimeFor(options, 'stream');
      const observer = runtime.observer;
      const path = options.chart === true ? 'nl' : 'sql';
      const trace = runtime.startTrace('stream', { attrs: { 'nl2charts.path': path } });
      const requestNode = runtime.startNode('request', { surface: 'stream' });
      let status: 'ok' | 'error' | 'refused' | 'aborted' = 'ok';
      let errorCode: ErrorCode | undefined;
      let rowsOut = 0;
      const guardSpan = observer.start('guard', { 'nl2charts.path': path, 'nl2charts.sql.length': text.length });
      const guardNode = runtime.startNode('guard', { sqlChars: text.length });
      try {
        const verdict = inspectSql(text, policy);
        runtime.validation({
          stage: 'guard',
          validator: 'sql.guard',
          target: 'sql',
          ok: verdict.ok,
          ...(verdict.ok ? {} : { reason: verdict.reason }),
        });
        if (!verdict.ok) {
          guardSpan.end({
            status: 'error',
            errorCode: 'NL2C_E_GUARD_REJECTED',
            failureClass: 'guard',
            terminal: true,
            attrs: { 'nl2charts.guard.reason': verdict.reason, 'nl2charts.guard.detail': verdict.detail },
          });
          guardNode.end({
            payload: { ok: false, reason: verdict.reason },
            status: 'error',
            errorCode: 'NL2C_E_GUARD_REJECTED',
            failureClass: 'guard',
          });
          throw new Nl2ChartsError('NL2C_E_GUARD_REJECTED', `statement rejected: ${verdict.reason}`, {
            details: { reason: verdict.reason, detail: verdict.detail },
          });
        }
        guardSpan.end({ status: 'ok' });
        guardNode.end({ payload: { ok: true } });
        const limit = Math.max(1, Math.trunc(options.limit ?? maxRows));
        const streamSpan = observer.start('execute', {
          'nl2charts.engine': engine.id,
          'nl2charts.dialect': engine.dialect,
          'nl2charts.sql.length': text.length,
          'nl2charts.path': path,
          'nl2charts.streaming': true,
        });
        const streamStartedAt = Date.now();
        const executeNode = runtime.startNode('execute', { engine: engine.id, dialect: engine.dialect });
        let emitted = 0;
        try {
          for await (const batch of engine.stream(withRowLimit(verdict.sql, limit + 1), options.signal ? { signal: options.signal } : {})) {
            const rows = batch.rows.slice(0, Math.max(0, limit - emitted)).map((row) => canonicalRow(row));
            emitted += rows.length;
            if (rows.length > 0) yield rows;
            if (emitted >= limit) break;
          }
        } catch (error) {
          const code = isNl2ChartsError(error) ? error.code : 'NL2C_E_ENGINE_FAILED';
          errorCode = code;
          status = code === 'NL2C_E_TIMEOUT' ? 'aborted' : 'error';
          streamSpan.end({
            status: 'error',
            errorCode: code,
            failureClass: 'unknown',
            terminal: true,
            attrs: { 'nl2charts.rows': emitted },
          });
          executeNode.end({
            payload: { ok: false, rowCount: emitted, durationMs: Date.now() - streamStartedAt },
            status: 'error',
            errorCode: code,
          });
          throw error;
        }
        rowsOut = emitted;
        streamSpan.end({ status: 'ok', attrs: { 'nl2charts.rows': emitted, 'nl2charts.truncated': emitted >= limit } });
        executeNode.end({
          payload: {
            ok: true,
            rowCount: emitted,
            truncated: emitted >= limit,
            durationMs: Date.now() - streamStartedAt,
          },
        });
      } catch (error) {
        if (status === 'ok') {
          const outcome = traceFailure(error);
          status = outcome.status;
          errorCode = outcome.errorCode;
        }
        throw error;
      } finally {
        runtime.finishTrace(trace, {
          status,
          ...(errorCode === undefined ? {} : { errorCode }),
          rowCount: rowsOut,
        });
        requestNode.end({
          payload: { status, traceId: runtime.traceId },
          ...(status === 'ok' ? {} : { status: 'error' as const }),
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
    },
    async close() {
      await engine.close();
    },
    capabilities: {
      engine: engine.id,
      dialect: engine.dialect,
      streaming: engine.streaming,
      maxRows,
    },
  };
}
