/**
 * Internal helpers that turn provider calls and guarded work into observability events.
 *
 * One place decides how an LLM call is timed, how its usage is copied and how a thrown error is
 * classified, so the SQL pipeline, the graph generator and the retry turns cannot disagree about
 * what a token count or an error code means.
 */
import { formatTraceparent, isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { ErrorCode, FailureClass, ObservationSpan } from '@agentix-e/nl2charts-spec';
import type { LlmProvider, LlmRequest, LlmResponse } from './provider.js';

export function errorCodeOf(error: unknown): ErrorCode | undefined {
  return isNl2ChartsError(error) ? error.code : undefined;
}

/**
 * The failure fields an unexpected error carries onto a stage end.
 *
 * A statement-level failure is normally diagnosed before its stage ends; this is for the stages
 * that can only be interrupted by an unexpected error (prompt assembly, a provider call, a
 * rewrite). A generic error is `unknown`; a known code keeps its code and adds a class only where
 * the code itself names one (`guard`, `timeout`).
 */
export function failureFieldsOf(error: unknown): { readonly errorCode?: ErrorCode; readonly failureClass?: FailureClass } {
  if (!isNl2ChartsError(error)) return { failureClass: 'unknown' };
  if (error.code === 'NL2C_E_GUARD_REJECTED') return { errorCode: error.code, failureClass: 'guard' };
  if (error.code === 'NL2C_E_TIMEOUT') return { errorCode: error.code, failureClass: 'timeout' };
  return { errorCode: error.code };
}

/**
 * Run a unit of work beneath a stage, ending the stage with error fields when it throws.
 *
 * The error is always re-thrown unchanged: observation adds a record, it never turns a failure
 * into a different one. Callers end the stage with `ok` and their own attrs on the success path.
 */
export async function withObservedStage<T>(span: ObservationSpan, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    span.end({ status: 'error', ...failureFieldsOf(error), terminal: true });
    throw error;
  }
}

/**
 * Call a provider and emit one `llm` event for it.
 *
 * Character and image counts are taken from the request that was actually sent, so the event's
 * cost denominator is the prompt the endpoint saw. Usage is copied only when the endpoint reported
 * it: an absent usage block is an unmeasured call, never zero tokens.
 */
export async function observedComplete(
  span: ObservationSpan,
  provider: LlmProvider,
  request: LlmRequest,
  meta: { readonly purpose: string; readonly attempt?: number },
): Promise<LlmResponse> {
  const startMs = Date.now();
  let chars = 0;
  let images = 0;
  for (const message of request.messages) {
    chars += message.content.length;
    images += message.images?.length ?? 0;
  }
  try {
    // Carry the active trace into the provider call so HTTP transports can forward it and any
    // provider-agnostic implementation can read `request.trace` without importing spec internals.
    const traced: LlmRequest =
      span.traceId === ''
        ? request
        : {
            ...request,
            trace: {
              traceparent: formatTraceparent(span.traceId, span.spanId),
              ...(request.trace?.tracestate === undefined ? {} : { tracestate: request.trace.tracestate }),
            },
          };
    const response = await provider.complete(traced);
    const usage = response.usage;
    span.llm({
      purpose: meta.purpose,
      provider: provider.id,
      model: response.model,
      status: 'ok',
      startMs,
      endMs: Date.now(),
      chars,
      images,
      ...(usage === undefined
        ? {}
        : {
            usage: {
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              ...(usage.cachedPromptTokens === undefined ? {} : { cachedPromptTokens: usage.cachedPromptTokens }),
              ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
            },
          }),
      ...(response.finishReason === undefined ? {} : { finishReason: response.finishReason }),
      ...(meta.attempt === undefined ? {} : { attempt: meta.attempt }),
    });
    return response;
  } catch (error) {
    const errorCode = errorCodeOf(error);
    span.llm({
      purpose: meta.purpose,
      provider: provider.id,
      model: provider.model,
      status: 'error',
      startMs,
      endMs: Date.now(),
      chars,
      images,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(meta.attempt === undefined ? {} : { attempt: meta.attempt }),
    });
    throw error;
  }
}
