/**
 * r225 red-first tests: the seam between the zero-LLM recall primitives (r224) and the
 * product prompt. Before this seam the harness mapped vector recall to `table.column`
 * strings and computed coverage on them, while `buildAskMessages` filled "Likely columns"
 * from the lexical linker alone — the experimental best combination could not reach the
 * product prompt, which is the experiment/product split the tenth standing question asks
 * to close. These tests pin the shared pipeline: one column-text construction, one union,
 * one injection point, all opt-in and byte-identical when unused.
 */
import { describe, expect, it } from 'vitest';
import { createHashEmbeddingProvider } from '../packages/ai/src/embedding.js';
import type { EmbeddingProvider } from '../packages/ai/src/embedding.js';
import {
  buildAskMessages,
  columnRecallText,
  mergeLinkedColumns,
  vectorLinkedColumns,
} from '../packages/ai/src/index.js';
import type { LinkedColumn, SchemaTable } from '../packages/ai/src/index.js';

const SCHEMA: readonly SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'order_id', type: 'BIGINT', aliases: ['id'] },
      { name: 'region', type: 'VARCHAR', aliases: ['area'], samples: ['north', 'south'] },
      { name: 'amount', type: 'DECIMAL', aliases: ['revenue', 'sales'] },
    ],
  },
  {
    table: 'customers',
    columns: [
      { name: 'customer_id', type: 'BIGINT', aliases: ['id'] },
      { name: 'name', type: 'VARCHAR' },
    ],
  },
];

const hash: EmbeddingProvider = createHashEmbeddingProvider();

const linked = (table: string, column: string, score: number, recalledBy: readonly string[]): LinkedColumn => ({
  table, column, score, recalledBy,
});

describe('columnRecallText', () => {
  it('folds the id, aliases and samples into one indexed string', () => {
    const region = SCHEMA[0]!.columns[1]!;
    const text = columnRecallText(SCHEMA[0]!, region);
    expect(text).toContain('orders.region');
    expect(text).toContain('area');
    expect(text).toContain('north');
  });

  it('is the single source shared by the harness and the product recaller', () => {
    // The harness's columnDescription must be byte-identical to this; pin both here.
    const region = SCHEMA[0]!.columns[1]!;
    expect(columnRecallText(SCHEMA[0]!, region)).toBe('orders.region region area north south');
  });
});

describe('mergeLinkedColumns', () => {
  it('returns an empty list for no groups', () => {
    expect(mergeLinkedColumns()).toEqual([]);
  });

  it('preserves the first-seen order and de-duplicates by table.column', () => {
    const merged = mergeLinkedColumns(
      [linked('orders', 'region', 0.5, ['name'])],
      [linked('orders', 'region', 0.9, ['vector']), linked('orders', 'amount', 0.8, ['vector'])],
    );
    expect(merged.map((column) => `${column.table}.${column.column}`)).toEqual(['orders.region', 'orders.amount']);
  });

  it('unions recalledBy and sorts it deterministically on a duplicate', () => {
    const merged = mergeLinkedColumns(
      [linked('orders', 'region', 0.5, ['name'])],
      [linked('orders', 'region', 0.9, ['vector', 'alias'])],
    );
    expect(merged[0]!.recalledBy).toEqual(['alias', 'name', 'vector']);
  });

  it('keeps the first group score so ranks from different recallers are never summed', () => {
    const merged = mergeLinkedColumns(
      [linked('orders', 'region', 0.5, ['name'])],
      [linked('orders', 'region', 0.9, ['vector'])],
    );
    expect(merged[0]!.score).toBe(0.5);
  });

  it('does not mutate its input groups', () => {
    const first = [linked('orders', 'region', 0.5, ['name'])];
    mergeLinkedColumns(first, [linked('orders', 'region', 0.9, ['vector'])]);
    expect(first).toHaveLength(1);
    expect(first[0]!.recalledBy).toEqual(['name']);
  });
});

describe('vectorLinkedColumns', () => {
  it('returns LinkedColumns tagged with the vector recaller, highest score first', async () => {
    const result = await vectorLinkedColumns('show orders by region', SCHEMA, hash, { topK: 3, threshold: 0 });
    expect(result.length).toBeGreaterThan(0);
    expect(result.length).toBeLessThanOrEqual(3);
    expect(result.every((column) => column.recalledBy.includes('vector'))).toBe(true);
    for (let index = 1; index < result.length; index += 1) {
      expect(result[index - 1]!.score).toBeGreaterThanOrEqual(result[index]!.score);
    }
  });

  it('returns nothing for an empty schema without calling the provider', async () => {
    const boom: EmbeddingProvider = {
      id: 'boom', model: 'boom',
      async embed() { throw new Error('must not embed'); },
    };
    expect(await vectorLinkedColumns('anything', [], boom)).toEqual([]);
  });

  it('maps the recalled text back to the exact table.column id', async () => {
    const result = await vectorLinkedColumns('revenue by region', SCHEMA, hash, { topK: 5, threshold: 0 });
    const ids = new Set(SCHEMA.flatMap((table) => table.columns.map((column) => `${table.table}.${column.name}`)));
    for (const column of result) expect(ids.has(`${column.table}.${column.column}`)).toBe(true);
  });

  it('returns nothing for a question with no word grams', async () => {
    expect(await vectorLinkedColumns('12345 67890', SCHEMA, hash)).toEqual([]);
  });
});

describe('buildAskMessages with extraLinked', () => {
  const base = { question: 'show orders by region', schema: SCHEMA, prompt: { dialect: 'SQLite' as const } };

  it('is byte-identical to the lexical prompt when extraLinked is absent', () => {
    const without = buildAskMessages(base);
    const explicitEmpty = buildAskMessages({ ...base, extraLinked: [] });
    expect(explicitEmpty.messages).toEqual(without.messages);
  });

  it('injects recall columns into the Likely columns hint', () => {
    const without = buildAskMessages(base);
    const extra = [linked('customers', 'name', 0.9, ['vector'])];
    const withRecall = buildAskMessages({ ...base, extraLinked: extra });
    expect(withRecall.messages[1]!.content).toContain('customers.name');
    expect(withRecall.messages[1]!.content).not.toBe(without.messages[1]!.content);
  });

  it('merges recall columns with the lexical hint rather than replacing it', () => {
    const lexical = buildAskMessages(base).linked;
    const extra = [linked('customers', 'name', 0.9, ['vector'])];
    const withRecall = buildAskMessages({ ...base, extraLinked: extra });
    expect(withRecall.linked.length).toBeGreaterThanOrEqual(lexical.length);
    const ids = withRecall.linked.map((column) => `${column.table}.${column.column}`);
    expect(ids).toContain('customers.name');
    for (const column of lexical) expect(ids).toContain(`${column.table}.${column.column}`);
  });

  it('reports the merged recallers on a column present in both arms', () => {
    const lexical = buildAskMessages(base).linked;
    const shared = lexical[0];
    expect(shared).toBeDefined();
    const extra = [linked(shared!.table, shared!.column, 0.9, ['vector'])];
    const merged = buildAskMessages({ ...base, extraLinked: extra }).linked
      .find((column) => column.table === shared!.table && column.column === shared!.column);
    expect(merged!.recalledBy).toContain('vector');
  });

  it('ignores the injected recaller when linking is explicitly off', () => {
    const extra = [linked('customers', 'name', 0.9, ['vector'])];
    const off = buildAskMessages({ ...base, linking: false, extraLinked: extra });
    expect(off.linked).toEqual([]);
    expect(off.messages[1]!.content).toContain('Use the schema above.');
    expect(off.messages[1]!.content).not.toContain('customers.name');
  });

  it('shows the hint from recall columns even when the lexical linker matched nothing', () => {
    const extra = [linked('customers', 'name', 0.9, ['vector'])];
    const built = buildAskMessages({ ...base, question: 'zzz qqq', extraLinked: extra });
    expect(built.messages[1]!.content).toContain('Likely columns: customers.name');
  });
});
