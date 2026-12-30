/**
 * A recall seam: one question asked of an optional memory, answered with text that may enter a
 * prompt.
 *
 * The product never names a memory library. A host wires a `RecallSource` (its own, or an
 * adapter over a memory system) and the pipeline renders whatever comes back as one bounded
 * quoted block. Recalled text is prompt knowledge only: it cannot change a metric definition,
 * bypass the compiler or edit a result.
 */
export type RecallSeam = 'repair-failure' | 'semantic-authoring' | 'before-answer';

export interface RecallRequest {
  readonly seam: RecallSeam;
  readonly question: string;
  /** Content address of the schema the question was asked over, when the host has one. */
  readonly schemaDigest?: string;
  /** Content address of the semantic model, when the question ran through one. */
  readonly modelDigest?: string;
  /** Failure class of the failed attempt, for a `repair-failure` recall. */
  readonly failureClass?: string;
  /** Detail or error code of the failure, when one is known. */
  readonly code?: string;
  /** Bounded context: the rendered dialogue card or the failed attempt's diagnosis. */
  readonly context?: string;
}

export interface RecallSource {
  recall(request: RecallRequest): Promise<string | undefined> | string | undefined;
}

/** Heading used by every rendered recall block; exported so a reading can find the block. */
export const RECALL_HEADING = 'Recalled knowledge';

/**
 * Render a recalled string as one quoted block under a heading.
 *
 * Whitespace-only (or a non-string) answer is empty, and an empty recall renders to the empty
 * string so a prompt built with a silent memory is byte-identical to one built without it.
 * Equal input always produces equal bytes.
 */
export function renderRecallText(recalled: string | undefined | null): string {
  if (typeof recalled !== 'string') return '';
  const trimmed = recalled.trim();
  if (trimmed === '') return '';
  const quoted = trimmed
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `## ${RECALL_HEADING}\n\n${quoted}`;
}

/**
 * Ask a source and render its answer. A throwing source — synchronous or asynchronous — is
 * swallowed and treated as empty, the same isolation rule `onTraceStart` follows: a memory that
 * is down must not take the query down with it.
 */
export async function readRecall(source: RecallSource, request: RecallRequest): Promise<string> {
  try {
    return renderRecallText(await source.recall(request));
  } catch {
    return '';
  }
}
