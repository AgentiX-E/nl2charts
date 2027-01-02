import { describe, expect, it } from 'vitest';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { COMPOSED_POOL_MAX, enumerateComposedPool } from '../eval/nvbench2/core/pool-composed.js';
import {
  COMPLETE_FILTER_POOL_MAX,
  COMPLETE_POOL_MAX,
  enumerateCompletePool,
  synthesizedFiltersOf,
} from '../eval/nvbench2/core/pool-complete.js';
import { enumeratePoolFor } from '../eval/nvbench2/core/pool-mode.js';
import { isTemplateChart } from '../eval/nvbench2/core/template.js';
import { signatureOf } from '../eval/nvbench2/core/signature.js';
import type { ChartDraft, GroundingMap, SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales', 'profit', 'code', 'note'],
  types: {
    region: 'category',
    product: 'category',
    sales: 'quantitative',
    profit: 'quantitative',
    code: 'category',
    note: 'category',
  },
  examples: {
    region: ['East', 'West', 'North'],
    note: ['alpha note', 'beta note'],
    code: [1, 2, 3],
  },
};

const QUESTION = 'Display region and sales with product';

function completeOf(
  charts: readonly ChartDraft[],
  question: string = QUESTION,
  schema: SchemaView = SCHEMA,
  options: { max?: number; filters?: boolean } = {},
): ReturnType<typeof enumerateCompletePool> {
  const grounding: GroundingMap = groundingOf(question, schema);
  return enumerateCompletePool({ charts, schema, grounding, question, ...options });
}

function has(pool: ReturnType<typeof enumerateCompletePool>, chart: ChartDraft): boolean {
  const signature = signatureOf(chart);
  return pool.some((candidate) => candidate.signature === signature);
}

describe('complete pool — third wave colour-any and size-any', () => {
  const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };

  it('keeps the composed prefix byte for byte and stays deterministic', () => {
    const composed = enumerateComposedPool({
      charts: [bar],
      schema: SCHEMA,
      grounding: groundingOf(QUESTION, SCHEMA),
      question: QUESTION,
    });
    const pool = completeOf([bar]);
    expect(pool.slice(0, composed.length).map((entry) => entry.id)).toEqual(composed.map((entry) => entry.id));
    expect(pool.map((entry) => entry.id)).toEqual(completeOf([bar]).map((entry) => entry.id));
    expect(new Set(pool.map((entry) => entry.signature)).size).toBe(pool.length);
    expect(COMPLETE_POOL_MAX).toBe(200);
    expect(COMPLETE_FILTER_POOL_MAX).toBe(260);
  });

  it('adds colour from every unused category column regardless of grounding', () => {
    const plain: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = completeOf([plain], 'Count by region');
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'product' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'code' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'note' } } })).toBe(true);
    expect(pool.every((entry) => entry.source !== 'add-channel' || isTemplateChart(entry.chart, SCHEMA))).toBe(true);
  });

  it('adds count, sum and mean size on a point chart without one', () => {
    const point: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const pool = completeOf([point], 'Display region and sales as scatter points');
    expect(has(pool, { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { aggregate: 'count' } } })).toBe(true);
    expect(has(pool, { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { field: 'profit', aggregate: 'sum' } } })).toBe(true);
    expect(has(pool, { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { field: 'profit', aggregate: 'mean' } } })).toBe(true);
    // an existing size is left alone and non-point marks gain no size
    const sized: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { field: 'profit', aggregate: 'sum' } } };
    expect(completeOf([sized]).some((entry) => (entry.chart as { mark?: string }).mark === 'point'
      && JSON.stringify((entry.chart as { encoding?: unknown }).encoding).includes('"count"') && signatureOf(entry.chart) !== signatureOf(point))).toBe(false);
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    expect(completeOf([line]).every((entry) => {
      const shape = entry.chart as { mark?: string; encoding?: { size?: unknown } };
      return shape.mark !== 'line' || shape.encoding?.size === undefined;
    })).toBe(true);
  });

  it('honours the ceilings: zero and tiny caps, and never exceeds the composed ceiling', () => {
    expect(completeOf([bar], QUESTION, SCHEMA, { max: 0 })).toEqual([]);
    expect(completeOf([bar], QUESTION, SCHEMA, { max: 2 }).length).toBeLessThanOrEqual(2);
    expect(completeOf([bar], QUESTION, SCHEMA, { max: 999 }).length).toBeLessThanOrEqual(COMPLETE_POOL_MAX);
    expect(completeOf([bar], QUESTION, SCHEMA, { max: 999, filters: true }).length).toBeLessThanOrEqual(COMPLETE_FILTER_POOL_MAX);
    expect(completeOf([bar], QUESTION, SCHEMA, { max: 1, filters: true }).length).toBe(1);
    // a max already reached by the composed pool skips every generated wave
    const capped = completeOf([bar], QUESTION, SCHEMA, { max: COMPOSED_POOL_MAX });
    expect(capped.length).toBeLessThanOrEqual(COMPOSED_POOL_MAX);
  });

  it('dispatches every pool mode through enumeratePoolFor', () => {
    const grounding = groundingOf(QUESTION, SCHEMA);
    const input = { charts: [bar], schema: SCHEMA, grounding, question: QUESTION };
    expect(enumeratePoolFor('complete', input)).toEqual(completeOf([bar]));
    expect(enumeratePoolFor('complete-filter', input)).toEqual(completeOf([bar], QUESTION, SCHEMA, { filters: true }));
    expect(enumeratePoolFor('composed', input).length).toBeGreaterThan(0);
    expect(enumeratePoolFor('wide', input).length).toBeGreaterThan(0);
    expect(enumeratePoolFor('legacy', input).length).toBeGreaterThan(0);
  });
});

describe('synthesizedFiltersOf — the fourth-wave filter synthesis', () => {
  it('offers every numeric cue on grounded quantitative columns only', () => {
    const question = 'Show regions with sales at least 10 and profit at most 5';
    const grounding = groundingOf(question, SCHEMA);
    const filters = synthesizedFiltersOf(question, SCHEMA, grounding);
    expect(filters).toContainEqual({ field: 'sales', gte: 10 });
    expect(filters).toContainEqual({ field: 'profit', gte: 10 });
    expect(filters).toContainEqual({ field: 'sales', lte: 5 });
    expect(filters).toContainEqual({ field: 'profit', lte: 5 });
    // an ungrounded quantitative column never receives a cue filter, nor a category column
    const sparse: SchemaView = { columns: ['region', 'sales', 'profit'], types: { region: 'category', sales: 'quantitative', profit: 'quantitative' } };
    const sparseGrounding = groundingOf('Show sales at least 3', sparse);
    expect(synthesizedFiltersOf('Show sales at least 3', sparse, sparseGrounding)).toContainEqual({ field: 'sales', gte: 3 });
    expect(synthesizedFiltersOf('Show sales at least 3', sparse, sparseGrounding).some((filter) => filter['field'] === 'profit')).toBe(false);
  });

  it('builds a range for "between A and B" in ascending order and skips malformed pairs', () => {
    const question = 'Show sales between 30 and 10';
    const filters = synthesizedFiltersOf(question, SCHEMA, groundingOf(question, SCHEMA));
    expect(filters).toContainEqual({ field: 'sales', range: [10, 30] });
    // no grounded quantitative column: the range is skipped but the call still returns
    const noQuant: SchemaView = { columns: ['region'], types: { region: 'category' } };
    const text = 'Show region between 3 and 4';
    const categoryFilters = synthesizedFiltersOf(text, noQuant, groundingOf(text, noQuant));
    // a category-only schema yields the numeric-list oneOf but never a range filter
    expect(categoryFilters.some((filter) => filter['range'] !== undefined)).toBe(false);
    expect(categoryFilters).toContainEqual({ field: 'region', oneOf: [3, 4] });
  });

  it('builds a oneOf from matched example values and from numeric lists', () => {
    const question = 'Show region East, West, and sales 2, 7 or 9';
    const filters = synthesizedFiltersOf(question, SCHEMA, groundingOf(question, SCHEMA));
    expect(filters).toContainEqual({ field: 'region', oneOf: ['East', 'West'] });
    // numeric example values match through question tokens
    const numeric = 'Show products with code 1, 2 or 3';
    const numericFilters = synthesizedFiltersOf(numeric, SCHEMA, groundingOf(numeric, SCHEMA));
    expect(numericFilters).toContainEqual({ field: 'product', oneOf: [1, 2, 3] });
    expect(numericFilters).toContainEqual({ field: 'product', oneOf: ['1', '2', '3'] });
    // an example string shorter than three characters never matches
    const short: SchemaView = { ...SCHEMA, examples: { region: ['E', 'W'] } };
    expect(synthesizedFiltersOf('Show region E', short, groundingOf('Show region E', short))).toEqual([]);
    // a string example that is not named (or is a substring inside another word) never matches
    const none = 'Show region North';
    expect(synthesizedFiltersOf(none, SCHEMA, groundingOf(none, SCHEMA))).toEqual([]);
  });

  it('ignores degenerate numeric lists, non-finite bounds and temporal grounded columns', () => {
    const bare: SchemaView = { columns: ['region', 'sales'], types: { region: 'category', sales: 'quantitative' } };
    const repeated = 'Show sales 2 or 2';
    expect(synthesizedFiltersOf(repeated, bare, groundingOf(repeated, bare))).toEqual([]);
    const huge = `Show sales between ${'9'.repeat(400)} and 1`;
    const hugeFilters = synthesizedFiltersOf(huge, bare, groundingOf(huge, bare));
    expect(hugeFilters.some((filter) => filter['range'] !== undefined)).toBe(false);
    const temporal: SchemaView = { columns: ['moment', 'sales'], types: { moment: 'temporal', sales: 'quantitative' } };
    const timeline = 'Show moment 3, 4 or 5';
    const timelineFilters = synthesizedFiltersOf(timeline, temporal, groundingOf(timeline, temporal));
    expect(timelineFilters.some((filter) => filter['field'] === 'moment')).toBe(false);
  });

  it('deduplicates identical filters and tolerates a schema without examples', () => {
    const bare: SchemaView = { columns: ['region', 'sales'], types: { region: 'category', sales: 'quantitative' } };
    const question = 'Show sales between 5 and 9 between 5 and 9';
    const filters = synthesizedFiltersOf(question, bare, groundingOf(question, bare));
    expect(filters.filter((filter) => JSON.stringify(filter) === JSON.stringify({ field: 'sales', range: [5, 9] }))).toHaveLength(1);
  });
});

describe('complete pool — fourth filter wave', () => {
  it('adds both an appended and a replacing filter variant, gated by the template and deduplicated', () => {
    const model: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } },
      transform: [{ filter: { field: 'product', oneOf: ['Widget'] } }],
    };
    const question = 'Show sales at least 10 by region';
    const pool = completeOf([model], question, SCHEMA, { filters: true });
    const filterEntries = pool.filter((entry) => entry.source === 'filter');
    expect(filterEntries.length).toBeGreaterThan(0);
    // the model's draft carries its filter; the appended variant carries both, the replacing one only the new
    const appended = filterEntries.find((entry) => Array.isArray((entry.chart as { transform?: unknown[] }).transform)
      && ((entry.chart as { transform: unknown[] }).transform).length === 2);
    expect(appended).toBeDefined();
    const replaced = filterEntries.find((entry) => Array.isArray((entry.chart as { transform?: unknown[] }).transform)
      && ((entry.chart as { transform: unknown[] }).transform).length === 1
      && JSON.stringify((entry.chart as { transform: unknown[] }).transform[0]).includes('"gte":10'));
    expect(replaced).toBeDefined();
    expect(new Set(pool.map((entry) => entry.signature)).size).toBe(pool.length);
    for (const entry of pool) {
      if (entry.source !== 'model') expect(isTemplateChart(entry.chart, SCHEMA)).toBe(true);
    }
  });

  it('leaves output unchanged when no filter can be synthesized and respects a low filter ceiling', () => {
    const model: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } };
    const quiet = completeOf([model], 'Show region and sales', SCHEMA, { filters: true });
    expect(quiet.some((entry) => entry.source === 'filter')).toBe(false);
    const bounded = completeOf([model], 'Show sales at least 10 by region', SCHEMA, { filters: true, max: 5 });
    expect(bounded.length).toBeLessThanOrEqual(5);
    const filterCap = completeOf([model], 'Show sales at least 10 by region', SCHEMA, { filters: true, max: 1 });
    expect(filterCap.length).toBe(1);
  });

  it('stops the filter wave at every possible cap boundary', () => {
    const model: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } },
      transform: [{ filter: { field: 'product', oneOf: ['Widget'] } }],
    };
    const question = 'Show sales at least 10 between 1 and 2 by region with product';
    const full = completeOf([model], question, SCHEMA, { filters: true });
    expect(full.some((entry) => entry.source === 'filter')).toBe(true);
    for (let cap = 1; cap <= full.length; cap += 1) {
      const capped = completeOf([model], question, SCHEMA, { filters: true, max: cap });
      expect(capped.length).toBeLessThanOrEqual(cap);
    }
  });

  it('caps the filter wave at the complete-filter ceiling', () => {
    const model: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } };
    const pool = completeOf([model], 'Show sales at least 10 between 1 and 2 by region with product', SCHEMA, { filters: true, max: 999 });
    expect(pool.length).toBeLessThanOrEqual(COMPLETE_FILTER_POOL_MAX);
    expect(pool.some((entry) => entry.source === 'filter')).toBe(true);
  });
});
