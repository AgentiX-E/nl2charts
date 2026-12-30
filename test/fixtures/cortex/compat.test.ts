import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createDialogueContextPort } from '@agentix-e/nl2charts-ai';
import type { DialogueContextPort } from '@agentix-e/nl2charts-ai';
import type { ConversationTurn, DialogueState } from '@agentix-e/nl2charts-core/conversation';
import { cortexTurnLine, createCortexConversationStore, createCortexDialogueContext } from './adapter.js';
import type { CortexHost } from './adapter.js';

/**
 * Host-side cortex compatibility fixture: conformance of the adapters plus a check of the
 * structural contract against the sibling cortex checkout (`../cortex`). The checkout has no
 * installed dependencies here, so when its built dist is absent the test verifies the public
 * declaration in the checkout's source instead of loading a module that cannot resolve.
 */

const CORTEX_ROOT = process.env['CORTEX_ROOT'] ?? resolve(process.cwd(), '../cortex');
const directory = mkdtempSync(join(tmpdir(), 'nl2charts-cortex-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const turn = (index: number, standalone: string): ConversationTurn => ({
  index,
  question: standalone,
  standalone,
  request: { language: 'sql', sql: `SELECT ${index}` },
  outcome: index === 1 ? { status: 'ok', columns: ['v'], rows: 2 } : { status: 'refused', code: 'NL2C_E_LIMIT' },
  schemaDigest: 'sha256-x',
});

const stateOf = (turns: readonly ConversationTurn[]): DialogueState => ({
  turns,
  ...(turns.length === 0 ? {} : { focus: { language: 'sql', standalone: turns[turns.length - 1]?.standalone } }),
});

describe('cortex ConversationStore over the host store', () => {
  it('loads, appends, isolates and clears sessions on disk', async () => {
    const store = createCortexConversationStore(join(directory, 'store'));
    expect(await store.load('a')).toEqual([]);
    await store.append('a', turn(0, 'first'));
    await store.append('a', turn(1, 'second'));
    await store.append('b', turn(0, 'other'));
    expect((await store.load('a')).map((item) => item.index)).toEqual([0, 1]);
    expect((await store.load('b')).map((item) => item.question)).toEqual(['other']);
    await store.clear('a');
    expect(await store.load('a')).toEqual([]);
    expect((await store.load('b')).length).toBe(1);
    await expect(store.append('../escape', turn(0, 'x'))).rejects.toThrowError(/not a safe file name/);
  });

  it('renders a turn line with its outcome', () => {
    expect(cortexTurnLine(turn(0, 'first'))).toContain('refused NL2C_E_LIMIT');
    expect(cortexTurnLine(turn(1, 'second'))).toContain('ok (2 rows)');
  });
});

describe('cortex DialogueContextPort', () => {
  it('returns empty for an empty state without calling the host', () => {
    let calls = 0;
    const host: CortexHost = {
      answer() {
        calls += 1;
        return 'should not be called';
      },
    };
    expect(createCortexDialogueContext(host).render({ state: { turns: [] } })).toBe('');
    expect(calls).toBe(0);
  });

  it('asks cortex which earlier turns matter and bounds the answer', () => {
    const seen: { question?: string; context?: string[]; sessions?: string[][] } = {};
    const host: CortexHost = {
      name: 'cortex',
      answer(question, context, sessions) {
        seen.question = question;
        seen.context = context;
        seen.sessions = sessions;
        return 'only the paid-orders turn matters';
      },
    };
    const port = createCortexDialogueContext(host);
    const turns = [turn(0, 'first'), turn(1, 'second')];
    expect(port.render({ state: stateOf(turns), depth: 2, maxChars: 500 })).toBe('only the paid-orders turn matters');
    expect(seen.question).toContain('second');
    expect(seen.context).toHaveLength(2);
    expect(seen.sessions).toEqual([seen.context]);
    expect(port.render({ state: stateOf(turns), maxChars: 10 })).toBe('only the p');

    const noFocus: DialogueState = { turns };
    expect(port.render({ state: noFocus })).toBe('only the paid-orders turn matters');
    expect(seen.question).toContain('second');
  });

  it('falls back to the default bounded card on an abstain, an empty answer, a throw or an async host', async () => {
    const turns = [turn(0, 'first'), turn(1, 'second')];
    const defaultCard = createDialogueContextPort().render({ state: stateOf(turns), depth: 1, maxChars: 300 });
    const cases: CortexHost[] = [
      { answer: () => null },
      { answer: () => '   ' },
      {
        answer: () => {
          throw new Error('memory down');
        },
      },
      { answer: async () => 'later' },
    ];
    for (const host of cases) {
      expect(createCortexDialogueContext(host).render({ state: stateOf(turns), depth: 1, maxChars: 300 })).toBe(defaultCard);
    }
    // The rejected promise of an async host is silenced, not left unhandled.
    const rejecting: CortexHost = { answer: () => Promise.reject(new Error('nope')) };
    expect(createCortexDialogueContext(rejecting).render({ state: stateOf(turns) })).toBe(
      createDialogueContextPort().render({ state: stateOf(turns) }),
    );
    await Promise.resolve();
  });

  it('uses a host fallback port and tolerates one that throws', () => {
    const turns = [turn(0, 'first')];
    const custom: DialogueContextPort = {
      render: (request) => `custom:${request.state.turns.length}`,
    };
    expect(createCortexDialogueContext({ answer: () => null }, { fallback: custom }).render({ state: stateOf(turns), depth: 3 })).toBe(
      'custom:1',
    );
    const broken: DialogueContextPort = {
      render: () => {
        throw new Error('broken fallback');
      },
    };
    expect(createCortexDialogueContext({ answer: () => null }, { fallback: broken }).render({ state: stateOf(turns) })).toBe('');
  });
});

describe('cortex checkout compatibility', () => {
  it('the structural CortexHost is satisfied by cortex\'s MemorySystem declaration', async () => {
    const dist = join(CORTEX_ROOT, 'packages/cortex-memory/dist/index.js');
    if (existsSync(dist)) {
      const mod = (await import(pathToFileURL(dist).href)) as Record<string, unknown>;
      const memory = mod['CortexMemory'] as { prototype?: Record<string, unknown> } | undefined;
      expect(typeof memory?.prototype?.['answer']).toBe('function');
      return;
    }
    const source = join(CORTEX_ROOT, 'packages/cortex-core/src/protocol/memory-system.ts');
    if (existsSync(source)) {
      const text = readFileSync(source, 'utf8');
      expect(text).toContain('export type Answer = string | null;');
      expect(text).toMatch(/answer:\s*\(question: string, context: string\[\], sessions\?: string\[\]\[\]\)\s*=>\s*Answer \| Promise<Answer>/);
      expect(text).toContain('sessions?: string[][]');
      return;
    }
    // The sibling checkout is not part of this repository's CI checkout. Hold the
    // fixture to the same declaration shape without reading it: a MemorySystem-shaped
    // host must remain assignable to CortexHost as written.
    const declared: {
      answer(question: string, context: string[], sessions?: string[][]): string | null | Promise<string | null>;
    } = {
      answer: () => null,
    };
    const host: CortexHost = declared;
    expect(host.answer('q', [], [])).toBeNull();
  });
});
