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
import { renderSemanticGuide } from '@agentix-e/nl2charts-core/semantic';
import {
  BIRD_AUTHOR_INSTRUCTION,
  MAX_AUTHOR_ATTEMPTS,
  SEMANTIC_BIRD_ARMS,
  SEMANTIC_BIRD_CRITERION,
  birdAuthorPrompt,
  birdGuidePrompt,
  birdInlinePrompt,
  birdQuestionText,
  birdRepairPrompt,
  birdSchemaPrompt,
  birdSchemaText,
  columnCount,
  contextsFor,
  guideRulesText,
  inlineSchemaText,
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
import type { BirdArmName, BirdDatabaseContext, BirdExecution, SemanticBirdReport } from '../eval/semantic-bird.js';
import type { AuthorDefinitions } from '../eval/semantic-author.js';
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

  it('builds the inline prompt with the annotated schema and the guide rules, not a separate block', () => {
    const q = question(1);
    const context = shopContext();
    const guide = '# Semantic model: shop\n\nTables:\n- items (id: number)\n\nRules:\n- a rule';
    const rules = guideRulesText(guide);
    expect(rules).toBe('Rules:\n- a rule');
    expect(guideRulesText('no rules section here')).toBe('');
    const inline = promptOf(birdInlinePrompt(q, 'Tables (SQLite, with inline semantic definitions):\n- items(id number)', rules));
    expect(inline).toContain('SQLite');
    expect(inline).toContain('definitions appear inline after the columns they describe');
    expect(inline).toContain('Tables (SQLite, with inline semantic definitions):');
    expect(inline).toContain('Rules:\n- a rule');
    expect(inline).toContain('Question: question 1?');
    expect(inline).not.toContain('# Semantic model:');
    expect(context.db).toBe('shop');
  });
});

describe('inline placement', () => {
  const inlineModel = modelFromBirdTable('shop', SHOP_TABLE);

  const DEFINITIONS: AuthorDefinitions = {
    dimensions: [
      { name: 'item name', table: 'items', column: 'name', kind: 'categorical' },
      { name: 'order qty band', table: 'orders', kind: 'categorical', expr: "case when qty >= 3 then 'high' else 'low' end" },
    ],
    metrics: [
      { kind: 'simple', name: 'total qty', table: 'orders', aggregation: 'sum', column: 'qty', grain: ['id'], additivity: 'additive' },
      { kind: 'simple', name: 'item count', table: 'items', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' },
      { kind: 'ratio', name: 'avg qty per item', numerator: 'total qty', denominator: 'item count' },
      {
        kind: 'expression',
        name: 'order lag',
        table: 'orders',
        aggregation: 'avg',
        expression: { kind: 'date_diff', unit: 'day', from: 'id', to: 'item_id' },
        grain: ['id'],
        additivity: 'non_additive',
      },
      {
        kind: 'conversion',
        name: 'pricey share',
        table: 'items',
        numerator: [{ column: 'items.price', op: '>', value: 10 }],
        denominator: [{ column: 'price', op: '>=', value: 0 }],
        grain: ['id'],
      },
      { kind: 'derived', name: 'qty minus count', expr: 'total qty - item count' },
      { kind: 'cumulative', name: 'running qty', input: 'total qty', orderBy: 'order qty band', frame: 'unbounded' },
      { kind: 'rank', name: 'qty rank', input: 'total qty', partitionBy: ['item name'], direction: 'desc' },
    ],
    segments: [
      { name: 'expensive items', predicates: [{ column: 'items.price', op: '>', value: 5 }] },
      { name: 'large orders', predicates: [{ column: 'qty', op: '>', value: 1 }] },
      {
        name: 'heavy basket',
        predicates: [{ kind: 'aggregate', aggregation: 'sum', column: 'orders.qty', against: 'items.price', op: '>', value: 1 }],
      },
    ],
  };

  it('attaches each definition to its column and falls back to the table for star columns', () => {
    const text = inlineSchemaText(inlineModel, DEFINITIONS, NOTES);
    expect(text).toContain('Tables (SQLite, with inline semantic definitions):');
    const lines = text.split('\n');
    const itemsLine = lines.find((line) => line.startsWith('- items(')) as string;
    const ordersLine = lines.find((line) => line.startsWith('- orders(')) as string;
    expect(itemsLine).toContain('name string -- the label the store sells under; pen, cup | semantic: dimension: item name = items.name (categorical)');
    expect(itemsLine).toContain(
      'price number -- list price of one unit | semantic: metric: pricey share = conversion on items: count where items.price > 10 / count where price >= 0 || segment: expensive items = items.price > 5 || segment: heavy basket = (sum(orders.qty) - items.price) > 1',
    );
    expect(itemsLine).toContain(
      ') | semantic: metric: item count = count(*) on items; grain id; additive || metric: avg qty per item = total qty / item count || metric: qty minus count = total qty - item count',
    );
    expect(ordersLine).toContain('qty number | semantic: dimension: order qty band = ');
    expect(ordersLine).toContain(' || metric: total qty = sum(qty) on orders; grain id; additive');
    expect(ordersLine).toContain(`id number | semantic: metric: order lag = avg(date_diff('day', id, item_id)) on orders; grain id; non_additive`);
    expect(ordersLine).toContain(`, item_id number | semantic: metric: order lag = avg(date_diff('day', id, item_id)) on orders; grain id; non_additive`);
    expect(ordersLine).toContain(' || metric: running qty = cumulative total qty over order qty band (unbounded)');
    expect(ordersLine).toContain(' || metric: qty rank = rank() of total qty (desc) over partition by item name: select it and filter with having');
    expect(ordersLine).toContain(' || segment: large orders = qty > 1');
    expect(text).toContain('- orders.item_id -> items.id (many_to_one)');
    expect(text).not.toContain('Other semantic definitions:');
  });

  it('restates every rendered definition line verbatim in the schema block', () => {
    const guide = renderSemanticGuide({ ...inlineModel, ...DEFINITIONS });
    const text = inlineSchemaText(inlineModel, DEFINITIONS, NOTES);
    const definitions = guide.split('\n').filter((line) => line.startsWith('- ') && line.includes(' = ') && !line.includes(' (id: '));
    expect(definitions.length).toBeGreaterThanOrEqual(DEFINITIONS.metrics.length + DEFINITIONS.dimensions.length);
    for (const line of definitions) expect(text).toContain(line.slice(2));
  });

  it('renders the plain schema block when there are no definitions', () => {
    const text = inlineSchemaText(inlineModel, { dimensions: [], metrics: [], segments: [] }, NOTES);
    expect(text).toContain('Tables (SQLite, with inline semantic definitions):');
    expect(text).not.toContain('semantic:');
    expect(text).not.toContain('Other semantic definitions:');
    expect(text).toContain('- items(id number -- primary key');
  });

  it('collects definitions that anchor to nothing under a named section', () => {
    const definitions: AuthorDefinitions = {
      dimensions: [{ name: 'label', table: 'items', kind: 'categorical', expr: "'a' || 'b'" }],
      metrics: [
        { kind: 'ratio', name: 'loop a', numerator: 'loop b', denominator: 'loop b' },
        { kind: 'ratio', name: 'loop b', numerator: 'loop a', denominator: 'loop a' },
        { kind: 'cumulative', name: 'missing input', input: 'ghost', orderBy: 'd', frame: 'unbounded' },
        { kind: 'derived', name: 'constant', expr: '1 + 2' },
        {
          kind: 'expression',
          name: 'ghost lag',
          table: 'ghost',
          aggregation: 'avg',
          expression: { kind: 'date_diff', unit: 'day', from: 'a', to: 'b' },
          grain: ['id'],
          additivity: 'non_additive',
        },
        {
          kind: 'conversion',
          name: 'empty conv',
          table: 'orders',
          numerator: [],
          denominator: [],
          grain: ['id'],
        },
        {
          kind: 'conversion',
          name: 'ghost column conv',
          table: 'orders',
          numerator: [{ column: 'ghost.x', op: '>', value: 1 }],
          denominator: [],
          grain: ['id'],
        },
      ],
      segments: [{ name: 'empty', predicates: [] }],
    };
    const text = inlineSchemaText(inlineModel, definitions);
    expect(text).toContain('Other semantic definitions:\n- metric: loop a = loop b / loop b\n- metric: loop b = loop a / loop a\n- metric: missing input = cumulative ghost over d (unbounded)\n- metric: constant = 1 + 2\n- metric: ghost lag = ');
    // A definition with no column reference falls back to its table.
    const itemsLine = text.split('\n').find((line) => line.startsWith('- items(')) as string;
    expect(itemsLine).toContain(') | semantic: dimension: label = ');
    const ordersLine = text.split('\n').find((line) => line.startsWith('- orders(')) as string;
    expect(ordersLine).toContain(') | semantic: metric: empty conv = conversion on orders');
    expect(ordersLine).toContain(' || metric: ghost column conv = conversion on orders: count where ghost.x > 1 / count where ');
    expect(text).not.toContain('segment: empty');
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
      arms?: readonly BirdArmName[];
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
    expect(logs.slice(1)).toEqual(['arm schema: 2/3 (66.7%)', 'arm guide: 2/3 (66.7%)', 'arm inline: 2/3 (66.7%)']);
    expect(report.corpus).toBe('bird-dev');
    expect(report.criterion).toBe(SEMANTIC_BIRD_CRITERION);
    expect(report.verdict).toBe('not-supported');
    expect(report.verdicts).toEqual({ guide: 'not-supported', inline: 'not-supported' });
    expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(report.model).toBe('deepseek-chat');
    expect(report.slice).toEqual({ databases: ['shop'], questionIds: [1, 2, 3], digest: sliceDigest([question(1), question(2), question(3)]) });
    expect(report.unjudgeable).toEqual([]);
    expect(report.authoring).toHaveLength(1);
    expect(report.authoring[0]).toMatchObject({ db: 'shop', ok: true, attempts: 1, violations: [] });
    expect(report.authoring[0]?.guide).toContain('# Semantic model: shop');
    expect(report.authoring[0]?.inlineSchema).toContain('Tables (SQLite, with inline semantic definitions):');
    expect(report.authoring[0]?.definitions?.metrics[0]?.name).toBe('item count');

    const schema = report.arms[0];
    const guide = report.arms[1];
    const inline = report.arms[2];
    expect(schema?.arm).toBe('schema');
    expect(guide?.arm).toBe('guide');
    expect(inline?.arm).toBe('inline');
    expect(inline).toMatchObject({ total: 3, passed: 2 });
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
      { first: 'schema', second: 'inline', onlyFirst: 0, onlySecond: 0, both: 2, neither: 1, delta: 0, p: 1 },
      { first: 'guide', second: 'inline', onlyFirst: 0, onlySecond: 0, both: 2, neither: 1, delta: 0, p: 1 },
    ]);
    expect(report.negatives).toEqual([]);
    expect(report.tokens).toEqual({ promptTokens: 100 + 9 * 50, completionTokens: 30 + 9 * 5, cachedPromptTokens: 40 });
    expect(report.costYuan).toBeGreaterThan(0);
    // Author first, then one call per arm/question; the inline arm carries the annotated schema.
    expect(calls.filter(isAuthor)).toHaveLength(1);
    expect(calls.filter(isGuide)).toHaveLength(6);
    const inlineCalls = calls.filter((request) => contentOf(request).includes('definitions appear inline'));
    expect(inlineCalls).toHaveLength(3);
    for (const request of inlineCalls) {
      expect(contentOf(request)).toContain('| semantic: metric: item count = count(*) on items; grain id; additive');
      expect(contentOf(request)).not.toContain('# Semantic model:');
    }
    const guideCalls = calls.filter((request) => isGuide(request) && !contentOf(request).includes('definitions appear inline'));
    expect(guideCalls).toHaveLength(3);
    for (const request of guideCalls) expect(contentOf(request)).toContain('# Semantic model: shop');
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
    expect(report.arms[2]?.passed).toBe(6);
    expect(report.comparisons[0]).toMatchObject({ onlyFirst: 0, onlySecond: 6 });
    expect(report.verdict).toBe('lift-supported');
    expect(report.verdicts).toEqual({ guide: 'lift-supported', inline: 'lift-supported' });
  });

  it('reports verdicts per treatment arm, with the inline placement as the registered primary arm', async () => {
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
        return { text: content.includes('definitions appear inline') ? `select ${String(id)}` : `select wrong_${String(id)}` };
      },
      { questions, execute: executor(table) },
    );
    expect(report.arms.map((arm) => [arm.arm, arm.passed])).toEqual([
      ['schema', 0],
      ['guide', 0],
      ['inline', 6],
    ]);
    expect(report.verdicts).toEqual({ guide: 'not-supported', inline: 'lift-supported' });
    expect(report.verdict).toBe('lift-supported');
    const inlinePair = report.comparisons.find((entry) => entry.first === 'schema' && entry.second === 'inline');
    expect(inlinePair).toMatchObject({ onlyFirst: 0, onlySecond: 6 });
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
    expect(report.arms[2]?.passed).toBe(2);
    expect(report.negatives).toEqual([
      { questionId: 1, db: 'shop', arm: 'guide', reason: 'values', detail: 'result mismatch: values' },
      { questionId: 1, db: 'shop', arm: 'inline', reason: 'values', detail: 'result mismatch: values' },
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
    expect(report.authoring[0]?.inlineSchema).toBeUndefined();
    for (const arm of report.arms.slice(1)) {
      expect(arm.passed).toBe(0);
      expect(arm.cases.every((entry) => entry.reason === 'authoring-failed')).toBe(true);
      expect(arm.cases[0]?.error).toBe('authoring failed: UNKNOWN_COLUMN: items.nope');
      expect(arm.tokens).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    }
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
    expect(SEMANTIC_BIRD_ARMS).toEqual(['schema', 'guide', 'inline']);
    expect(report.authoring).toEqual([]);
    expect(report.verdict).toBe('not-measured');
    expect(report.verdicts).toEqual({});
    expect(report.arms).toHaveLength(1);
    expect(report.comparisons).toEqual([]);
    expect(report.negatives).toEqual([]);
    expect(calls.filter(isAuthor)).toHaveLength(0);
  });

  it('authors when only the inline arm is requested and records a not-measured verdict without a baseline', async () => {
    const { report, calls } = await run(
      (request) => {
        if (isAuthor(request)) return { text: VALID_AUTHOR };
        const content = contentOf(request);
        if (content.includes('Question: question 1?')) return { text: 'select 1' };
        return { text: content.includes('Question: question 2?') ? 'select 2' : 'select 3' };
      },
      {
        arms: ['inline'],
        execute: executor({
          ...OK_GOLD,
          'select 1': { ok: true, rows: [[1]] },
          'select 2': { ok: true, rows: [[2]] },
          'select 3': { ok: true, rows: [[3]] },
        }),
      },
    );
    expect(report.arms.map((entry) => entry.arm)).toEqual(['inline']);
    expect(report.authoring).toHaveLength(1);
    expect(report.verdicts).toEqual({ inline: 'not-measured' });
    expect(report.verdict).toBe('not-measured');
    expect(report.comparisons).toEqual([]);
    expect(calls.filter(isAuthor)).toHaveLength(1);
    expect(report.arms[0]?.cases.every((entry) => entry.passed)).toBe(true);
  });

  it('has no negatives and no comparisons with the guide arm alone', async () => {
    const { report } = await run((request) => (isAuthor(request) ? { text: VALID_AUTHOR } : { text: 'select 1' }), {
      arms: ['guide'],
      execute: executor({ ...OK_GOLD, 'select 1': { ok: true, rows: [[1]] } }),
    });
    expect(report.arms.map((entry) => entry.arm)).toEqual(['guide']);
    expect(report.comparisons).toEqual([]);
    expect(report.negatives).toEqual([]);
    expect(report.verdicts).toEqual({ guide: 'not-measured' });
    expect(report.verdict).toBe('not-measured');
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
      expect(report.arms[2]?.passed).toBe(6);
      expect(report.verdicts).toEqual({ guide: 'not-supported', inline: 'not-supported' });
      expect(report.negatives).toEqual([]);
      const written = JSON.parse(readFileSync(join(outDir, 'semantic-bird.json'), 'utf8')) as SemanticBirdReport;
      expect(written.slice.questionIds).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(written.corpusDigest).toMatch(/^[0-9a-f]{16}$/);

      const exit = await runCli({ dataDir: root, outDir, provider, arms: ['schema'], log: () => undefined });
      expect(exit).toBe(0);
      expect(existsSync(join(outDir, 'semantic-bird.json'))).toBe(true);
      const exitBoth = await runCli({ dataDir: root, outDir, provider, log: () => undefined });
      expect(exitBoth).toBe(0);
      // A treatment arm without the schema baseline: no pair summary, still a written artifact.
      const exitTreatmentOnly = await runCli({ dataDir: root, outDir, provider, arms: ['guide'], log: () => undefined });
      expect(exitTreatmentOnly).toBe(0);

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
