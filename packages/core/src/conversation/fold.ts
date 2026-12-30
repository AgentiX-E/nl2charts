import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { MetricQuery } from '../semantic/model.js';
import type { ConversationTurn, DialogueFocus, DialogueState } from './types.js';

function boundOf(maxTurns: number | undefined): number | undefined {
  if (maxTurns === undefined) return undefined;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `turn bound must be a positive integer, got ${maxTurns}`, undefined, {
      code: 'BAD_TURN_BOUND',
      bound: maxTurns,
    });
  }
  return maxTurns;
}

/**
 * The focus of a dialogue: everything a follow-up needs from the last resolved turn.
 *
 * Pure and total. An empty session has no focus; a session's focus is always recomputed from
 * its turns, never stored separately, so it cannot drift from the journal it is derived from.
 */
export function focusOf(turns: readonly ConversationTurn[]): DialogueFocus | undefined {
  const last = turns[turns.length - 1];
  if (last === undefined) return undefined;
  const request = last.request;
  let statement: string | undefined;
  let query: MetricQuery | undefined;
  if (request.language === 'sql') statement = request.sql;
  else if (request.language === 'semantic') query = request.query;
  else statement = request.statement;
  return {
    language: request.language,
    standalone: last.standalone,
    ...(statement === undefined ? {} : { statement }),
    ...(query === undefined ? {} : { query }),
    ...(last.outcome.status === 'ok'
      ? { columns: last.outcome.columns, rows: last.outcome.rows }
      : { refusedCode: last.outcome.code }),
  };
}

/**
 * The bounded view of a session: at most `maxTurns` most recent turns (all of them when no
 * bound is given) and the focus derived from those turns.
 */
export function dialogueStateOf(
  turns: readonly ConversationTurn[],
  limits: { readonly maxTurns?: number } = {},
): DialogueState {
  const maxTurns = boundOf(limits.maxTurns);
  const kept = maxTurns === undefined || turns.length <= maxTurns ? turns : turns.slice(turns.length - maxTurns);
  const focus = focusOf(kept);
  return { turns: kept, ...(focus === undefined ? {} : { focus }) };
}
