/**
 * The semantic guide on a BIRD dev slice, tested offline.
 *
 * The slice rule, the schema model, the prompt shapes and the whole run are exercised without a
 * network call: a scripted provider answers the author and both arms, a table of fake executions
 * drives every verdict (match, wrong values, wrong width, SQL error, no SQL, failed authoring,
 * unjudgeable gold), and the end-to-end entry point runs the real Python oracle against a small
 * SQLite file written during the test.
 */
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LlmMessage, LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import {
  BIRD_AUTHOR_INSTRUCTION,
  MAX_AUTHOR_ATTEMPTS,
  SEMANTIC_BIRD_ARMS,
  SEMANTIC_BIRD_CRITERION,
  birdAuthorPrompt,
  birdGuidePrompt,
  birdQuestionText,
  birdRepairPrompt,
  birdSchemaPrompt,
  birdSchemaText,
  columnCount,
  contextsFor,
  main,
  mapPool,
  modelFromBirdTable,
  noteText,
  runCli,
  runSemanticBird,
  scalarTypeOf,
  selectSlice,
  sliceDatabases,
  sliceDigest,
  widestDatabases,
} from '../eval/semantic-bird.js';
import type { BirdDatabaseContext, BirdExecution, SemanticBirdReport } from '../eval/semantic-bird.js';
import type { BirdQuestion, BirdTable, ColumnNote } from '../eval/bird/data.js';
import { writeMiniBirdDataset } from './helpers/bird-dataset.js';

const SHOP_TABLE: BirdTable = {
  db_id: 'shop',
  tableNames: ['items', 'orders'],
  tableNamesReadable: ['Items', 'Orders'],
  columnNames: [
    [-1, '*'],
    [0, 'id'],
    [0, 'name'],
    [0, 'price'],
    [1, 'id'],
    [1, 'item_id'],
    [1, 'qty'],
  ],
  columnNamesReadable: [
    [-1, '*'],
    [0, 'id'],
    [0, 'name'],
    [0, 'price'],
    [1, 'id'],
    [1, 'item_id'],
    [1, 'qty'],
  ],
  columnTypes: ['text', 'integer', 'text', 'real', 'integer', 'integer', 'integer'],
  foreignKeys: [[5, 1]],
};

const NOTES: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>> = new Map([
  [
    'items',
    new Map<string, ColumnNote>([
      ['name', { description: 'the label the store sells under', values: 'pen, cup' }],
      ['price', { description: 'list price of one unit' }],
      ['id', { values: 'primary key' }],
    ]),
  ],
]);

const VALID_AUTHOR = JSON.stringify({
  dimensions: [{ name: 'item name', table: 'items', column: 'name', kind: 'categorical' }],
  metrics: [{ kind: 'simple', name: 'item count', table: 'items', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' }],
  segments: [],
});

function shopContext(db = 'shop', notes = NOTES): BirdDatabaseContext {
  return { db, model: modelFromBirdTable(db, SHOP_TABLE), notes };
}

function question(id: number, overrides: Partial<BirdQuestion> = {}): BirdQuestion {
  return {
    question_id: id,
    db_id: 'shop',
    question: `question ${String(id)}?`,
    evidence: '',
    SQL: `select gold_${String(id)}`,
    difficulty: 'simple',
    ...overrides,
  };
}

interface Scripted {
  readonly provider: LlmProvider;
  readonly calls: readonly LlmRequest[];
}

function scripted(
  handler: (request: LlmRequest, index: number) => { text: string; usage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number } },
  model = 'scripted-model',
): Scripted {
  const calls: LlmRequest[] = [];
  const provider: LlmProvider = {
    id: 'scripted',
    model,
    complete: async (request) => {
      calls.push(request);
      const reply = handler(request, calls.length - 1);
      return { text: reply.text, model, ...(reply.usage === undefined ? {} : { usage: reply.usage }) };
    },
  };
  return { provider, calls };
}

function contentOf(request: LlmRequest): string {
  return request.messages[0]?.content ?? '';
}

function promptOf(messages: readonly LlmMessage[]): string {
  return messages[0]?.content ?? '';
}

const isAuthor = (request: LlmRequest): boolean => contentOf(request).includes(BIRD_AUTHOR_INSTRUCTION);
const isGuide = (request: LlmRequest): boolean => contentOf(request).includes('Use this semantic model when choosing');

/** An executor over a table keyed by SQL: other statements fail with `no such statement`. */
function executor(table: Readonly<Record<string, BirdExecution>>): (db: string, sql: string) => Promise<BirdExecution> {
  return async (_db, sql) => table[sql] ?? { ok: false, error: `no such statement: ${sql}` };
}

const OK_GOLD = {
  'select gold_1': { ok: true, rows: [[1]] },
  'select gold_2': { ok: true, rows: [[2]] },
  'select gold_3': { ok: true, rows: [[3]] },
} as const;

describe('scalarTypeOf', () => {
  it('maps the common SQLite declarations', () => {
    expect(scalarTypeOf('BIGINT')).toBe('number');
    expect(scalarTypeOf('integer')).toBe('number');
    expect(scalarTypeOf('REAL')).toBe('number');
    expect(scalarTypeOf('double precision')).toBe('number');
    expect(scalarTypeOf('DECIMAL(10,2)')).toBe('number');
    expect(scalarTypeOf('NUMERIC')).toBe('number');
    expect(scalarTypeOf('DATE')).toBe('date');
    expect(scalarTypeOf('TIMESTAMP')).toBe('date');
    expect(scalarTypeOf('BOOLEAN')).toBe('boolean');
    expect(scalarTypeOf('TEXT')).toBe('string');
    expect(scalarTypeOf('VARCHAR(30)')).toBe('string');
  });
});

describe('modelFromBirdTable', () => {
  it('builds typed columns and foreign-key relationships, skipping the star sentinel', () => {
    const model = modelFromBirdTable('shop', SHOP_TABLE);
    expect(model.name).toBe('shop');
    expect(model.tables).toEqual([
      {
        name: 'items',
        columns: [
          { name: 'id', type: 'number' },
          { name: 'name', type: 'string' },
          { name: 'price', type: 'number' },
        ],
      },
      {
        name: 'orders',
        columns: [
          { name: 'id', type: 'number' },
          { name: 'item_id', type: 'number' },
          { name: 'qty', type: 'number' },
        ],
      },
    ]);
    expect(model.relationships).toEqual([
      { from: 'orders', to: 'items', on: { from: 'item_id', to: 'id' }, cardinality: 'many_to_one' },
    ]);
    expect(model.dimensions).toEqual([]);
    expect(model.metrics).toEqual([]);
    expect(model.segments).toEqual([]);
  });

  it('drops foreign keys that point outside the manifest or at the star column', () => {
    const model = modelFromBirdTable('shop', {
      ...SHOP_TABLE,
      foreignKeys: [
        [99, 1],
        [5, 99],
        [0, 1],
        [5, 0],
        [5, 1],
      ],
    });
    expect(model.relationships).toHaveLength(1);
  });

  it('defaults a missing column type to a string', () => {
    const model = modelFromBirdTable('shop', {
      ...SHOP_TABLE,
      columnTypes: [],
    });
    expect(model.tables[0]?.columns[0]?.type).toBe('string');
  });
});

describe('noteText and birdSchemaText', () => {
  it('joins description and values, and drops empty notes', () => {
    expect(noteText(undefined)).toBeUndefined();
    expect(noteText({})).toBeUndefined();
    expect(noteText({ description: '' })).toBeUndefined();
    expect(noteText({ description: 'only a description' })).toBe('only a description');
    expect(noteText({ values: 'only values' })).toBe('only values');
    expect(noteText({ description: 'desc', values: 'vals' })).toBe('desc; vals');
  });

  it('renders tables with notes and relationships', () => {
    const text = birdSchemaText(modelFromBirdTable('shop', SHOP_TABLE), NOTES);
    expect(text).toContain('Tables (SQLite):');
    expect(text).toContain('- items(id number -- primary key, name string -- the label the store sells under; pen, cup, price number -- list price of one unit)');
    expect(text).toContain('- orders(id number, item_id number, qty number)');
    expect(text).toContain('- orders.item_id -> items.id (many_to_one)');
  });

  it('renders without notes and says so when there are no relationships', () => {
    const model = { ...modelFromBirdTable('shop', SHOP_TABLE), relationships: [] };
    const text = birdSchemaText(model);
    expect(text).toContain('- none');
    expect(text).not.toContain('->');
  });
});

describe('question and prompt shapes', () => {
  it('adds the evidence line only when the corpus carries one', () => {
    expect(birdQuestionText(question(1))).toBe('Question: question 1?');
    expect(birdQuestionText(question(1, { evidence: '  sales means revenue  ' }))).toBe('Question: question 1?\nEvidence: sales means revenue');
  });

  it('builds the author prompt from the instruction, schema, brief and rules', () => {
    const messages = birdAuthorPrompt(shopContext());
    expect(messages).toHaveLength(1);
    const content = promptOf(messages);
    expect(content).toContain(BIRD_AUTHOR_INSTRUCTION);
    expect(content).toContain('Author a semantic model for the SQLite database "shop"');
    expect(content).toContain('- items(id number');
    expect(content).toContain('Reply with one JSON object only');
    expect(content).toContain('kind "time" requires a grain');
  });

  it('builds a repair prompt that carries the rejected reply and the problems', () => {
    const messages = birdRepairPrompt(shopContext(), '{"metrics":[]}', ['UNKNOWN_COLUMN: items.nope', 'BAD_EXPRESSION: x']);
    const content = promptOf(messages);
    expect(content).toContain('Your previous reply was rejected:\n{"metrics":[]}');
    expect(content).toContain('- UNKNOWN_COLUMN: items.nope\n- BAD_EXPRESSION: x');
    expect(content).toContain('Reply with one corrected JSON object only.');
  });

  it('builds the schema prompt and the guide prompt, differing only by the guide block', () => {
    const q = question(1);
    const schema = promptOf(birdSchemaPrompt(q, shopContext()));
    const guide = promptOf(birdGuidePrompt(q, shopContext(), '# Semantic model: shop'));
    expect(schema).toContain('SQLite');
    expect(schema).toContain('Question: question 1?');
    expect(schema).not.toContain('Use this semantic model when choosing');
    expect(guide).toContain('Use this semantic model when choosing tables, joins and measures:');
    expect(guide).toContain('# Semantic model: shop');
    expect(guide).toContain('Question: question 1?');
  });
});

describe('slice selection', () => {
  const wide = (db: string, columns: number): BirdTable => ({
    db_id: db,
    tableNames: ['t'],
    tableNamesReadable: ['T'],
    columnNames: [[-1, '*'], ...Array.from({ length: columns }, (_, index) => [0, `c${String(index)}`] as [number, string])],
    columnNamesReadable: [[-1, '*']],
    columnTypes: [],
    foreignKeys: [],
  });

  function pool(db: string, size: number): BirdQuestion[] {
    return Array.from({ length: size }, (_, index) =>
      question((db.length % 7) * 1000 + index + 1, {
        db_id: db,
        question: `${db} question ${String(index)}?`,
        SQL: `select gold_${String(index)}`,
        difficulty: index % 3 === 0 ? 'simple' : index % 3 === 1 ? 'moderate' : 'challenging',
      }),
    );
  }

  it('counts non-star columns only', () => {
    expect(columnCount(wide('a', 4))).toBe(4);
  });

  it('ranks databases by column count and breaks ties by name', () => {
    const tables = new Map<string, BirdTable>([
      ['b', wide('b', 5)],
      ['a', wide('a', 5)],
      ['big', wide('big', 9)],
      ['small', wide('small', 1)],
    ]);
    expect(widestDatabases(tables, 2)).toEqual(['big', 'a']);
    expect(widestDatabases(tables)).toEqual(['big', 'a', 'b']);
  });

  it('selects a deterministic, id-ordered slice: perDatabase from each database', () => {
    const tables = new Map<string, BirdTable>([
      ['big', wide('big', 9)],
      ['mid', wide('mid', 5)],
      ['small', wide('small', 1)],
    ]);
    const questions = [...pool('big', 30), ...pool('mid', 30), ...pool('small', 30)];
    const slice = selectSlice(questions, tables, { databases: 2, perDatabase: 6 });
    expect(slice).toHaveLength(12);
    expect(new Set(slice.map((entry) => entry.db_id))).toEqual(new Set(['big', 'mid']));
    expect(slice.map((entry) => entry.question_id)).toEqual([...slice.map((entry) => entry.question_id)].sort((a, b) => a - b));
    // Determinism: a different input order is the same slice, and asking again is identical.
    const shuffled = [...questions].reverse();
    expect(selectSlice(shuffled, tables, { databases: 2, perDatabase: 6 }).map((entry) => entry.question_id)).toEqual(
      slice.map((entry) => entry.question_id),
    );
    // A pool smaller than the quota hands back everything it has.
    const short = selectSlice(questions.slice(0, 3), new Map([['big', wide('big', 9)]]), { databases: 1, perDatabase: 10 });
    expect(short.map((entry) => entry.db_id)).toEqual(['big', 'big', 'big']);
  });

  it('reports the databases and a digest independent of order', () => {
    const a = question(2, { db_id: 'b', difficulty: 'moderate' });
    const b = question(1, { db_id: 'a', difficulty: 'simple' });
    expect(sliceDatabases([a, b, a])).toEqual(['a', 'b']);
    expect(sliceDigest([a, b])).toBe(sliceDigest([b, a]));
    expect(sliceDigest([a, b])).not.toBe(sliceDigest([a]));
  });

  it('builds contexts from the manifest and refuses a database the manifest lacks', () => {
    const contexts = contextsFor(['shop'], new Map([['shop', SHOP_TABLE]]), '/nonexistent');
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.db).toBe('shop');
    expect(contexts[0]?.notes.size).toBe(0);
    expect(() => contextsFor(['missing'], new Map(), '/nonexistent')).toThrow('dev_tables.json has no entry for database missing');
  });
});

describe('mapPool', () => {
  it('keeps order while running several workers, and clamps a zero width', async () => {
    const order: number[] = [];
    const results = await mapPool([1, 2, 3, 4, 5], 2, async (value) => {
      order.push(value);
      await new Promise((resolve) => setTimeout(resolve, value === 1 ? 5 : 1));
      return value * 2;
    });
    expect(results).toEqual([2, 4, 6, 8, 10]);
    expect(order[0]).toBe(1);
    const zero = await mapPool([1, 2], 0, async (value) => value + 1);
    expect(zero).toEqual([2, 3]);
    expect(await mapPool([], 3, async () => 1)).toEqual([]);
  });
});

describe('runSemanticBird', () => {
  async function run(
    handler: Parameters<typeof scripted>[0],
    options: {
      questions?: readonly BirdQuestion[];
      execute?: (db: string, sql: string) => Promise<BirdExecution>;
      arms?: readonly ('schema' | 'guide')[];
      repair?: boolean;
      model?: string;
      contexts?: readonly BirdDatabaseContext[];
      collectLog?: boolean;
    } = {},
  ): Promise<{ report: SemanticBirdReport; calls: readonly LlmRequest[]; logs: readonly string[] }> {
    const { provider, calls } = scripted(handler, options.model);
    const logs: string[] = [];
    const report = await runSemanticBird({
      provider,
      contexts: options.contexts ?? [shopContext()],
      questions: options.questions ?? [question(1), question(2), question(3)],
      execute: options.execute ?? executor({ ...OK_GOLD, 'select 1': { ok: true, rows: [[1]] }, 'select 2': { ok: true, rows: [[2]] }, 'select 3': { ok: true, rows: [[3]] } }),
      ...(options.arms === undefined ? {} : { arms: options.arms }),
      ...(options.repair === undefined ? {} : { repair: options.repair }),
      concurrency: 1,
      now: () => '2026-12-30T00:00:00.000Z',
      ...(options.collectLog === true ? { log: (line: string) => logs.push(line) } : {}),
    });
    return { report, calls, logs };
  }

  it('scores both arms on the same questions, pairs them and reports the slice', async () => {
    const { report, calls, logs } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR, usage: { promptTokens: 100, completionTokens: 30, cachedPromptTokens: 40 } };
        const content = contentOf(request);
        if (content.includes('Question: question 1?')) return { text: '```sql\nselect 1;\n```', usage: { promptTokens: 50, completionTokens: 5 } };
        if (content.includes('Question: question 2?')) return { text: 'select wrong', usage: { promptTokens: 50, completionTokens: 5 } };
        return { text: 'select 3', usage: { promptTokens: 50, completionTokens: 5 } };
      },
      {
        model: 'deepseek-chat',
        execute: executor({
          ...OK_GOLD,
          'select 1': { ok: true, rows: [[1]] },
          'select wrong': { ok: true, rows: [[9]] },
          'select 3': { ok: true, rows: [[3]] },
        }),
        collectLog: true,
      },
    );
    expect(logs[0]).toBe('author shop: ok (1 dimensions, 1 metrics, attempt 1)');
    expect(logs.slice(1)).toEqual(['arm schema: 2/3 (66.7%)', 'arm guide: 2/3 (66.7%)']);
    expect(report.corpus).toBe('bird-dev');
    expect(report.criterion).toBe(SEMANTIC_BIRD_CRITERION);
    expect(report.verdict).toBe('not-supported');
    expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(report.model).toBe('deepseek-chat');
    expect(report.slice).toEqual({ databases: ['shop'], questionIds: [1, 2, 3], digest: sliceDigest([question(1), question(2), question(3)]) });
    expect(report.unjudgeable).toEqual([]);
    expect(report.authoring).toHaveLength(1);
    expect(report.authoring[0]).toMatchObject({ db: 'shop', ok: true, attempts: 1, violations: [] });
    expect(report.authoring[0]?.guide).toContain('# Semantic model: shop');
    expect(report.authoring[0]?.definitions?.metrics[0]?.name).toBe('item count');

    const schema = report.arms[0];
    const guide = report.arms[1];
    expect(schema?.arm).toBe('schema');
    expect(guide?.arm).toBe('guide');
    expect(schema).toMatchObject({ total: 3, passed: 2, accuracy: 2 / 3 });
    expect(guide).toMatchObject({ total: 3, passed: 2 });
    expect(schema?.byDatabase).toEqual({ shop: { total: 3, passed: 2 } });
    expect(schema?.byDifficulty).toEqual({ simple: { total: 3, passed: 2 } });
    const failed = schema?.cases.find((entry) => !entry.passed);
    expect(failed).toMatchObject({ id: '2', questionId: 2, reason: 'values', sql: 'select wrong', error: 'result mismatch: values', tokens: { promptTokens: 50, completionTokens: 5 } });
    const passed = schema?.cases.find((entry) => entry.passed);
    expect(passed).toMatchObject({ id: '1', reason: 'match', sql: 'select 1' });
    expect(passed?.error).toBeUndefined();
    expect(report.comparisons).toEqual([
      { first: 'schema', second: 'guide', onlyFirst: 0, onlySecond: 0, both: 2, neither: 1, delta: 0, p: 1 },
    ]);
    expect(report.negatives).toEqual([]);
    expect(report.tokens).toEqual({ promptTokens: 100 + 3 * 50 + 3 * 50, completionTokens: 30 + 3 * 5 + 3 * 5, cachedPromptTokens: 40 });
    expect(report.costYuan).toBeGreaterThan(0);
    // Author first, then one call per arm/question.
    expect(calls.filter(isAuthor)).toHaveLength(1);
    expect(calls.filter(isGuide)).toHaveLength(3);
  });

  it('verdict is lift-supported when the guide lifts execution with a significant paired p', async () => {
    const questions = Array.from({ length: 6 }, (_, index) => question(index + 1, { SQL: `select gold_${String(index + 1)}` }));
    const table: Record<string, BirdExecution> = {};
    for (let id = 1; id <= 6; id += 1) {
      table[`select gold_${String(id)}`] = { ok: true, rows: [[id]] };
      table[`select ${String(id)}`] = { ok: true, rows: [[id]] };
      table[`select wrong_${String(id)}`] = { ok: true, rows: [[99]] };
    }
    const { report } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR };
        const content = contentOf(request);
        const id = questions.find((entry) => content.includes(entry.question))?.question_id ?? 0;
        return { text: isGuide(request) ? `select ${String(id)}` : `select wrong_${String(id)}` };
      },
      { questions, execute: executor(table) },
    );
    expect(report.arms[0]?.passed).toBe(0);
    expect(report.arms[1]?.passed).toBe(6);
    expect(report.comparisons[0]).toMatchObject({ onlyFirst: 0, onlySecond: 6 });
    expect(report.verdict).toBe('lift-supported');
  });

  it('records negatives when the schema arm is right and the guide arm is not', async () => {
    const { report } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR };
        const content = contentOf(request);
        if (content.includes('Question: question 1?')) return { text: isGuide(request) ? 'select wrong' : 'select 1' };
        return { text: content.includes('Question: question 2?') ? 'select 2' : 'select 3' };
      },
      {
        execute: executor({
          ...OK_GOLD,
          'select 1': { ok: true, rows: [[1]] },
          'select 2': { ok: true, rows: [[2]] },
          'select 3': { ok: true, rows: [[3]] },
          'select wrong': { ok: true, rows: [[9]] },
        }),
      },
    );
    expect(report.arms[0]?.passed).toBe(3);
    expect(report.arms[1]?.passed).toBe(2);
    expect(report.negatives).toEqual([
      { questionId: 1, db: 'shop', arm: 'guide', reason: 'values', detail: 'result mismatch: values' },
    ]);
    expect(report.comparisons[0]).toMatchObject({ onlyFirst: 1, onlySecond: 0 });
    expect(report.comparisons[0]?.delta).toBeCloseTo(-1 / 3, 10);
    expect(report.comparisons[0]?.p).toBeCloseTo(1, 10);
    expect(report.costYuan).toBeUndefined();
  });

  it('repairs an invalid authored model once and reports the attempt count', async () => {
    const { report, calls } = await run((request, index) => {
      if (isAuthor(request)) {
        const content = contentOf(request);
        if (content.includes('Your previous reply was rejected')) return { text: VALID_AUTHOR, usage: { promptTokens: 60, completionTokens: 20 } };
        // Unknown column: rejectable, repairable.
        return {
          text: JSON.stringify({ dimensions: [{ name: 'x', table: 'items', column: 'nope', kind: 'categorical' }], metrics: [], segments: [] }),
          usage: { promptTokens: 100, completionTokens: 10 },
        };
      }
      return { text: `select ${String(index)}` };
    });
    expect(report.authoring[0]).toMatchObject({ ok: true, attempts: 2, violations: [] });
    expect(report.authoring[0]?.tokens).toEqual({ promptTokens: 160, completionTokens: 30, cachedPromptTokens: 0 });
    const repairs = calls.filter((request) => contentOf(request).includes('Your previous reply was rejected'));
    expect(repairs).toHaveLength(1);
    expect(contentOf(repairs[0] as LlmRequest)).toContain('UNKNOWN_COLUMN: items.nope');
  });

  it('fails the database when the repair is refused again and propagates the failure to every guide case', async () => {
    const invalid = JSON.stringify({ dimensions: [{ name: 'x', table: 'items', column: 'nope', kind: 'categorical' }], metrics: [], segments: [] });
    const { report, calls, logs } = await run(
      (request) => {
        if (isAuthor(request)) return { text: invalid };
        return { text: 'select 1' };
      },
      { collectLog: true },
    );
    expect(logs[0]).toContain('author shop: 1 violation(s): UNKNOWN_COLUMN: items.nope');
    expect(MAX_AUTHOR_ATTEMPTS).toBe(2);
    expect(report.authoring[0]).toMatchObject({ ok: false, attempts: 2, violations: ['UNKNOWN_COLUMN: items.nope'], detail: 'UNKNOWN_COLUMN: items.nope' });
    expect(report.authoring[0]?.guide).toBeUndefined();
    const guide = report.arms[1];
    expect(guide?.passed).toBe(0);
    expect(guide?.cases.every((entry) => entry.reason === 'authoring-failed')).toBe(true);
    expect(guide?.cases[0]?.error).toBe('authoring failed: UNKNOWN_COLUMN: items.nope');
    expect(guide?.tokens).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    expect(calls.filter(isGuide)).toHaveLength(0);
  });

  it('does not repair when repair is disabled', async () => {
    const { report, calls, logs } = await run(
      (request) => (isAuthor(request) ? { text: 'not json at all' } : { text: 'select 1' }),
      { repair: false, collectLog: true },
    );
    expect(logs[0]).toContain('author shop: NO_JSON');
    expect(report.repair).toBe(false);
    expect(report.authoring[0]).toMatchObject({ ok: false, attempts: 1, violations: [] });
    expect(report.authoring[0]?.detail).toContain('NO_JSON');
    expect(calls.filter(isAuthor)).toHaveLength(1);
  });

  it('treats a refusal as a final authoring answer and does not repair it', async () => {
    const { report, calls, logs } = await run(
      (request) => (isAuthor(request) ? { text: '{"refuse":"no such column"}' } : { text: 'select 1' }),
      { collectLog: true },
    );
    expect(logs[0]).toBe('author shop: refusal: no such column');
    expect(report.authoring[0]).toMatchObject({ ok: false, attempts: 1, detail: 'refusal: no such column' });
    expect(calls.filter(isAuthor)).toHaveLength(1);
  });

  it('treats a clarification as a final authoring answer', async () => {
    const { report } = await run((request) => (isAuthor(request) ? { text: '{"clarify":"which price?"}' } : { text: 'select 1' }));
    expect(report.authoring[0]).toMatchObject({ ok: false, attempts: 1, detail: 'clarification: which price?' });
  });

  it('reports a malformed repair reply as a BAD_SHAPE detail on the second attempt', async () => {
    let authorCalls = 0;
    const { report } = await run((request) => {
      if (isAuthor(request)) {
        authorCalls += 1;
        return { text: authorCalls === 1 ? 'not json' : '{"dimensions":[{"name":"x","table":"items","column":"name","kind":"bogus"}],"metrics":[]}' };
      }
      return { text: 'select 1' };
    });
    expect(report.authoring[0]).toMatchObject({ ok: false, attempts: 2, violations: [] });
    expect(report.authoring[0]?.detail).toBe('BAD_SHAPE: malformed dimension definition');
  });

  it('skips authoring entirely when the guide arm is not requested', async () => {
    const { report, calls } = await run((request) => (isAuthor(request) ? { text: VALID_AUTHOR } : { text: 'select 1' }), {
      arms: ['schema'],
      execute: executor({ ...OK_GOLD, 'select 1': { ok: true, rows: [[1]] } }),
    });
    expect(SEMANTIC_BIRD_ARMS).toEqual(['schema', 'guide']);
    expect(report.authoring).toEqual([]);
    expect(report.verdict).toBe('not-measured');
    expect(report.arms).toHaveLength(1);
    expect(report.comparisons).toEqual([]);
    expect(report.negatives).toEqual([]);
    expect(calls.filter(isAuthor)).toHaveLength(0);
  });

  it('has no negatives and no comparisons with the guide arm alone', async () => {
    const { report } = await run((request) => (isAuthor(request) ? { text: VALID_AUTHOR } : { text: 'select 1' }), {
      arms: ['guide'],
      execute: executor({ ...OK_GOLD, 'select 1': { ok: true, rows: [[1]] } }),
    });
    expect(report.arms.map((entry) => entry.arm)).toEqual(['guide']);
    expect(report.comparisons).toEqual([]);
    expect(report.negatives).toEqual([]);
  });

  it('classifies no-sql, sql-error, an error without a message, and a missing row list', async () => {
    const { report } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR };
        const content = contentOf(request);
        if (content.includes('Question: question 1?')) return { text: 'I cannot answer that.' };
        if (content.includes('Question: question 2?')) return { text: 'select boom' };
        return { text: 'select silent' };
      },
      {
        execute: executor({
          ...OK_GOLD,
          'select boom': { ok: false, error: 'no such table: x' },
          'select silent': { ok: false },
        }),
      },
    );
    const cases = report.arms[0]?.cases ?? [];
    expect(cases[0]).toMatchObject({ reason: 'no-sql', sql: '', error: 'no SQL statement in reply' });
    expect(cases[1]).toMatchObject({ reason: 'sql-error', sql: 'select boom', error: 'no such table: x' });
    expect(cases[2]).toMatchObject({ reason: 'sql-error', sql: 'select silent', error: 'execution failed' });
    expect(report.arms[0]?.passed).toBe(0);
  });

  it('treats a successful execution with no rows as an empty result and reports a width mismatch', async () => {
    const { report } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR };
        const content = contentOf(request);
        if (content.includes('Question: question 1?')) return { text: 'select wide' };
        if (content.includes('Question: question 2?')) return { text: 'select norows' };
        return { text: 'select 3' };
      },
      {
        execute: executor({
          ...OK_GOLD,
          'select wide': { ok: true, rows: [[1, 2]] },
          'select norows': { ok: true },
          'select 3': { ok: true, rows: [[3]] },
        }),
      },
    );
    const cases = report.arms[0]?.cases ?? [];
    expect(cases[0]).toMatchObject({ reason: 'column-count', error: 'result mismatch: column-count' });
    expect(cases[1]).toMatchObject({ reason: 'values', error: 'result mismatch: values' });
    expect(cases[2]?.passed).toBe(true);
  });

  it('excludes a question whose gold statement fails and reports it as unjudgeable', async () => {
    const { report } = await run((request) => (isAuthor(request) ? { text: VALID_AUTHOR } : { text: 'select 1' }), {
      execute: async (_db, sql) => {
        if (sql === 'select gold_2') return { ok: false, error: 'gold failed' };
        return { ok: true, rows: [[1]] };
      },
    });
    expect(report.unjudgeable).toEqual([2]);
    expect(report.slice.questionIds).toEqual([1, 3]);
    expect(report.arms[0]?.total).toBe(2);
    expect(report.arms[0]?.passed).toBe(2);
  });

  it('accepts a gold that returns rows through the optional field being absent', async () => {
    const { report } = await run((request) => (isAuthor(request) ? { text: VALID_AUTHOR } : { text: 'select one' }), {
      questions: [question(1)],
      execute: async () => ({ ok: true }),
    });
    expect(report.unjudgeable).toEqual([]);
    expect(report.arms[0]?.passed).toBe(1);
  });

  it('refuses a question whose database has no schema context', async () => {
    await expect(
      run((request) => (isAuthor(request) ? { text: VALID_AUTHOR } : { text: 'select 1' }), {
        contexts: [],
        questions: [question(1)],
        execute: executor({ 'select gold_1': { ok: true, rows: [[1]] } }),
      }),
    ).rejects.toThrow('no schema context for database shop');
  });

  it('buckets cases by database and difficulty', async () => {
    const contexts = [shopContext('shop'), shopContext('other')];
    const { report } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR };
        return { text: 'select 1' };
      },
      {
        contexts,
        questions: [
          question(1, { difficulty: 'simple' }),
          question(2, { difficulty: 'challenging', db_id: 'other', SQL: 'select gold_2' }),
        ],
        execute: async (_db, sql) => (sql === 'select gold_2' ? { ok: true, rows: [[1]] } : { ok: true, rows: [] }),
      },
    );
    expect(report.arms[0]?.byDatabase).toEqual({ shop: { total: 1, passed: 1 }, other: { total: 1, passed: 0 } });
    expect(report.arms[0]?.byDifficulty).toEqual({ simple: { total: 1, passed: 1 }, challenging: { total: 1, passed: 0 } });
    expect(report.authoring).toHaveLength(2);
  });
});

describe('main and runCli', () => {
  it('runs the real oracle on a written fixture and writes the artifact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-bird-'));
    const outDir = join(root, 'out');
    try {
      writeMiniBirdDataset(root);
      renameSync(join(root, 'mini_dev_sqlite.json'), join(root, 'dev.json'));
      const { provider } = scripted((request) => {
        if (isAuthor(request)) {
          return {
            text: JSON.stringify({
              dimensions: [{ name: 'item name', table: 'items', column: 'name', kind: 'categorical' }],
              metrics: [{ kind: 'simple', name: 'item count', table: 'items', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' }],
              segments: [],
            }),
          };
        }
        const content = contentOf(request);
        if (content.includes('How many items are there?')) return { text: 'select count(*) from items' };
        if (content.includes('What is the total price of every item?')) return { text: 'select sum(price) from items' };
        if (content.includes('How many orders are there?')) return { text: 'select count(*) from orders' };
        if (content.includes('largest quantity on an order')) return { text: 'select max(nope) from orders' };
        if (content.includes('distinct item names')) return { text: 'select count(distinct name) from items' };
        if (content.includes('average item price')) return { text: 'select avg(price) from items' };
        return { text: 'select count(*) from orders where item_id = 1' };
      });
      const report = await main({ dataDir: root, outDir, provider, log: () => undefined, now: () => '2026-12-30T00:00:00.000Z' });
      expect(report.corpus).toBe('bird-dev');
      expect(report.slice.questionIds).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(report.authoring[0]).toMatchObject({ db: 'shop', ok: true });
      expect(report.arms[0]?.total).toBe(7);
      const broken = report.arms[0]?.cases.find((entry) => entry.questionId === 4);
      expect(broken?.reason).toBe('sql-error');
      expect(broken?.error).toContain('no such column');
      expect(report.arms[0]?.passed).toBe(6);
      expect(report.arms[1]?.passed).toBe(6);
      expect(report.negatives).toEqual([]);
      const written = JSON.parse(readFileSync(join(outDir, 'semantic-bird.json'), 'utf8')) as SemanticBirdReport;
      expect(written.slice.questionIds).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(written.corpusDigest).toMatch(/^[0-9a-f]{16}$/);

      const exit = await runCli({ dataDir: root, outDir, provider, arms: ['schema'], log: () => undefined });
      expect(exit).toBe(0);
      expect(existsSync(join(outDir, 'semantic-bird.json'))).toBe(true);
      const exitBoth = await runCli({ dataDir: root, outDir, provider, log: () => undefined });
      expect(exitBoth).toBe(0);

      // Default outDir writes eval/out/semantic-bird.json; no log, no repair, explicit concurrency.
      const defaultOut = await main({ dataDir: root, provider, arms: ['schema'], repair: false, concurrency: 1 });
      expect(defaultOut.repair).toBe(false);
      expect(defaultOut.authoring).toEqual([]);
      expect(existsSync(join(process.cwd(), 'eval/out/semantic-bird.json'))).toBe(true);
      rmSync(join(process.cwd(), 'eval/out/semantic-bird.json'), { force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a data directory without the dev split', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-bird-empty-'));
    try {
      await expect(main({ dataDir: empty, provider: scripted(() => ({ text: '' })).provider })).rejects.toThrow('BIRD dev split not found');
      expect(await runCli({ dataDir: empty, provider: scripted(() => ({ text: '' })).provider })).toBe(1);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('fails when no provider key is present and none is injected', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-bird-nokey-'));
    try {
      writeMiniBirdDataset(root);
      renameSync(join(root, 'mini_dev_sqlite.json'), join(root, 'dev.json'));
      await expect(main({ env: { BIRD_DATA_DIR: root } })).rejects.toThrow('DEEPSEEK_API_KEY');
      // Neither an explicit dataDir nor BIRD_DATA_DIR: the default cache path, absent or not ready.
      await expect(main({ env: {} })).rejects.toThrow(/BIRD dev split not found|DEEPSEEK_API_KEY/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
