import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { ErrorDetail, Nl2ChartsError } from '@agentix-e/nl2charts-spec';

/**
 * Detail codes for the conversation layer. They sit inside the existing closed error set as
 * `NL2C_E_INVALID_INPUT` details, the same way the semantic compiler's `UNKNOWN_METRIC` does.
 * A refusal is an answer: an unresolved follow-up names why it was refused and never guesses.
 */
export const CONVERSATION_DETAIL_CODES = [
  'SESSION_NOT_CONFIGURED',
  'SESSION_SCOPE_CHANGED',
  'AMBIGUOUS_FOLLOWUP',
  'EDIT_NOT_APPLICABLE',
  'UNRESOLVED_FOLLOWUP',
] as const;

export type ConversationDetailCode = (typeof CONVERSATION_DETAIL_CODES)[number];

/** Build the refusal error a conversation surface throws for a named detail code. */
export function conversationRefusal(
  code: ConversationDetailCode,
  message: string,
  details: ErrorDetail = {},
): Nl2ChartsError {
  return toNl2ChartsError('NL2C_E_INVALID_INPUT', message, undefined, { ...details, code });
}
