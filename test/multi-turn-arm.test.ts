/**
 * The round-465 pre-registered multi-turn arm, exercised without a model call.
 *
 * The scripted provider and the real SQLite oracle drive both arms through the protocol the
 * registration fixed: the frozen dev files are verified by digest and counts, arm B carries the
 * bounded card while arm A's prompt stays byte-identical to an empty card, QEX is judged by the
 * official set rule, IEX is per dialogue, and the verdict applies the pooled +5pp / p<0.05 /
 * non-negative-dataset bar. Nothing here contacts a network.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmRequest, LlmResponse, LlmUsage, SchemaTable } from '@agentix-e/nl2charts-ai';
import {
  BAR_ALPHA,
  BAR_DELTA_PP,
  CARD_OPTIONS,
  DEFAULT_BASELINE,
  DEFAULT_OUT,
  STAGES,
  allTurns,
  buildTurnMessages,
  decideVerdict,
  dialogueTurns,
  digestBytes,
  main,
  parseArgs,
  providerFromEnv,
  runArm,
  runCli,
  schemaForDatabase,
  sliceTurns,
  stageGate,
  summarize,
  turnsForStage,
  verifyDevFile,
  verifyDialogueCounts,
} from '../eval/multi-turn-arm.js';
import type { ArmTurnRecord, DatasetSummary, ExecuteResult, TurnRef } from '../eval/multi-turn-arm.js';
import { artifactFromFiles, readFrozen } from '../eval/multi-turn-ceiling.js';
import type { FrozenArtifact } from '../eval/multi-turn-ceiling.js';
import { ROOT } from '../eval/run.js';

const SPARC_RAW = [
  {
    db_id: 'alpha',
    interaction_utterance: ['How many items?', 'List their names'],
    interaction_query: ['SELECT count(*) FROM items', 'SELECT name FROM items ORDER BY id'],
  },
];
const COSQL_RAW = [
  { database_id: 'alpha', interaction: [{ utterance: 'Count the items', query: 'SELECT count(*) FROM items' }] },
];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'multi-turn-arm-'));
  dirs.push(dir);
  return dir;
}

function rawArtifact(): FrozenArtifact {
  return artifactFromFiles({ bytes: JSON.stringify(SPARC_RAW) }, { bytes: JSON.stringify(COSQL_RAW) });
}

function schemaOf(): readonly SchemaTable[] {
  return [{ table: 'items', columns: [{ name: 'id', type: 'INT' }, { name: 'name', type: 'TEXT' }] }];
}

function sqliteDb(root: string, db: string): void {
  mkdirSync(join(root, db), { recursive: true });
  const file = join(root, db, `${db}.sqlite`);
  const script = [
    'import sqlite3',
    `c = sqlite3.connect(${JSON.stringify(file)})`,
    "c.execute('CREATE TABLE items(id INTEGER, name TEXT)')",
    "c.execute(\"INSERT INTO items VALUES (1, 'a'), (2, 'b')\")",
    'c.commit()',
    'c.close()',
  ].join('\n');
  execFileSync('python3', ['-c', script]);
}

function writeCache(dir: string, sparcBytes: string, cosqlBytes: string, withDatabases = true): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'sparc-dev.json'), sparcBytes);
  writeFileSync(join(dir, 'cosql-dev.json'), cosqlBytes);
  if (withDatabases) sqliteDb(join(dir, 'spider', 'database'), 'alpha');
}

function echoProvider(
  handler: (request: LlmRequest) => { text: string; usage?: LlmUsage } | undefined,
  model = 'deepseek-chat',
): { id: string; model: string; requests: LlmRequest[]; complete: (request: LlmRequest) => Promise<LlmResponse> } {
  const requests: LlmRequest[] = [];
  return {
    id: 'scripted',
    model,
    requests,
    complete: async (request) => {
      requests.push(request);
      const reply = handler(request) ?? { text: '' };
      return {
        text: reply.text,
        model,
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      };
    },
  };
}

function userContent(request: { messages: LlmRequest['messages'] }): string {
  return request.messages
    .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
    .join('\n');
}

describe('digest, frozen files and dialogue parsing', () => {
  it('hashes bytes and refuses a dev file whose digest differs from the frozen artifact', () => {
    const artifact = rawArtifact();
    const bytes = Buffer.from(JSON.stringify(SPARC_RAW));
    expect(digestBytes(bytes)).toBe(artifact.datasets.sparc.sha256);
    expect(digestBytes(JSON.stringify(SPARC_RAW))).toBe(artifact.datasets.sparc.sha256);
    expect(() => verifyDevFile('sparc', bytes, artifact)).not.toThrow();
    expect(() => verifyDevFile('sparc', `${bytes} `, artifact)).toThrow(/sparc dev file has sha256/);
    expect(() => verifyDevFile('cosql', bytes, artifact)).toThrow(/cosql dev file has sha256/);
  });

  it('parses SParC and CoSQL dialogues into utterances and gold statements', () => {
    expect(dialogueTurns('sparc', SPARC_RAW)).toEqual([
      {
        db: 'alpha',
        turns: [
          { utterance: 'How many items?', gold: 'SELECT count(*) FROM items' },
          { utterance: 'List their names', gold: 'SELECT name FROM items ORDER BY id' },
        ],
      },
    ]);
    expect(dialogueTurns('cosql', COSQL_RAW)).toEqual([
      { db: 'alpha', turns: [{ utterance: 'Count the items', gold: 'SELECT count(*) FROM items' }] },
    ]);
  });

  it('refuses every malformed SParC dialogue shape', () => {
    expect(() => dialogueTurns('sparc', {})).toThrow(/must be a JSON array/);
    expect(() => dialogueTurns('sparc', [null])).toThrow(/dialogue 0 must be an object/);
    expect(() => dialogueTurns('sparc', ['x'])).toThrow(/dialogue 0 must be an object/);
    expect(() => dialogueTurns('sparc', [{ interaction_utterance: ['a'], interaction_query: ['b'] }])).toThrow(
      /dialogue 0 db_id must be a string/,
    );
    expect(() => dialogueTurns('sparc', [{ db_id: 'a' }])).toThrow(/needs interaction_utterance and interaction_query arrays/);
    expect(() => dialogueTurns('sparc', [{ db_id: 'a', interaction_utterance: ['u'] }])).toThrow(
      /needs interaction_utterance and interaction_query arrays/,
    );
    expect(() => dialogueTurns('sparc', [{ db_id: 'a', interaction_utterance: ['u'], interaction_query: [] }])).toThrow(
      /has 1 utterances and 0 queries/,
    );
    expect(() => dialogueTurns('sparc', [{ db_id: 'a', interaction_utterance: [], interaction_query: [] }])).toThrow(
      /has 0 utterances and 0 queries/,
    );
    expect(() => dialogueTurns('sparc', [{ db_id: 'a', interaction_utterance: [1], interaction_query: ['q'] }])).toThrow(
      /turn 0 utterance must be a string/,
    );
    expect(() => dialogueTurns('sparc', [{ db_id: 'a', interaction_utterance: ['u'], interaction_query: [1] }])).toThrow(
      /turn 0 query must be a string/,
    );
  });

  it('refuses every malformed CoSQL dialogue shape', () => {
    expect(() => dialogueTurns('cosql', 'nope')).toThrow(/must be a JSON array/);
    expect(() => dialogueTurns('cosql', [7])).toThrow(/dialogue 0 must be an object/);
    expect(() => dialogueTurns('cosql', [{ interaction: [] }])).toThrow(/database_id must be a string/);
    expect(() => dialogueTurns('cosql', [{ database_id: 'a' }])).toThrow(/needs a non-empty interaction array/);
    expect(() => dialogueTurns('cosql', [{ database_id: 'a', interaction: [] }])).toThrow(/needs a non-empty interaction array/);
    expect(() => dialogueTurns('cosql', [{ database_id: 'a', interaction: [null] }])).toThrow(/turn 0 must be an object/);
    expect(() => dialogueTurns('cosql', [{ database_id: 'a', interaction: [{ utterance: 1, query: 'q' }] }])).toThrow(
      /turn 0 utterance must be a string/,
    );
    expect(() => dialogueTurns('cosql', [{ database_id: 'a', interaction: [{ utterance: 'u', query: null }] }])).toThrow(
      /turn 0 query must be a string/,
    );
  });

  it('verifies per-dialogue counts and refuses any disagreement with the artifact', () => {
    const artifact = rawArtifact();
    const sparc = dialogueTurns('sparc', SPARC_RAW);
    const cosql = dialogueTurns('cosql', COSQL_RAW);
    expect(() => verifyDialogueCounts('sparc', sparc, artifact)).not.toThrow();
    expect(() => verifyDialogueCounts('cosql', cosql, artifact)).not.toThrow();

    expect(() => verifyDialogueCounts('sparc', [], artifact)).toThrow(/0 dialogues parsed, the frozen artifact pins 1/);

    const wrongTurns = structuredClone(artifact) as FrozenArtifact;
    (wrongTurns.datasets.sparc as unknown as { dialogueTurns: number[] }).dialogueTurns = [5];
    expect(() => verifyDialogueCounts('sparc', sparc, wrongTurns)).toThrow(/has 2 turns, the frozen artifact pins 5/);

    const wrongDependent = structuredClone(artifact) as FrozenArtifact;
    (wrongDependent.datasets.sparc as unknown as { dialogueDependent: number[] }).dialogueDependent = [2];
    expect(() => verifyDialogueCounts('sparc', sparc, wrongDependent)).toThrow(/has 1 context-dependent turns, the frozen artifact pins 2/);
  });
});

describe('turns, slice and stage selection', () => {
  it('lists every turn with the closed context-dependence flag', () => {
    const sparc = dialogueTurns('sparc', SPARC_RAW);
    const turns = allTurns('sparc', sparc);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ dataset: 'sparc', dialogue: 0, turn: 0, db: 'alpha', contextDependent: false });
    expect(turns[1]).toMatchObject({ turn: 1, contextDependent: true });
    expect(turns[1]?.gold).toBe('SELECT name FROM items ORDER BY id');
  });

  it('slices whole dialogues and refuses a slice whose artifact disagrees', () => {
    const artifact = rawArtifact();
    const sparc = dialogueTurns('sparc', SPARC_RAW);
    const slice = sliceTurns('sparc', sparc, artifact);
    expect(slice.map((turn) => turn.turn)).toEqual([0, 1]);
    expect(slice).toHaveLength(artifact.datasets.sparc.turns);

    const missing: FrozenArtifact = {
      ...artifact,
      datasets: {
        ...artifact.datasets,
        sparc: { ...artifact.datasets.sparc, dialogueTurns: [1, 1], dialogueDependent: [0, 0], turns: 2, dialogues: 2 },
      },
    };
    expect(() => sliceTurns('sparc', sparc, missing)).toThrow(/named by the slice is missing from the dev file/);

    const wrongTotal: FrozenArtifact = {
      ...artifact,
      datasets: {
        ...artifact.datasets,
        sparc: { ...artifact.datasets.sparc, dialogueTurns: [3], dialogueDependent: [1], turns: 3, contextDependent: 1 },
      },
    };
    expect(() => sliceTurns('sparc', sparc, wrongTotal)).toThrow(/slice holds 2 turns, the frozen artifact says 3/);
  });

  it('selects the seeded slice or one full dataset and refuses a frozen total mismatch', () => {
    const artifact = rawArtifact();
    const sparc = dialogueTurns('sparc', SPARC_RAW);
    const cosql = dialogueTurns('cosql', COSQL_RAW);
    expect(turnsForStage('slice', sparc, cosql, artifact)).toHaveLength(3);
    expect(turnsForStage('sparc-full', sparc, cosql, artifact).map((turn) => turn.dataset)).toEqual(['sparc', 'sparc']);
    expect(turnsForStage('cosql-full', sparc, cosql, artifact).map((turn) => turn.dataset)).toEqual(['cosql']);

    const wrong: FrozenArtifact = {
      ...artifact,
      datasets: { ...artifact.datasets, cosql: { ...artifact.datasets.cosql, turns: 9 } },
    };
    expect(() => turnsForStage('cosql-full', sparc, cosql, wrong)).toThrow(/cosql holds 1 turns, the frozen artifact pins 9/);
  });
});

describe('prompt identity and schema reading', () => {
  it('keeps arm A byte-identical to arm B with an empty card and adds text for a card', () => {
    const schema = schemaOf();
    const plain = buildTurnMessages('How many items?', schema);
    expect(plain).toHaveLength(2);
    expect(JSON.stringify(buildTurnMessages('How many items?', schema, '   '))).toBe(JSON.stringify(plain));
    expect(JSON.stringify(buildTurnMessages('How many items?', schema, '\n'))).toBe(JSON.stringify(plain));
    const card = buildTurnMessages('How many items?', schema, '- turn 1: prior -> sql [columns=[n] rows=2]');
    expect(JSON.stringify(card)).not.toBe(JSON.stringify(plain));
    expect(userContent({ messages: card })).toContain('- turn 1: prior');
    expect(userContent({ messages: card })).toContain('How many items?');
  });

  it('reads tables and columns from SQLite, defaulting an empty declared type to ANY', async () => {
    const run = vi.fn(async (_db: string, sql: string) => {
      if (sql.startsWith('SELECT name FROM sqlite_master')) {
        return { ok: true, columns: ['name'], rows: [['items'], ['select odd']], error: undefined, ms: 1 };
      }
      const table = sql.includes('"items"') ? 'items' : 'select odd';
      return {
        ok: true,
        columns: ['cid', 'name', 'type'],
        rows: table === 'items' ? [[0, 'id', 'INTEGER'], [1, 'name', '']] : [[0, 'x"y', ' TEX T ']],
        error: undefined,
        ms: 1,
      };
    });
    const schema = await schemaForDatabase({ run } as never, 'alpha');
    expect(schema).toEqual([
      { table: 'items', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'ANY' }] },
      { table: 'select odd', columns: [{ name: 'x"y', type: 'TEX T' }] },
    ]);
    expect(run).toHaveBeenCalledWith('alpha', 'PRAGMA table_info("items")');
    expect(run).toHaveBeenCalledWith('alpha', 'PRAGMA table_info("select odd")');

    await expect(
      schemaForDatabase({ run: async () => ({ ok: false, columns: [], rows: [], ms: 1 }) } as never, 'alpha'),
    ).rejects.toThrow(/schema listing failed for alpha: unknown error/);
    await expect(
      schemaForDatabase(
        {
          run: async () => ({ ok: false, columns: [], rows: [], error: 'no such db', ms: 1 }),
        } as never,
        'alpha',
      ),
    ).rejects.toThrow(/schema listing failed for alpha: no such db/);
    await expect(
      schemaForDatabase({ run: async () => ({ ok: true, columns: ['name'], rows: [[1]], ms: 1 }) } as never, 'alpha'),
    ).rejects.toThrow(/returned a non-string table name/);
    await expect(
      schemaForDatabase(
        {
          run: async (_db: string, sql: string) =>
            sql.startsWith('SELECT')
              ? { ok: true, columns: ['name'], rows: [['items']], ms: 1 }
              : { ok: false, columns: [], rows: [], ms: 1 },
        } as never,
        'alpha',
      ),
    ).rejects.toThrow(/table info failed for alpha\.items: unknown error/);
    await expect(
      schemaForDatabase(
        {
          run: async (_db: string, sql: string) =>
            sql.startsWith('SELECT')
              ? { ok: true, columns: ['name'], rows: [['items']], ms: 1 }
              : { ok: false, columns: [], rows: [], error: 'busy', ms: 1 },
        } as never,
        'alpha',
      ),
    ).rejects.toThrow(/table info failed for alpha\.items: busy/);
    await expect(
      schemaForDatabase(
        {
          run: async (_db: string, sql: string) =>
            sql.startsWith('SELECT')
              ? { ok: true, columns: ['name'], rows: [['items']], ms: 1 }
              : { ok: true, columns: ['cid', 'name', 'type'], rows: [[0, 1, 'TEXT']], ms: 1 },
        } as never,
        'alpha',
      ),
    ).rejects.toThrow(/returned a non-string column name/);
  });
});

describe('stage gate', () => {
  it('admits the slice and a conditional full stage inside the cap, and refuses overspend', () => {
    const artifact = rawArtifact();
    const slice = stageGate(artifact, 'slice');
    expect(slice).toMatchObject({ stage: 'slice', turns: 3, capCny: 1, spentCny: 0, allowed: true });
    expect(slice.reason).toBeUndefined();
    const sparc = stageGate(artifact, 'sparc-full');
    expect(sparc).toMatchObject({ stage: 'sparc-full', turns: 2, capCny: 10, allowed: true });
    const cosql = stageGate(artifact, 'cosql-full');
    expect(cosql).toMatchObject({ stage: 'cosql-full', turns: 1, allowed: true });

    const refused = stageGate(artifact, 'slice', 100);
    expect(refused.allowed).toBe(false);
    expect(refused.reason).toMatch(/exceeds the ¥1\.00 cap/);
    expect(stageGate(artifact, 'slice', -1).allowed).toBe(false);
    expect(stageGate(artifact, 'slice', Number.NaN).allowed).toBe(false);
    expect(stageGate(artifact, 'sparc-full', 9.99).allowed).toBe(false);
    expect(stageGate(artifact, 'sparc-full', 9.99).reason).toMatch(/exceeds the ¥10\.00 cap/);
  });
});

describe('summarize and decideVerdict', () => {
  function record(over: Partial<ArmTurnRecord> & { dataset: 'sparc' | 'cosql'; dialogue: number; turn: number }): ArmTurnRecord {
    return {
      db: 'alpha',
      utterance: 'q',
      gold: 'SELECT 1',
      contextDependent: false,
      judged: true,
      a: { sql: 'SELECT 1', ok: false, reason: 'values' },
      b: { sql: 'SELECT 1', ok: false, reason: 'values', card: '' },
      ...over,
    };
  }

  it('computes QEX, IEX, discordant pairs and McNemar from the case list', () => {
    const records: ArmTurnRecord[] = [
      record({ dataset: 'sparc', dialogue: 0, turn: 0, a: { sql: 's', ok: true, reason: 'match' }, b: { sql: 's', ok: true, reason: 'match', card: '' } }),
      record({ dataset: 'sparc', dialogue: 0, turn: 1, a: { sql: 's', ok: true, reason: 'match' }, b: { sql: 's', ok: false, reason: 'values', card: '' } }),
      record({ dataset: 'sparc', dialogue: 1, turn: 0, a: { sql: 's', ok: false, reason: 'values' }, b: { sql: 's', ok: true, reason: 'match', card: '' } }),
      record({ dataset: 'cosql', dialogue: 2, turn: 0, a: { sql: 's', ok: false, reason: 'sql-error' }, b: { sql: 's', ok: false, reason: 'no-sql', card: '' } }),
      record({ dataset: 'cosql', dialogue: 3, turn: 0, judged: false, a: { sql: undefined, ok: false, reason: 'unjudged' }, b: { sql: undefined, ok: false, reason: 'unjudged', card: '' } }),
    ];
    const pooled = summarize('pooled', records);
    expect(pooled).toMatchObject({
      turns: 5,
      judged: 4,
      unjudged: 1,
      aCorrect: 2,
      bCorrect: 2,
      onlyA: 1,
      onlyB: 1,
      bothCorrect: 1,
      bothWrong: 1,
      deltaPp: 0,
      dialogues: 3,
      aIex: 1,
      bIex: 1,
    });
    expect(pooled.aQexPct).toBe(50);
    expect(pooled.bQexPct).toBe(50);
    expect(pooled.p).toBe(1);

    const sparc = summarize('sparc', records.filter((item) => item.dataset === 'sparc'));
    expect(sparc).toMatchObject({ turns: 3, judged: 3, aCorrect: 2, bCorrect: 2, onlyA: 1, onlyB: 1, dialogues: 2 });
    const empty = summarize('cosql', [record({ dataset: 'cosql', dialogue: 9, turn: 0, judged: false })]);
    expect(empty).toMatchObject({ turns: 1, judged: 0, unjudged: 1, aQexPct: 0, bQexPct: 0, deltaPp: 0, dialogues: 0 });
    expect(empty.p).toBe(1);

    const allRight = summarize('pooled', [
      record({ dataset: 'sparc', dialogue: 0, turn: 0, a: { sql: 's', ok: true, reason: 'match' }, b: { sql: 's', ok: true, reason: 'match', card: '' } }),
      record({ dataset: 'sparc', dialogue: 1, turn: 0, a: { sql: 's', ok: true, reason: 'match' }, b: { sql: 's', ok: true, reason: 'match', card: '' } }),
    ]);
    expect(allRight.aIex).toBe(2);
    expect(allRight.bIex).toBe(2);
  });

  function summary(over: Partial<DatasetSummary>): DatasetSummary {
    return {
      dataset: 'pooled',
      turns: 60,
      judged: 60,
      unjudged: 0,
      aCorrect: 30,
      bCorrect: 36,
      aQexPct: 50,
      bQexPct: 60,
      deltaPp: 10,
      onlyA: 0,
      onlyB: 6,
      bothCorrect: 30,
      bothWrong: 24,
      p: 0.03125,
      dialogues: 60,
      aIex: 20,
      bIex: 26,
      ...over,
    };
  }

  it('applies the registered bar and names every failed condition', () => {
    const sparc = summary({ dataset: 'sparc', deltaPp: 10 });
    const cosql = summary({ dataset: 'cosql', deltaPp: 10 });
    expect(decideVerdict(summary({}), [sparc, cosql])).toEqual({ verdict: 'supported', reasons: [] });

    const delta = decideVerdict(summary({ deltaPp: 4.9 }), [sparc, cosql]);
    expect(delta.verdict).toBe('not-supported');
    expect(delta.reasons).toEqual([`pooled delta 4.9pp is below +${String(BAR_DELTA_PP)}pp`]);

    const p = decideVerdict(summary({ p: BAR_ALPHA }), [sparc, cosql]);
    expect(p.verdict).toBe('not-supported');
    expect(p.reasons).toEqual([`pooled exact McNemar p=${String(BAR_ALPHA)} is not below ${String(BAR_ALPHA)}`]);

    const negative = decideVerdict(summary({}), [sparc, summary({ dataset: 'cosql', deltaPp: -1 })]);
    expect(negative.verdict).toBe('not-supported');
    expect(negative.reasons).toEqual(['cosql delta -1pp is negative']);

    const emptyDataset = decideVerdict(summary({}), [sparc, summary({ dataset: 'cosql', judged: 0, deltaPp: -50 })]);
    expect(emptyDataset.verdict).toBe('supported');

    const all = decideVerdict(summary({ deltaPp: 0, p: 1 }), [summary({ dataset: 'sparc', deltaPp: -2 })]);
    expect(all.reasons).toHaveLength(3);
  });
});

describe('runArm with a scripted provider and a real execution oracle', () => {
  const schema = schemaOf();
  const schemaMap = new Map<string, readonly SchemaTable[]>([['alpha', schema]]);

  function turns(): readonly TurnRef[] {
    return [
      { dataset: 'sparc', dialogue: 0, turn: 0, db: 'alpha', utterance: 'How many items?', gold: 'SELECT count(*) FROM items', contextDependent: false },
      { dataset: 'sparc', dialogue: 0, turn: 1, db: 'alpha', utterance: 'List their names', gold: 'SELECT name FROM items ORDER BY id', contextDependent: true },
      { dataset: 'cosql', dialogue: 4, turn: 0, db: 'alpha', utterance: 'Bad reply', gold: 'SELECT count(*) FROM items', contextDependent: false },
      { dataset: 'cosql', dialogue: 4, turn: 1, db: 'alpha', utterance: 'Broken query', gold: 'SELECT count(*) FROM items', contextDependent: false },
      { dataset: 'cosql', dialogue: 5, turn: 0, db: 'alpha', utterance: 'Unjudged gold', gold: 'GOLD_FAIL', contextDependent: false },
    ];
  }

  function executor(): (db: string, sql: string) => Promise<ExecuteResult> {
    return async (_db, sql) => {
      if (sql === 'GOLD_FAIL') return { ok: false, error: 'gold failed' };
      if (sql === 'SELECT count(*) FROM items') return { ok: true, columns: ['count'], rows: [[2]] };
      if (sql === 'SELECT name FROM items ORDER BY id') return { ok: true, columns: ['name'], rows: [['a'], ['b']] };
      if (sql === 'SELECT id FROM items') return { ok: true, columns: ['id'], rows: [[1], [2]] };
      return { ok: false, error: 'syntax error near broken' };
    };
  }

  it('runs both arms, builds the card from arm B, and scores QEX/IEX, tokens and cost', async () => {
    const provider = echoProvider((request) => {
      const content = userContent(request);
      if (content.includes('Bad reply')) return { text: 'I cannot answer that', usage: { promptTokens: 10, completionTokens: 2 } };
      if (content.includes('Broken query')) return { text: 'SELECT nope FROM missing', usage: { promptTokens: 12, completionTokens: 3, cachedPromptTokens: 4 } };
      if (content.includes('Unjudged gold')) return { text: 'SELECT count(*) FROM items' };
      if (content.includes('List their names')) {
        return content.includes('turn 1:')
          ? { text: 'SELECT name FROM items ORDER BY id', usage: { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 30 } }
          : { text: 'SELECT id FROM items', usage: { promptTokens: 90, completionTokens: 8, cachedPromptTokens: 20 } };
      }
      return { text: 'SELECT count(*) FROM items', usage: { promptTokens: 50, completionTokens: 5 } };
    });
    const lines: string[] = [];
    const report = await runArm({
      stage: 'slice',
      model: 'deepseek-chat',
      provider,
      turns: turns(),
      schemas: schemaMap,
      execute: executor(),
      gate: { ...stageGate(rawArtifact(), 'slice'), turns: 5 },
      concurrency: 1,
      log: (line) => lines.push(line),
      now: () => '2026-12-30T00:00:00.000Z',
    });

    expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(report.protocol).toEqual({
      arms: 'A stateless vs B bounded dialogue card, same assembled SQL recipe, one call per turn, temperature 0',
      card: { maxTurns: CARD_OPTIONS.maxTurns, maxChars: CARD_OPTIONS.maxChars },
      barDeltaPp: BAR_DELTA_PP,
      barAlpha: BAR_ALPHA,
      temperature: 0,
    });
    expect(report.cases.map((item) => `${item.dataset}:${String(item.dialogue)}:${String(item.turn)}`)).toEqual([
      'cosql:4:0',
      'cosql:4:1',
      'cosql:5:0',
      'sparc:0:0',
      'sparc:0:1',
    ]);
    const caseByKey = new Map(report.cases.map((item) => [`${item.dataset}:${String(item.dialogue)}:${String(item.turn)}`, item]));
    expect(caseByKey.get('cosql:4:0')?.a).toMatchObject({ ok: false, reason: 'no-sql' });
    expect(caseByKey.get('cosql:4:0')?.b).toMatchObject({ ok: false, reason: 'no-sql', card: '' });
    expect(caseByKey.get('cosql:4:1')?.a).toMatchObject({ ok: false, reason: 'sql-error', error: 'syntax error near broken' });
    expect(caseByKey.get('cosql:5:0')).toMatchObject({ judged: false });
    expect(caseByKey.get('cosql:5:0')?.a).toMatchObject({ ok: false, reason: 'unjudged' });
    expect(caseByKey.get('cosql:5:0')?.b).toMatchObject({ ok: false, reason: 'unjudged' });
    expect(caseByKey.get('sparc:0:0')?.a.ok).toBe(true);
    expect(caseByKey.get('sparc:0:1')?.a).toMatchObject({ ok: false, reason: 'values' });
    expect(caseByKey.get('sparc:0:1')?.b.ok).toBe(true);
    expect(caseByKey.get('sparc:0:1')?.b.card).toContain('turn 1: How many items?');
    expect(caseByKey.get('sparc:0:0')?.b.card).toBe('');

    expect(report.pooled).toMatchObject({
      turns: 5,
      judged: 4,
      unjudged: 1,
      aCorrect: 1,
      bCorrect: 2,
      onlyB: 1,
      deltaPp: 25,
      dialogues: 2,
      aIex: 0,
      bIex: 1,
    });
    expect(report.datasets.sparc).toMatchObject({ turns: 2, judged: 2, aCorrect: 1, bCorrect: 2, dialogues: 1, bIex: 1 });
    expect(report.datasets.cosql).toMatchObject({ turns: 3, judged: 2, aCorrect: 0, bCorrect: 0, dialogues: 1 });
    expect(report.verdict).toBe('not-supported');
    expect(report.reasons.some((reason) => reason.includes('McNemar'))).toBe(true);
    expect(report.tokens.A).toEqual({ promptTokens: 162, completionTokens: 18, cachedPromptTokens: 24 });
    expect(report.tokens.B.promptTokens).toBeGreaterThan(report.tokens.A.promptTokens);
    expect(report.cost.aCny).not.toBeNull();
    expect(report.cost.bCny).not.toBeNull();
    expect(report.cost.totalCny).toBeCloseTo((report.cost.aCny ?? 0) + (report.cost.bCny ?? 0), 3);
    expect(report.cost.spentCny).toBe(0);
    expect(report.cost.cumulativeCny).toBe(report.cost.totalCny);
    expect(lines).toHaveLength(3);
    expect(lines.some((line) => line.includes('dialogue sparc:0'))).toBe(true);
    expect(lines.some((line) => line.includes('dialogue cosql:4'))).toBe(true);
    expect(provider.requests).toHaveLength(10);
    expect(provider.requests[0]?.temperature).toBe(0);
    expect(provider.requests[0]?.purpose).toBe('generate');
    expect(userContent(provider.requests[2] as LlmRequest)).not.toContain('turn 1:');
    expect(userContent(provider.requests[3] as LlmRequest)).toContain('turn 1:');
  });

  it('uses the default clock and omits cost when the model has no price', async () => {
    const provider = echoProvider(() => ({ text: 'SELECT count(*) FROM items' }), 'unpriced-model');
    const report = await runArm({
      stage: 'slice',
      model: 'unpriced-model',
      provider,
      turns: [turns()[0] as TurnRef],
      schemas: schemaMap,
      execute: executor(),
      gate: stageGate(rawArtifact(), 'slice'),
      concurrency: 1,
    });
    expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(report.cost).toMatchObject({ aCny: null, bCny: null, totalCny: null, cumulativeCny: null });
    expect(report.tokens.A).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    expect(report.verdict).toBe('not-supported');
    expect(report.cases[0]?.judged).toBe(true);
  });

  it('refuses a turn whose database has no loaded schema', async () => {
    await expect(
      runArm({
        stage: 'slice',
        model: 'deepseek-chat',
        provider: echoProvider(() => ({ text: 'SELECT 1' })),
        turns: [turns()[0] as TurnRef],
        schemas: new Map(),
        execute: executor(),
        gate: stageGate(rawArtifact(), 'slice'),
      }),
    ).rejects.toThrow(/no schema loaded for database alpha/);
  });
});

describe('parseArgs and providerFromEnv', () => {
  it('parses every flag and refuses unknown or malformed arguments', () => {
    expect(parseArgs(['--stage', 'slice'])).toEqual({
      stage: 'slice',
      spentCny: 0,
      sliceCleared: false,
      baseline: DEFAULT_BASELINE,
      out: DEFAULT_OUT,
      concurrency: 4,
    });
    expect(
      parseArgs([
        '--stage', 'sparc-full',
        '--spent', '2.5',
        '--slice-cleared',
        '--baseline', 'b.json',
        '--out', 'o.json',
        '--cache', 'c',
        '--concurrency', '8',
      ]),
    ).toEqual({
      stage: 'sparc-full',
      spentCny: 2.5,
      sliceCleared: true,
      baseline: 'b.json',
      out: 'o.json',
      cache: 'c',
      concurrency: 8,
    });
    expect(STAGES).toEqual(['slice', 'sparc-full', 'cosql-full']);
    expect(() => parseArgs([])).toThrow(/--stage is required/);
    expect(() => parseArgs(['--stage', 'nope'])).toThrow(/--stage must be one of/);
    expect(() => parseArgs(['--stage'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--stage', '--spent', '1'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--stage', 'slice', '--spent', '-1'])).toThrow(/non-negative number/);
    expect(() => parseArgs(['--stage', 'slice', '--spent', 'x'])).toThrow(/non-negative number/);
    expect(() => parseArgs(['--stage', 'slice', '--concurrency', '0'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--stage', 'slice', '--concurrency', '1.5'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--stage', 'slice', '--wat'])).toThrow(/unrecognized argument: --wat/);
    expect(() => parseArgs(['--stage', 'slice', '--out'])).toThrow(/needs a value/);
  });

  it('builds the provider from the environment and refuses a missing key', () => {
    expect(() => providerFromEnv({})).toThrow(/no key\. Set LLM_API_KEY/);
    expect(() => providerFromEnv({ LLM_API_KEY: '' })).toThrow(/no key/);
    const direct = providerFromEnv({ LLM_API_KEY: 'k' });
    expect(direct.id).toBe('http');
    expect(direct.model).toBe('deepseek-chat');
    const fallback = providerFromEnv({ DEEPSEEK_API_KEY: 'k' });
    expect(fallback.model).toBe('deepseek-chat');
    const custom = providerFromEnv(
      { LLM_API_KEY: 'k', LLM_MODEL: 'custom-model', LLM_BASE_URL: 'http://127.0.0.1:1/v1' },
      (async () => {
        throw new Error('not called');
      }) as unknown as typeof fetch,
    );
    expect(custom.model).toBe('custom-model');
  });
});

describe('main and runCli', () => {
  function fixture(): {
    dir: string;
    baseline: string;
    cache: string;
    out: string;
    sparcBytes: string;
    cosqlBytes: string;
  } {
    const dir = workspace();
    const artifact = rawArtifact();
    const baseline = join(dir, 'baseline.json');
    writeFileSync(baseline, JSON.stringify(artifact, null, 2));
    const sparcBytes = JSON.stringify(SPARC_RAW);
    const cosqlBytes = JSON.stringify(COSQL_RAW);
    const cache = join(dir, 'cache');
    writeCache(cache, sparcBytes, cosqlBytes);
    return { dir, baseline, cache, out: join(dir, 'out', 'arm.json'), sparcBytes, cosqlBytes };
  }

  function fullProvider(): ReturnType<typeof echoProvider> {
    return echoProvider((request) => {
      const content = userContent(request);
      if (content.includes('List their names')) return { text: 'SELECT name FROM items ORDER BY id', usage: { promptTokens: 20, completionTokens: 4 } };
      return { text: 'SELECT count(*) FROM items', usage: { promptTokens: 15, completionTokens: 2, cachedPromptTokens: 5 } };
    });
  }

  it('runs the slice end to end on a frozen fixture, writes the report, and exits 0', async () => {
    const { baseline, cache, out } = fixture();
    const lines: string[] = [];
    const code = await main(
      ['--stage', 'slice', '--baseline', baseline, '--cache', cache, '--out', out, '--spent', '0', '--concurrency', '1'],
      { provider: fullProvider(), log: (line) => lines.push(line), now: () => '2026-12-30T01:02:03.000Z' },
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      stage: string;
      verdict: string;
      pooled: { turns: number; judged: number; aCorrect: number; bCorrect: number };
      cost: { totalCny: number | null; cumulativeCny: number | null };
      gate: { allowed: boolean };
      cases: unknown[];
    };
    expect(report.stage).toBe('slice');
    expect(report.gate.allowed).toBe(true);
    expect(report.pooled).toMatchObject({ turns: 3, judged: 3, aCorrect: 3, bCorrect: 3 });
    expect(report.verdict).toBe('not-supported');
    expect(report.cases).toHaveLength(3);
    expect(report.cost.totalCny).not.toBeNull();
    expect(lines[0]).toContain('stage slice, 3 turn(s), 1 database(s), deepseek-chat');
    expect(lines.some((line) => line.includes('delta 0pp'))).toBe(true);
    expect(lines.some((line) => line.includes('wrote '))).toBe(true);
  });

  it('accepts dependency-supplied paths and the default clock and logger', async () => {
    const { dir, baseline, cache } = fixture();
    const otherOut = join(dir, 'other.json');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await main(['--stage', 'slice'], {
      provider: fullProvider(),
      baseline,
      cacheDir: cache,
      out: otherOut,
      env: {},
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(otherOut, 'utf8'))).toMatchObject({ stage: 'slice' });
    expect(log).toHaveBeenCalled();
  });

  it('refuses a full stage without --slice-cleared, and a stage over its cap', async () => {
    const { baseline, cache, out } = fixture();
    const lines: string[] = [];
    const refused = await main(['--stage', 'sparc-full', '--baseline', baseline, '--cache', cache, '--out', out], {
      provider: fullProvider(),
      log: (line) => lines.push(line),
    });
    expect(refused).toBe(4);
    expect(lines[0]).toMatch(/REFUSED: stage sparc-full requires --slice-cleared/);

    const overCap = await main(['--stage', 'slice', '--spent', '100', '--baseline', baseline, '--cache', cache, '--out', out], {
      provider: fullProvider(),
      log: (line) => lines.push(line),
    });
    expect(overCap).toBe(4);
    expect(lines.at(-1)).toMatch(/REFUSED: slice stage spent 100 \+ safety projection/);

    const cleared = await main(
      ['--stage', 'sparc-full', '--slice-cleared', '--baseline', baseline, '--cache', cache, '--out', out],
      { provider: fullProvider(), log: (line) => lines.push(line) },
    );
    expect(cleared).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ stage: 'sparc-full' });
  });

  it('refuses missing or tampered dev files and a mismatched dialogue count', async () => {
    const { dir, baseline, out } = fixture();
    const emptyCache = join(dir, 'empty-cache');
    mkdirSync(emptyCache, { recursive: true });
    await expect(
      main(['--stage', 'slice', '--baseline', baseline, '--cache', emptyCache, '--out', out], { provider: fullProvider() }),
    ).rejects.toThrow(/missing .*sparc-dev\.json; run pnpm bench:multi-turn:fetch first/);

    const tampered = join(dir, 'tampered-cache');
    writeCache(tampered, `${JSON.stringify(SPARC_RAW)} `, JSON.stringify(COSQL_RAW));
    await expect(
      main(['--stage', 'slice', '--baseline', baseline, '--cache', tampered, '--out', out], { provider: fullProvider() }),
    ).rejects.toThrow(/sparc dev file has sha256/);

    const wrongCounts = join(dir, 'wrong-counts.json');
    const artifact = readFrozen(baseline);
    const drifted = structuredClone(artifact) as FrozenArtifact;
    (drifted.datasets.sparc as unknown as { dialogueTurns: number[]; turns: number }).dialogueTurns = [99];
    (drifted.datasets.sparc as unknown as { turns: number }).turns = 99;
    writeFileSync(wrongCounts, JSON.stringify(drifted));
    await expect(
      main(['--stage', 'slice', '--baseline', wrongCounts, '--cache', join(dir, 'cache'), '--out', out], { provider: fullProvider() }),
    ).rejects.toThrow(/sparc dialogue 0 has 2 turns, the frozen artifact pins 99/);

    const noSpider = join(dir, 'no-spider');
    writeCache(noSpider, JSON.stringify(SPARC_RAW), JSON.stringify(COSQL_RAW), false);
    await expect(
      main(['--stage', 'slice', '--baseline', baseline, '--cache', noSpider, '--out', out], { provider: fullProvider() }),
    ).rejects.toThrow(/missing .*spider\/database; run pnpm bench:multi-turn:fetch first/);
  });

  it('falls back to the environment provider and refuses when no key exists', async () => {
    const { baseline, cache, out } = fixture();
    await expect(
      main(['--stage', 'slice', '--baseline', baseline, '--cache', cache, '--out', out], { env: {} }),
    ).rejects.toThrow(/multi-turn arm: no key/);
  });

  it('runs from the CLI wrapper, returns 0 on success and 1 with a message on error', async () => {
    const { baseline, cache, out } = fixture();
    const original = process.argv;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.argv = ['node', 'eval/multi-turn-arm.ts', '--stage', 'slice'];
      const code = await runCli({ provider: fullProvider(), baseline, cacheDir: cache, out, env: {} });
      expect(code).toBe(0);
      process.argv = ['node', 'eval/multi-turn-arm.ts', '--bogus'];
      const failed = await runCli({ provider: fullProvider(), baseline, cacheDir: cache, out, env: {} });
      expect(failed).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('multi-turn arm: unrecognized argument: --bogus'));
    } finally {
      process.argv = original;
    }
  });

  it('records SQL that the oracle refuses as a sql-error case instead of throwing', async () => {
    const { baseline, cache, out } = fixture();
    const provider = echoProvider(() => ({ text: 'SELECT nope FROM nowhere', usage: { promptTokens: 5, completionTokens: 1 } }));
    const code = await main(['--stage', 'slice', '--baseline', baseline, '--cache', cache, '--out', out], {
      provider,
      log: () => undefined,
    });
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      cases: Array<{ a: { reason: string; error?: string }; b: { reason: string; error?: string } }>;
      pooled: { aCorrect: number; bCorrect: number; judged: number };
    };
    expect(report.pooled).toMatchObject({ judged: 3, aCorrect: 0, bCorrect: 0 });
    expect(report.cases.every((item) => item.a.reason === 'sql-error' && item.b.reason === 'sql-error')).toBe(true);
    expect(report.cases[0]?.a.error).toMatch(/no such column|no such table/i);
  });

  it('uses an explicit oracle script path and default cache path resolution', async () => {
    const { dir, baseline, cache, out } = fixture();
    const script = join(ROOT, 'eval/bird/oracle.py');
    const code = await main(
      ['--stage', 'slice', '--baseline', baseline, '--out', out],
      {
        provider: fullProvider(),
        cacheDir: cache,
        oracleScript: script,
        log: () => undefined,
        env: { MULTI_TURN_CACHE: cache },
      },
    );
    expect(code).toBe(0);

    // An environment cache override points at the directory it names, and the default lives under
    // the repository; either way a missing dev file names the exact path.
    const empty = join(dir, 'empty-env-cache');
    mkdirSync(empty, { recursive: true });
    await expect(
      main(['--stage', 'slice', '--baseline', baseline, '--out', join(dir, 'y.json')], {
        provider: fullProvider(),
        env: { MULTI_TURN_CACHE: empty },
      }),
    ).rejects.toThrow(/missing .*empty-env-cache.*sparc-dev\.json/);
    await expect(
      main(['--stage', 'slice', '--baseline', baseline, '--out', join(dir, 'x.json')], {
        provider: fullProvider(),
        env: {},
      }),
    ).rejects.toThrow(/missing .*eval\/\.cache\/multi-turn\/sparc-dev\.json/);
  });
});

describe('committed outcome', () => {
  it('pins the three dispatch readings and their pooled arithmetic', () => {
    const outcome = JSON.parse(readFileSync(join(ROOT, 'eval/baseline/multi-turn-outcome.json'), 'utf8')) as {
      stages: { run: number; stage: string; verdict: string; datasets: Record<string, any>; cost: { totalCny: number } }[];
      pooledFullDev: Record<string, number>;
      totalCostCny: number;
    };
    expect(outcome.stages.map((stage) => [stage.stage, stage.run, stage.verdict])).toEqual([
      ['slice', 52735371433, 'supported'],
      ['sparc-full', 52735631398, 'supported'],
      ['cosql-full', 52736860156, 'supported'],
    ]);
    const sparc = outcome.stages[1]!.datasets['sparc'];
    const cosql = outcome.stages[2]!.datasets['cosql'];
    const pooled = outcome.pooledFullDev;
    expect(pooled.judged).toBe(sparc.judged + cosql.judged);
    expect(pooled.aCorrect).toBe(sparc.aCorrect + cosql.aCorrect);
    expect(pooled.bCorrect).toBe(sparc.bCorrect + cosql.bCorrect);
    expect(pooled.onlyA).toBe(sparc.onlyA + cosql.onlyA);
    expect(pooled.onlyB).toBe(sparc.onlyB + cosql.onlyB);
    expect(pooled.deltaPp).toBe(17.21);
    expect(pooled.aQexPct).toBe(50.07);
    expect(pooled.bQexPct).toBe(67.28);
    expect(outcome.totalCostCny).toBe(2.6954);
    expect(outcome.totalCostCny).toBeCloseTo(outcome.stages.reduce((sum, stage) => sum + stage.cost.totalCny, 0), 4);
  });
});
