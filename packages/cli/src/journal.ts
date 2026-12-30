/**
 * The CLI's session journal: one JSONL file per session under the cache directory.
 *
 * This is the `ConversationStore` contract over a file, and nothing else: one object per line with
 * the `ConversationTurn` shape the store returns. The file is the host's, not a hidden cache the
 * product rewrites — a reader can open it, diff it and delete it. Session ids are validated before
 * they touch a path so a session id can never name a file outside the sessions directory.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConversationStore, ConversationTurn } from '@agentix-e/nl2charts-core/conversation';

/** Letters, digits, dot, underscore, dash; must start with one of those (no dot-dot prefix). */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** The cache directory a session journal lives under. */
export function cacheDirOf(env: NodeJS.ProcessEnv): string {
  const explicit = (env['NL2CHARTS_CACHE_DIR'] ?? '').trim();
  if (explicit.length > 0) return explicit;
  const xdg = (env['XDG_CACHE_HOME'] ?? '').trim();
  return xdg.length > 0 ? join(xdg, 'nl2charts') : join(homedir(), '.cache', 'nl2charts');
}

/** The sessions directory under a cache directory. */
export function sessionsDirOf(cacheDir: string): string {
  return join(cacheDir, 'sessions');
}

function journalPath(directory: string, sessionId: string): string {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error(`session id "${sessionId}" may only contain letters, digits, '.', '_' or '-'`);
  }
  return join(directory, `${sessionId}.jsonl`);
}

/** A `ConversationStore` backed by `<directory>/<sessionId>.jsonl`. */
export function createJsonlConversationStore(directory: string): ConversationStore {
  return {
    async load(sessionId: string): Promise<readonly ConversationTurn[]> {
      const file = journalPath(directory, sessionId);
      if (!existsSync(file)) return [];
      const turns: ConversationTurn[] = [];
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        turns.push(JSON.parse(line) as ConversationTurn);
      }
      return turns;
    },

    async append(sessionId: string, turn: ConversationTurn): Promise<void> {
      const file = journalPath(directory, sessionId);
      mkdirSync(directory, { recursive: true });
      appendFileSync(file, `${JSON.stringify(turn)}\n`, 'utf8');
    },

    async clear(sessionId: string): Promise<void> {
      rmSync(journalPath(directory, sessionId), { force: true });
    },
  };
}

/** The session ids that have a journal, sorted; empty when the directory does not exist yet. */
export function listSessions(directory: string): readonly string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => name.slice(0, -'.jsonl'.length))
    .sort();
}
