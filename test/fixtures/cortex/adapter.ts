/**
 * Host-side cortex adapter fixture: a `ConversationStore` and a `DialogueContextPort` over a
 * cortex-shaped answering contract.
 *
 * It imports no part of cortex. `CortexHost` is a structural type declaring only the member the
 * adapter calls — cortex's `MemorySystem.answer(question, context, sessions)` returning a string
 * or `null` to abstain — so the same object works against a built checkout today and a published
 * package tomorrow. The store is the host's own file store, the side the design names as the
 * host's responsibility; the dialogue port is where cortex's session-aware selection can choose
 * which turns enter the prompt.
 *
 * Two rules from the contract are enforced here:
 * 1. A dialogue card is prompt text only; it cannot edit a query, bypass the compiler or change a
 *    result. An empty state renders the empty string, so a first turn's prompt is byte-identical.
 * 2. A host that fails (throws or abstains) falls back to the default bounded card rather than
 *    taking the question down — the same isolation rule `RecallSource` follows.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createDialogueContextPort } from '@agentix-e/nl2charts-ai';
import type { DialogueContextPort, DialogueContextRequest } from '@agentix-e/nl2charts-ai';
import { describeRequest } from '@agentix-e/nl2charts-core/conversation';
import type { ConversationStore, ConversationTurn } from '@agentix-e/nl2charts-core/conversation';

/** A single answer: a string, or `null` to abstain. */
export type CortexAnswer = string | null;

/** The structural slice of cortex's `MemorySystem` / `SessionAwareMemorySystem` this adapter calls. */
export interface CortexHost {
  readonly name?: string;
  answer(question: string, context: string[], sessions?: string[][]): CortexAnswer | Promise<CortexAnswer>;
}

const SAFE_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

function fileOf(directory: string, sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error(`session id "${sessionId}" is not a safe file name`);
  return join(directory, `${sessionId}.jsonl`);
}

/** The host's own store: one JSONL file per session. */
export function createCortexConversationStore(directory: string): ConversationStore {
  return {
    async load(sessionId: string): Promise<readonly ConversationTurn[]> {
      const file = fileOf(directory, sessionId);
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as ConversationTurn);
    },
    async append(sessionId: string, turn: ConversationTurn): Promise<void> {
      mkdirSync(directory, { recursive: true });
      appendFileSync(fileOf(directory, sessionId), `${JSON.stringify(turn)}\n`, 'utf8');
    },
    async clear(sessionId: string): Promise<void> {
      rmSync(fileOf(directory, sessionId), { force: true });
    },
  };
}

/** One turn rendered as a single context line, the string form cortex's contract accepts. */
export function cortexTurnLine(turn: ConversationTurn): string {
  const outcome = turn.outcome.status === 'ok' ? `ok (${turn.outcome.rows} rows)` : `refused ${turn.outcome.code}`;
  return `turn ${turn.index + 1}: ${turn.standalone} -> ${describeRequest(turn.request, { includeStatement: false })} [${outcome}]`;
}

export interface CortexDialogueOptions {
  /** The fallback when cortex abstains, throws or returns nothing; defaults to the bounded card. */
  readonly fallback?: DialogueContextPort;
}

/**
 * A `DialogueContextPort` backed by cortex's `answer`.
 *
 * The turns are handed over as `context` and as one session in `sessions`; the question asks which
 * earlier turns matter for the focus turn. The answer becomes the card, bounded by `maxChars`;
 * `null` (abstain), an empty string or a throw falls back to the default bounded card.
 */
export function createCortexDialogueContext(host: CortexHost, options: CortexDialogueOptions = {}): DialogueContextPort {
  const fallback = options.fallback ?? createDialogueContextPort();
  return {
    render(request: DialogueContextRequest): string {
      const { state, depth, maxChars } = request;
      if (state.turns.length === 0) return '';
      const fallbackCard = (): string => {
        try {
          return fallback.render({
            state,
            ...(depth === undefined ? {} : { depth }),
            ...(maxChars === undefined ? {} : { maxChars }),
          });
        } catch {
          return '';
        }
      };
      const context = state.turns.map(cortexTurnLine);
      const focus = state.focus?.standalone ?? state.turns[state.turns.length - 1]?.standalone ?? '';
      try {
        const answer = host.answer(`Which earlier turns matter for: ${focus}?`, context, [context]);
        if (answer instanceof Promise) {
          // The port is synchronous by contract; a host that only answers asynchronously cannot
          // be used here, so its rejection is silenced and the default card is used instead.
          void answer.catch(() => undefined);
          return fallbackCard();
        }
        if (typeof answer !== 'string' || answer.trim().length === 0) return fallbackCard();
        const trimmed = answer.trim();
        return maxChars !== undefined && trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
      } catch {
        return fallbackCard();
      }
    },
  };
}
