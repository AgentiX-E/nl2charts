import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_DETAIL_CODES,
  canonicalJson,
  conversationRefusal,
  createMemoryConversationStore,
  dialogueStateOf,
  focusOf,
  schemaDigest,
  semanticModelDigest,
  sha256Hex,
} from '@agentix-e/nl2charts-core/conversation';
import type { ConversationTurn } from '@agentix-e/nl2charts-core/conversation';
import type { MetricQuery } from '@agentix-e/nl2charts-core/semantic';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { salesModel } from '../eval/fixtures/semantic-model.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function turn(index: number, patch: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    index,
    question: `question ${index}`,
    standalone: `standalone ${index}`,
    request: { language: 'sql', sql: `SELECT ${index}` },
    outcome: { status: 'ok', columns: ['value'], rows: 1 },
    schemaDigest: 'sha256-test',
    ...patch,
  };
}

describe('sha256Hex', () => {
  it('matches the published vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('matches node:crypto across padding boundaries and unicode text', () => {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
      const text = 'a'.repeat(length);
      expect(sha256Hex(text), `length ${length}`).toBe(sha256(text));
    }
    expect(sha256Hex('héllo 世界')).toBe(sha256('héllo 世界'));
  });
});

describe('canonicalJson', () => {
  it('is independent of key order and stable for nested values', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ b: [{ y: 1, x: 2 }], a: null })).toBe('{"a":null,"b":[{"x":2,"y":1}]}');
  });

  it('omits undefined properties and keeps array positions', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson([1, undefined, 'x'])).toBe('[1,null,"x"]');
    expect(canonicalJson(undefined)).toBe('null');
  });

  it('renders primitives the way JSON does', () => {
    expect(canonicalJson('x')).toBe('"x"');
    expect(canonicalJson(12.5)).toBe('12.5');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(null)).toBe('null');
  });
});

describe('digests', () => {
  const schema = [
    { table: 'orders', columns: [{ name: 'id', type: 'number' }, { name: 'amount', type: 'number' }] },
    { table: 'customers', columns: [{ name: 'id', type: 'number' }] },
  ];

  it('schemaDigest is content-addressed and ignores prompt decoration', () => {
    const digest = schemaDigest(schema);
    expect(digest).toMatch(/^sha256-[0-9a-f]{64}$/);
    const decorated = [
      { table: 'orders', columns: [{ name: 'id', type: 'number', comment: 'pk' }, { name: 'amount', type: 'number', samples: ['1'] }] },
      { table: 'customers', columns: [{ name: 'id', type: 'number', aliases: ['cid'] }] },
    ];
    expect(schemaDigest(decorated)).toBe(digest);
    expect(schemaDigest([...schema].reverse())).not.toBe(digest);
    expect(
      schemaDigest([
        { table: 'orders', columns: [{ name: 'id', type: 'string' }, { name: 'amount', type: 'number' }] },
        { table: 'customers', columns: [{ name: 'id', type: 'number' }] },
      ]),
    ).not.toBe(digest);
  });

  it('semanticModelDigest follows the model content and not its key order', () => {
    const digest = semanticModelDigest(salesModel);
    expect(digest).toMatch(/^sha256-[0-9a-f]{64}$/);
    const reordered = {
      metrics: salesModel.metrics,
      segments: salesModel.segments,
      dimensions: salesModel.dimensions,
      relationships: salesModel.relationships,
      tables: salesModel.tables.map((table) => ({
        columns: table.columns.map((column) => ({ type: column.type, name: column.name, ...(column.masked === true ? { masked: true } : {}) })),
        name: table.name,
      })),
      name: salesModel.name,
    };
    expect(semanticModelDigest(reordered)).toBe(digest);
    const changed = { ...salesModel, metrics: salesModel.metrics.slice(1) };
    expect(semanticModelDigest(changed)).not.toBe(digest);
  });
});

describe('conversation refusals', () => {
  it('lists the five detail codes inside the closed error set', () => {
    expect([...CONVERSATION_DETAIL_CODES]).toEqual([
      'SESSION_NOT_CONFIGURED',
      'SESSION_SCOPE_CHANGED',
      'AMBIGUOUS_FOLLOWUP',
      'EDIT_NOT_APPLICABLE',
      'UNRESOLVED_FOLLOWUP',
    ]);
  });

  it('builds an NL2C_E_INVALID_INPUT error carrying the detail code and extra details', () => {
    const error = conversationRefusal('AMBIGUOUS_FOLLOWUP', 'two dimensions match', { candidates: ['month', 'quarter'] });
    expect(isNl2ChartsError(error)).toBe(true);
    expect(error.code).toBe('NL2C_E_INVALID_INPUT');
    expect(error.message).toBe('two dimensions match');
    expect(error.details).toEqual({ code: 'AMBIGUOUS_FOLLOWUP', candidates: ['month', 'quarter'] });
    const plain = conversationRefusal('UNRESOLVED_FOLLOWUP', 'not resolvable');
    expect(plain.details).toEqual({ code: 'UNRESOLVED_FOLLOWUP' });
  });
});

describe('createMemoryConversationStore', () => {
  it('loads, appends and clears per session with index validation', async () => {
    const store = createMemoryConversationStore();
    expect(await store.load('s1')).toEqual([]);
    await store.append('s1', turn(0));
    const loaded = await store.load('s1');
    expect(loaded.map((item) => item.index)).toEqual([0]);
    // the loaded array is a copy: mutating it must not rewrite the session
    (loaded as unknown as ConversationTurn[]).push(turn(99));
    expect((await store.load('s1')).length).toBe(1);
    expect(store.size).toBe(1);

    await expect(store.append('s1', turn(2))).rejects.toMatchObject({
      code: 'NL2C_E_INVALID_INPUT',
      details: { code: 'TURN_INDEX_MISMATCH', expected: 1, got: 2 },
    });
    await store.clear('s1');
    expect(await store.load('s1')).toEqual([]);
    expect(store.size).toBe(0);
    await store.clear('s1');
  });

  it('drops the oldest turns beyond the bound and keeps indices stable', async () => {
    const store = createMemoryConversationStore({ maxTurns: 2 });
    await store.append('s', turn(0));
    await store.append('s', turn(1));
    await store.append('s', turn(2));
    const loaded = await store.load('s');
    expect(loaded.map((item) => item.index)).toEqual([1, 2]);
    await store.append('s', turn(3));
    expect((await store.load('s')).map((item) => item.index)).toEqual([2, 3]);
  });

  it('bounds at 20 turns by default', async () => {
    const store = createMemoryConversationStore();
    for (let index = 0; index < 21; index += 1) await store.append('s', turn(index));
    const loaded = await store.load('s');
    expect(loaded.length).toBe(20);
    expect(loaded[0]?.index).toBe(1);
  });

  it('isolates sessions and refuses bad arguments', async () => {
    const store = createMemoryConversationStore();
    await store.append('a', turn(0));
    await store.append('b', turn(0));
    expect(store.size).toBe(2);
    expect((await store.load('a')).length).toBe(1);
    expect((await store.load('b')).length).toBe(1);
    await store.clear('a');
    expect((await store.load('b')).length).toBe(1);

    await expect(store.load('')).rejects.toMatchObject({ details: { code: 'EMPTY_SESSION_ID' } });
    await expect(store.append('', turn(0))).rejects.toMatchObject({ details: { code: 'EMPTY_SESSION_ID' } });
    await expect(store.clear('')).rejects.toMatchObject({ details: { code: 'EMPTY_SESSION_ID' } });
    for (const bound of [0, -1, 1.5]) {
      expect(() => createMemoryConversationStore({ maxTurns: bound })).toThrowError(/positive integer/);
    }
  });
});

describe('focusOf and dialogueStateOf', () => {
  const query: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };

  it('has no focus for an empty session', () => {
    expect(focusOf([])).toBeUndefined();
    const state = dialogueStateOf([]);
    expect(state.turns).toEqual([]);
    expect('focus' in state).toBe(false);
  });

  it('derives the focus of the last resolved turn for every language', () => {
    const semantic = focusOf([
      turn(0),
      turn(1, {
        standalone: 'revenue by region',
        request: { language: 'semantic', query, modelDigest: 'sha256-model' },
        outcome: { status: 'ok', columns: ['region', 'revenue'], rows: 3 },
      }),
    ]);
    expect(semantic).toEqual({
      language: 'semantic',
      standalone: 'revenue by region',
      query,
      columns: ['region', 'revenue'],
      rows: 3,
    });

    const sql = focusOf([turn(0)]);
    expect(sql).toMatchObject({ language: 'sql', statement: 'SELECT 0', columns: ['value'], rows: 1 });
    expect('query' in (sql ?? {})).toBe(false);

    for (const language of ['sparql', 'cypher'] as const) {
      const graph = focusOf([
        turn(0, {
          request: { language, statement: language === 'sparql' ? 'SELECT * WHERE {}' : 'MATCH (n) RETURN n' },
        }),
      ]);
      expect(graph).toMatchObject({ language, statement: language === 'sparql' ? 'SELECT * WHERE {}' : 'MATCH (n) RETURN n' });
    }
  });

  it('keeps the refusal code and no shape when the last turn was refused', () => {
    const focus = focusOf([turn(0, { outcome: { status: 'refused', code: 'UNRESOLVED_FOLLOWUP' } })]);
    expect(focus).toEqual({ language: 'sql', standalone: 'standalone 0', statement: 'SELECT 0', refusedCode: 'UNRESOLVED_FOLLOWUP' });
    expect('columns' in (focus ?? {})).toBe(false);
  });

  it('bounds the state by maxTurns and refuses a bad bound', () => {
    const turns = [turn(0), turn(1), turn(2)];
    const bounded = dialogueStateOf(turns, { maxTurns: 2 });
    expect(bounded.turns.map((item) => item.index)).toEqual([1, 2]);
    expect(bounded.focus?.standalone).toBe('standalone 2');
    expect(dialogueStateOf(turns, { maxTurns: 5 }).turns.length).toBe(3);
    expect(dialogueStateOf(turns).turns.length).toBe(3);
    expect(() => dialogueStateOf(turns, { maxTurns: 0 })).toThrowError(/positive integer/);
  });
});
