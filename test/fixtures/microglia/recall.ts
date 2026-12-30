/**
 * Host-side microglia adapter fixture: `RecallSource` over the linked microglia package.
 *
 * `RecallSource` is the generic spec contract (`@agentix-e/nl2charts-spec`); microglia is the
 * memory library the host already wires for observability. This file adds the two seams round 461
 * names — `semantic-authoring` (recalled rules in front of the model that authors a semantic model
 * from a brief) and conversation feedback (a corrected answer files an `edit`, and the next session
 * recalls the distilled lesson as a quoted prompt block) — without importing microglia:
 * `MicrogliaHost` from `./bridge.js` is structural and the real package satisfies it.
 *
 * Two rules stay true: recalled text is prompt knowledge only (it cannot edit a metric definition
 * or a result), and an empty, suppressed or failing recall resolves to `undefined` so a prompt
 * without memory is byte-identical.
 */
import type { PipelineCallbacks, RecallRequest, RecallSource } from '@agentix-e/nl2charts-spec';
import type { RepairFailure } from '@agentix-e/nl2charts-ai';
import type { MicrogliaBridge, MicrogliaJson, MicrogliaHost, MicrogliaRecallQuery } from './bridge.js';

/** The task a seam recalls under, unless the host names another. */
export const RECALL_TASK_OF = {
  'repair-failure': 'repair',
  'semantic-authoring': 'semantic-authoring',
  'before-answer': 'answer',
} as const;

export interface MicrogliaRecallOptions {
  /** Override the task per seam; defaults to `RECALL_TASK_OF`. */
  readonly taskOf?: Partial<Record<RecallRequest['seam'], string>>;
  /** Forwarded budget knobs; absent uses microglia's defaults. */
  readonly budget?: number;
  readonly limit?: number;
  readonly minCoverage?: number;
  /** Visibility for a failed recall; the source itself still resolves to `undefined`. */
  readonly onError?: (error: unknown, seam: RecallRequest['seam']) => void;
}

/** The bounded query text for one seam: the question and, when present, its context. */
export function recallTextOf(request: RecallRequest): string {
  return [request.question, request.context]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map((part) => part.trim())
    .join('\n');
}

/**
 * A `RecallSource` over microglia's `recall(query)`.
 *
 * The request's digests and code are forwarded as microglia's scope fields so a host's corrections
 * keyed by schema or model digest are reachable; an empty or suppressed pack is `undefined`, and
 * a throwing host is reported and swallowed.
 */
export function createMicrogliaRecallSource(
  host: Pick<MicrogliaHost, 'recall'>,
  options: MicrogliaRecallOptions = {},
): RecallSource {
  return {
    async recall(request: RecallRequest): Promise<string | undefined> {
      const task = options.taskOf?.[request.seam] ?? RECALL_TASK_OF[request.seam];
      const reasonCode = request.code ?? request.failureClass;
      const query: MicrogliaRecallQuery = {
        task,
        text: recallTextOf(request),
        scope: {
          ...(request.schemaDigest === undefined ? {} : { schemaDigest: request.schemaDigest }),
          ...(reasonCode === undefined ? {} : { reasonCode }),
        },
        ...(options.budget === undefined ? {} : { budget: options.budget }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(options.minCoverage === undefined ? {} : { minCoverage: options.minCoverage }),
      };
      try {
        const pack = await host.recall(query);
        const rendered = typeof pack?.rendered === 'string' ? pack.rendered.trim() : '';
        return rendered.length > 0 ? rendered : undefined;
      } catch (error) {
        options.onError?.(error, request.seam);
        return undefined;
      }
    },
  };
}

/** The slice of the connector bridge a conversation correction calls. */
export interface ConversationFeedbackSink {
  edit(traceId: string, after: MicrogliaJson, options?: { readonly note?: string; readonly actor?: { readonly type: 'user' } }): Promise<void>;
}

/**
 * File a user's correction to a returned answer as an `edit` on its trace.
 *
 * The next session's `RecallSource` recall (seam `before-answer` or `semantic-authoring`) receives
 * the distilled lesson as quoted prompt text; it never rewrites the recorded answer or the model.
 */
export async function recordConversationCorrection(
  bridge: ConversationFeedbackSink,
  traceId: string,
  correction: { readonly correctedQuery: MicrogliaJson; readonly note?: string },
): Promise<void> {
  await bridge.edit(traceId, correction.correctedQuery, {
    actor: { type: 'user' },
    ...(correction.note === undefined ? {} : { note: correction.note }),
  });
}


/**
 * The callback-shaped form of the bridge's recall seams.
 *
 * `repair.hint` wraps the same `recallOnFailure` the legacy pipeline option uses, so a host that
 * moves to `PipelineCallbacks` keeps one recall path: an empty, suppressed, throwing or slow pack
 * resolves to `undefined` and the repair turn stays byte-identical. `prompt.augment` is opt-in
 * (`promptAugment: true`) because the published reading places a pre-answer pack at a cost, not a
 * gain; with it off no prompt callback is installed at all.
 */
export interface MicrogliaPromptCallbackOptions {
  /** Install the optional pre-answer recall callback. Defaults to false. */
  readonly promptAugment?: boolean;
  /** Scope reason used by the pre-answer recall. Defaults to `before-answer`. */
  readonly augmentReason?: string;
  /** Heading of the block a pre-answer recall renders. Defaults to `Recalled context`. */
  readonly heading?: string;
  /** Provenance label recorded on the prompt block. Defaults to `host-memory`. */
  readonly source?: string;
}

export function createMicrogliaPromptCallbacks(
  bridge: Pick<MicrogliaBridge, 'recallOnFailure' | 'recallForReason'>,
  options: MicrogliaPromptCallbackOptions = {},
): Pick<PipelineCallbacks, 'repair' | 'prompt'> {
  const heading = options.heading ?? 'Recalled context';
  const source = options.source ?? 'host-memory';
  const repairHint = async (
    ctx: Parameters<NonNullable<NonNullable<PipelineCallbacks['repair']>['hint']>>[0],
  ): Promise<string | undefined> => {
    const failure = {
      traceId: ctx.traceId,
      question: ctx.question,
      attempt: ctx.attempt,
      failureClass: (ctx.failureClass ?? 'unknown') as RepairFailure['failureClass'],
      ...(ctx.errorCode === undefined ? {} : { errorCode: ctx.errorCode }),
      diagnosis: ctx.diagnosis ?? '',
      sql: '',
    };
    const recalled = await bridge.recallOnFailure(failure);
    return typeof recalled === 'string' && recalled.trim().length > 0 ? recalled : undefined;
  };
  const callbacks: Pick<PipelineCallbacks, 'repair' | 'prompt'> = { repair: { hint: repairHint } };
  if (options.promptAugment !== true) return callbacks;
  return {
    ...callbacks,
    prompt: {
      augment: async (ctx) => {
        const recalled = await bridge.recallForReason(
          ctx.traceId,
          options.augmentReason ?? 'before-answer',
          ctx.question,
        );
        if (typeof recalled !== 'string' || recalled.trim().length === 0) return undefined;
        return {
          blocks: [{ heading, text: recalled, placement: 'before-question' as const }],
          source,
        };
      },
    },
  };
}
