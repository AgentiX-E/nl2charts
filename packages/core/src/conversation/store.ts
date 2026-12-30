import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { ConversationTurn, MemoryConversationStore } from './types.js';

const DEFAULT_MAX_TURNS = 20;

function positiveBound(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `turn bound must be a positive integer, got ${value}`, undefined, {
      code: 'BAD_TURN_BOUND',
      bound: value,
    });
  }
  return value;
}

function checkSessionId(sessionId: string): void {
  if (sessionId === '') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'session id must not be empty', undefined, {
      code: 'EMPTY_SESSION_ID',
    });
  }
}

/**
 * In-memory conversation store: the product default, pure, one process.
 *
 * Each session is a bounded list of turns. Beyond the bound the oldest turns are dropped, so
 * a long session's cost stays bounded; indices are never renumbered, which keeps
 * `(sessionId, index)` a stable identity. `append` refuses a turn whose index does not follow
 * the last one in the session — a gap is a caller bug, and a silently reordered session is a
 * wrong follow-up waiting to happen.
 */
export function createMemoryConversationStore(
  options: { readonly maxTurns?: number } = {},
): MemoryConversationStore {
  const maxTurns = positiveBound(options.maxTurns ?? DEFAULT_MAX_TURNS);
  const sessions = new Map<string, ConversationTurn[]>();
  return {
    get size(): number {
      let total = 0;
      for (const turns of sessions.values()) total += turns.length;
      return total;
    },
    async load(sessionId: string): Promise<readonly ConversationTurn[]> {
      checkSessionId(sessionId);
      const turns = sessions.get(sessionId);
      // A copy, so a caller that sorts or splices the result cannot rewrite the session.
      return turns === undefined ? [] : [...turns];
    },
    async append(sessionId: string, turn: ConversationTurn): Promise<void> {
      checkSessionId(sessionId);
      const turns = sessions.get(sessionId) ?? [];
      const last = turns[turns.length - 1];
      const expected = last === undefined ? 0 : last.index + 1;
      if (turn.index !== expected) {
        throw toNl2ChartsError(
          'NL2C_E_INVALID_INPUT',
          `turn index ${turn.index} does not follow ${expected - 1} in session "${sessionId}"`,
          undefined,
          { code: 'TURN_INDEX_MISMATCH', expected, got: turn.index },
        );
      }
      turns.push(turn);
      if (turns.length > maxTurns) turns.splice(0, turns.length - maxTurns);
      sessions.set(sessionId, turns);
    },
    async clear(sessionId: string): Promise<void> {
      checkSessionId(sessionId);
      sessions.delete(sessionId);
    },
  };
}
