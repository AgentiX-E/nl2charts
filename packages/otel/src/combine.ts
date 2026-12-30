/**
 * Compose two observability configurations into one.
 *
 * Every handler is dispatched in order and each call is isolated, so a throwing host handler
 * cannot suppress the other one or escape into the query path. Log records are gated per side by
 * that side's own level, mirroring what the observer would have done had that side been installed
 * alone.
 */
import { DEFAULT_LOG_LEVEL, LOG_LEVEL_SEVERITY, logLevelAllows, mergeDimensions } from '@agentix-e/nl2charts-spec';
import type {
  FailureEvent,
  LogLevelSetting,
  LogRecord,
  ObservabilityEvent,
  ObservabilityOptions,
  TraceContext,
  TraceIdGenerator,
} from '@agentix-e/nl2charts-spec';

function effectiveLevel(side: ObservabilityOptions | undefined): LogLevelSetting {
  if (side?.onLog === undefined) return 'off';
  return side.logLevel ?? DEFAULT_LOG_LEVEL;
}

function mostVerbose(levels: readonly LogLevelSetting[]): LogLevelSetting {
  let chosen: LogLevelSetting = 'off';
  for (const level of levels) {
    if (level === 'off') continue;
    if (chosen === 'off' || LOG_LEVEL_SEVERITY[level] < LOG_LEVEL_SEVERITY[chosen]) chosen = level;
  }
  return chosen;
}

function isolated<IN>(handler: ((input: IN) => void) | undefined, input: IN): void {
  if (handler === undefined) return;
  try {
    handler(input);
  } catch {
    // A host handler failure is contained on the same rule every other observability hook uses.
  }
}

/** Combine two observability configurations; later dimensions override earlier ones. */
export function combineObservability(
  a: ObservabilityOptions | undefined,
  b: ObservabilityOptions | undefined,
): ObservabilityOptions {
  if (a === undefined && b === undefined) return {};
  const onEventA = a?.onEvent;
  const onEventB = b?.onEvent;
  const onFailureA = a?.onFailure;
  const onFailureB = b?.onFailure;
  const onLogA = a?.onLog;
  const onLogB = b?.onLog;

  const levelA = effectiveLevel(a);
  const levelB = effectiveLevel(b);
  const logLevel = mostVerbose([levelA, levelB]);

  const dimensions = mergeDimensions(a?.dimensions, b?.dimensions);
  const hasDimensions = Object.keys(dimensions).length > 0;

  const content = b?.content ?? a?.content;
  const traceContext: TraceContext | undefined = b?.traceContext ?? a?.traceContext;
  const idGenerator: TraceIdGenerator | undefined = b?.idGenerator ?? a?.idGenerator;
  const limitsA = a?.limits;
  const limitsB = b?.limits;
  const hasLimits = limitsA !== undefined || limitsB !== undefined;
  const limitsDimensions =
    limitsA?.dimensions !== undefined || limitsB?.dimensions !== undefined
      ? { ...(limitsA?.dimensions ?? {}), ...(limitsB?.dimensions ?? {}) }
      : undefined;
  const maxLogValueChars = limitsB?.maxLogValueChars ?? limitsA?.maxLogValueChars;

  const onEvent =
    onEventA !== undefined || onEventB !== undefined
      ? (event: ObservabilityEvent): void => {
          isolated(onEventA, event);
          isolated(onEventB, event);
        }
      : undefined;
  const onFailure =
    onFailureA !== undefined || onFailureB !== undefined
      ? (failure: FailureEvent): void => {
          isolated(onFailureA, failure);
          isolated(onFailureB, failure);
        }
      : undefined;
  const onLog =
    onLogA !== undefined || onLogB !== undefined
      ? (record: LogRecord): void => {
          if (onLogA !== undefined && logLevelAllows(levelA, record.level)) isolated(onLogA, record);
          if (onLogB !== undefined && logLevelAllows(levelB, record.level)) isolated(onLogB, record);
        }
      : undefined;

  return {
    ...(onEvent === undefined ? {} : { onEvent }),
    ...(onFailure === undefined ? {} : { onFailure }),
    ...(onLog === undefined ? {} : { onLog }),
    ...(hasDimensions ? { dimensions } : {}),
    ...(traceContext === undefined ? {} : { traceContext }),
    ...(idGenerator === undefined ? {} : { idGenerator }),
    ...(onLog === undefined ? {} : { logLevel }),
    ...(content === undefined ? {} : { content }),
    ...(hasLimits
      ? {
          limits: {
            ...(limitsDimensions === undefined ? {} : { dimensions: limitsDimensions }),
            ...(maxLogValueChars === undefined ? {} : { maxLogValueChars }),
          },
        }
      : {}),
  };
}
