/**
 * Session plumbing shared by the MCP tools.
 *
 * A session is a fold over resolved turns in a `ConversationStore` the host supplies; the server
 * holds no session state of its own. Three rules keep the tool surface honest:
 *
 * 1. **A `sessionId` without a configured store is refused by name.** `SESSION_NOT_CONFIGURED` is a
 *    detail code inside the existing closed error set (`NL2C_E_INVALID_INPUT`), the same shape the
 *    conversation layer uses, so a client can branch on `error.data.code` rather than parsing prose.
 *    Silently ignoring the argument would answer a different question than the one asked.
 * 2. **A session turn is a return value, not a thrown exception.** Every refusal crosses the tool
 *    boundary as a `ToolFailure`, which the transport turns into a JSON-RPC error carrying the
 *    detail code in `data`.
 * 3. **An empty session renders no card.** `dialogueCardFor` returns the empty string for no turns
 *    so a first question's prompt is byte-identical to a stateless call.
 */
import { canonicalJson, conversationRefusal, dialogueStateOf, renderDialogueCard, sha256Hex } from '@agentix-e/nl2charts-core/conversation';
import type { ConversationStore, ConversationTurn, FollowUpResolver } from '@agentix-e/nl2charts-core/conversation';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { ToolFailure } from './semantic.js';

/** The conversation configuration a deployment supplies to enable `sessionId` arguments. */
export interface SessionOptions {
  readonly store: ConversationStore;
  /** Follow-up rewrite port; defaults to the deterministic heuristic only (no model call). */
  readonly resolver?: FollowUpResolver;
  /** Card turns, default 4. */
  readonly depth?: number;
  /** Card characters, default 1200. */
  readonly maxChars?: number;
}

/** The `sessionId` input every session-aware tool declares. */
export const SESSION_ID_PROPERTY = {
  type: 'string',
  minLength: 1,
  description: 'Conversation session id. Requires the server to be configured with a conversation store.',
} as const;

/** Turn a thrown error into the tool failure the transport reports, keeping the error code and details. */
export function failureOf(error: unknown): ToolFailure {
  return isNl2ChartsError(error)
    ? {
        code: -32000,
        message: `${error.code}: ${error.message}`,
        ...(error.details === undefined ? {} : { data: error.details }),
      }
    : { code: -32000, message: error instanceof Error ? error.message : String(error) };
}

/** A `sessionId` arrived at a server with no conversation store. */
export function notConfigured(tool: string): ToolFailure {
  return failureOf(
    conversationRefusal('SESSION_NOT_CONFIGURED', `${tool} received a sessionId but this server has no conversation store`, {
      tool,
    }),
  );
}

export function isFailure(value: unknown): value is ToolFailure {
  return typeof value === 'object' && value !== null && 'code' in value && 'message' in value;
}

/** The `sessionId` argument: absent, a non-empty string, or a caller error. */
export function sessionIdOf(args: Record<string, unknown>, tool: string): string | undefined | ToolFailure {
  const raw = args.sessionId;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { code: -32602, message: `${tool} sessionId must be a non-empty string` };
  }
  return raw;
}

/** The bounded dialogue card for the turns a session already holds; empty when there are none. */
export function dialogueCardFor(turns: readonly ConversationTurn[], options: SessionOptions): string {
  if (turns.length === 0) return '';
  return renderDialogueCard(dialogueStateOf(turns), {
    ...(options.depth === undefined ? {} : { maxTurns: options.depth }),
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
  });
}

/** A stable scope digest for a graph schema: the dialect and the schema value, content-addressed. */
export function graphScopeDigest(dialect: string, schema: unknown): string {
  return `sha256-${sha256Hex(canonicalJson({ dialect, schema }))}`;
}
