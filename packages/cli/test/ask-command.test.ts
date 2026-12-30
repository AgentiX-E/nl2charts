import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import type { Runner } from '@agentix-e/nl2charts-core';
import type { ConversationStore, ConversationTurn } from '@agentix-e/nl2charts-core/conversation';
import { main } from '../src/main.js';
import { createJsonlConversationStore, listSessions } from '../src/journal.js';

/**
 * `nl2charts ask` end to end: a real SQLite file, a scripted model, the CLI's own JSONL journal.
 */

const root = mkdtempSync(join(tmpdir(), 'nl2charts-ask-'));
const dbFile = join(root, 'orders.sqlite');
const cache = join(root, 'cache');
const env = { NL2CHARTS_CACHE_DIR: cache, DEEPSEEK_API_KEY: 'k' } as NodeJS.ProcessEnv;

function seed(extraColumn = false): void {
  const db = new DatabaseSync(dbFile);
  db.exec('drop table if exists orders');
  db.exec(
    extraColumn
      ? 'create table orders (id integer primary key, total real, note text)'
      : 'create table orders (id integer primary key, total real)',
  );
  db.exec('insert into orders (id, total) values (1, 10.0), (2, 20.0), (3, 30.0)');
  db.close();
}
seed();

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function scripted(sql = 'SELECT count(*) AS n FROM orders'): LlmProvider & { calls: number } {
  let calls = 0;
  return {
    id: 'scripted',
    model: 'scripted-1',
    get calls() {
      return calls;
    },
    async complete(_request: LlmRequest): Promise<LlmResponse> {
      calls += 1;
      return { text: sql, model: 'scripted-1' };
    },
  };
}

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function run(
  argv: readonly string[],
  provider = scripted(),
  overrides: { openRunner?: (target: never, maxRows: number | undefined) => Promise<Runner> } = {},
): Promise<Run> {
  let out = '';
  let err = '';
  const code = await main(argv, {
    env,
    provider: () => provider,
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      err += chunk;
    },
    ...(overrides.openRunner === undefined ? {} : { openRunner: overrides.openRunner as never }),
  });
  return { code, out, err };
}

const base = ['ask', '--db', dbFile, '--llm', 'http://127.0.0.1:9/v1', '--model', 'm'];

describe('nl2charts ask', () => {
  it('answers a question and prints the JSON payload', async () => {
    const result = await run([...base, '--question', 'How many orders?'], scripted());
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.out) as Record<string, unknown>;
    expect(payload['sql']).toBe('SELECT count(*) AS n FROM orders');
    expect(payload['rows']).toEqual([{ n: 3 }]);
    expect(payload['turnIndex']).toBeUndefined();
    expect(listSessions(join(cache, 'sessions'))).toEqual([]);
  });

  it('appends turns to a session journal and answers a repeated question by rewrite', async () => {
    const provider = scripted();
    const first = await run([...base, '--question', 'How many orders?', '--session', 'demo'], provider);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out)['turnIndex']).toBe(0);
    const file = join(cache, 'sessions', 'demo.jsonl');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);

    const second = await run([...base, '--question', 'same question', '--session', 'demo'], provider);
    expect(second.code).toBe(0);
    const payload = JSON.parse(second.out) as Record<string, unknown>;
    expect(payload['turnIndex']).toBe(1);
    expect(payload['resolvedBy']).toBe('rewrite');
    expect(payload['standaloneQuestion']).toBe('How many orders?');
    expect(payload['promptRecipe']).toBe('assembled');
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2);
    const stored = JSON.parse(readFileSync(file, 'utf8').trim().split('\n')[0] ?? '{}') as ConversationTurn;
    expect(stored.request.language).toBe('sql');
  });

  it('lists and clears session journals', async () => {
    const listed = await run(['ask', '--session']);
    expect(listed.code).toBe(0);
    expect(listed.out.trim().split('\n').sort()).toEqual(['demo']);
    const listedJoined = await run(['ask', '--session=']);
    expect(listedJoined.out.trim()).toBe('demo');

    const cleared = await run(['ask', '--clear-session', 'demo']);
    expect(cleared.code).toBe(0);
    expect(cleared.out).toBe('');
    expect(listSessions(join(cache, 'sessions'))).toEqual([]);
    // Clearing a journal that does not exist is not an error.
    expect((await run(['ask', '--clear-session', 'demo'])).code).toBe(0);
  });

  it('validates the command line before opening the database', async () => {
    expect((await run(['ask', '--db', dbFile, '--llm', 'http://x/v1', '--model', 'm'])).code).toBe(2);
    expect((await run(['ask', '--db', dbFile, '--llm', 'http://x/v1', '--model', 'm', '--question', '  '])).code).toBe(2);
    const noDb = await run(['ask', '--llm', 'http://x/v1', '--model', 'm', '--question', 'q']);
    expect(noDb.code).toBe(2);
    expect(noDb.err).toContain('ask needs --db');
    const noModel = await run(['ask', '--db', dbFile, '--question', 'q']);
    expect(noModel.code).toBe(2);
    expect(noModel.err).toContain('ask needs --llm and --model');
    const noKey = await main(['ask', '--db', dbFile, '--llm', 'http://x/v1', '--model', 'm', '--question', 'q'], {
      env: { NL2CHARTS_CACHE_DIR: cache } as NodeJS.ProcessEnv,
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(noKey).toBe(2);
    const clearMissing = await run(['ask', '--clear-session']);
    expect(clearMissing.code).toBe(2);
    expect(clearMissing.err).toContain('--clear-session needs a session id');
    const clearBad = await run(['ask', '--clear-session', '../escape']);
    expect(clearBad.code).toBe(2);
    expect(clearBad.err).toContain('may only contain');
    const badTarget = await run(['ask', '--db', 'not-a-target', '--llm', 'http://x/v1', '--model', 'm', '--question', 'q']);
    expect(badTarget.code).toBe(2);
    const badRows = await run([...base, '--question', 'q', '--max-rows', '0']);
    expect(badRows.code).toBe(2);
  });

  it('reports an invalid session id from the journal as a tool failure', async () => {
    const result = await run([...base, '--question', 'How many orders?', '--session', '../escape']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('may only contain');
  });

  it('refuses a changed schema scope with the named detail code', async () => {
    const first = await run([...base, '--question', 'How many orders?', '--session', 'scope']);
    expect(first.code).toBe(0);
    seed(true);
    try {
      const second = await run([...base, '--question', 'How many orders?', '--session', 'scope']);
      expect(second.code).toBe(1);
      expect(second.err).toContain('SESSION_SCOPE_CHANGED');
    } finally {
      seed(false);
    }
  });

  it('reports a catalog failure and an engine opening failure without a stack trace', async () => {
    const broken = (): Promise<Runner> =>
      Promise.resolve({
        capabilities: { engine: 'sqlite', dialect: 'sqlite', maxRows: 100 },
        sql: async () => {
          throw new Error('catalog unavailable');
        },
        close: async () => undefined,
      } as unknown as Runner);
    const catalog = await run([...base, '--question', 'q'], scripted(), { openRunner: broken });
    expect(catalog.code).toBe(1);
    expect(catalog.err).toContain('catalog: catalog unavailable');

    const open = await run([...base, '--question', 'q'], scripted(), {
      openRunner: () => Promise.reject(new Error('cannot open')),
    });
    expect(open.code).toBe(1);
    expect(open.err).toContain('cannot open');
  });

  it('keeps the journal contract load/append/clear over files', async () => {
    const directory = join(root, 'journal');
    const store: ConversationStore = createJsonlConversationStore(directory);
    expect(await store.load('s')).toEqual([]);
    const turn: ConversationTurn = {
      index: 0,
      question: 'q',
      standalone: 'q',
      request: { language: 'sql', sql: 'SELECT 1' },
      outcome: { status: 'ok', columns: ['v'], rows: 1 },
      schemaDigest: 'sha256-x',
    };
    await store.append('s', turn);
    await store.append('s', { ...turn, index: 1 });
    expect((await store.load('s')).map((item) => item.index)).toEqual([0, 1]);
    expect(listSessions(directory)).toEqual(['s']);
    await store.clear('s');
    expect(await store.load('s')).toEqual([]);
  });
});
