import { describe, expect, it } from 'vitest';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { COMPOSED_POOL_MAX, enumerateComposedPool } from '../eval/nvbench2/core/pool-composed.js';
import { isTemplateChart } from '../eval/nvbench2/core/template.js';
import { signatureOf } from '../eval/nvbench2/core/signature.js';
import type { ChartDraft, GroundingMap, SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales', 'profit'],
  types: {
    region: 'category',
    product: 'category',
    sales: 'quantitative',
    profit: 'quantitative',
  },
  examples: { region: ['East', 'West'], product: ['Widget', 'Gadget'] },
};

const PLAIN = 'Display region and sales with product';

function composedOf(
  charts: readonly ChartDraft[],
  question: string = PLAIN,
  schema: SchemaView = SCHEMA,
  max?: number,
): ReturnType<typeof enumerateComposedPool> {
  const grounding: GroundingMap = groundingOf(question, schema);
  return enumerateComposedPool({ charts, schema, grounding, question, ...(max === undefined ? {} : { max }) });
}

function has(pool: ReturnType<typeof enumerateComposedPool>, chart: ChartDraft): boolean {
  const signature = signatureOf(chart);
  return pool.some((candidate) => candidate.signature === signature);
}

describe('composed pool — identity, determinism, template gate and ceilings', () => {
  const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };

  it('keeps model charts, drops non-model charts outside the chart grammar, and stays deterministic', () => {
    const oddModel: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } };
    const pool = composedOf([oddModel, bar], 'Count by region with product');
    expect(pool[0]?.chart).toEqual(oddModel);
    expect(pool[0]?.source).toBe('model');
    for (const entry of pool) {
      expect(entry.id).toMatch(/^c_[0-9a-f]{10}$/);
      expect(entry.originRank).toBeTypeOf('number');
      if (entry.source !== 'model') expect(isTemplateChart(entry.chart, SCHEMA)).toBe(true);
    }
    expect(new Set(pool.map((entry) => entry.signature)).size).toBe(pool.length);
    expect(pool.map((entry) => entry.id)).toEqual(composedOf([oddModel, bar], 'Count by region with product').map((entry) => entry.id));
  });

  it('drops invalid generated variants and preserves the legacy model-first order', () => {
    const pool = composedOf([bar], 'Count by region with product');
    expect(pool[0]?.chart).toEqual(bar);
    expect(pool[0]?.source).toBe('model');
    // The mark family's own point and boxplot rewrites of a counted bar keep the count y and are
    // gated; a point chart can only come from a base whose y is a raw field, never from the count.
    expect(pool.some((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'point'
      && JSON.stringify((entry.chart['encoding'] as Record<string, unknown>)['y']) === JSON.stringify({ aggregate: 'count' }))).toBe(false);
    expect(pool.some((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'boxplot'
      && JSON.stringify((entry.chart['encoding'] as Record<string, unknown>)['y']) === JSON.stringify({ aggregate: 'count' }))).toBe(false);
    expect(pool.some((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'line')).toBe(true);
  });

  it('honours ceilings and returns nothing at a non-positive cap', () => {
    expect(composedOf([bar], PLAIN, SCHEMA, 0)).toEqual([]);
    const two = composedOf([bar], PLAIN, SCHEMA, 2);
    expect(two).toHaveLength(2);
    expect(two.map((entry) => entry.id)).toEqual(composedOf([bar], PLAIN, SCHEMA).slice(0, 2).map((entry) => entry.id));
    expect(COMPOSED_POOL_MAX).toBe(120);
    const full = composedOf([bar], PLAIN);
    expect(full.length).toBeLessThanOrEqual(COMPOSED_POOL_MAX);
    expect(full.length).toBeGreaterThan(1);
    expect(composedOf([bar], PLAIN, SCHEMA, 1000).length).toBe(full.length);
    expect(composedOf([bar], PLAIN, SCHEMA, 1000).length).toBeLessThanOrEqual(COMPOSED_POOL_MAX);
    const columns = ['region', 'product', ...Array.from({ length: 30 }, (_, index) => `q${index}`)];
    const types: Record<string, 'category' | 'quantitative'> = { region: 'category', product: 'category' };
    for (let index = 0; index < 30; index += 1) types[`q${index}`] = 'quantitative';
    const rich = composedOf(
      [{ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'q0' }, color: { field: 'product' } } }],
      'Display region and q0 with product',
      { columns, types },
    );
    expect(rich.length).toBe(COMPOSED_POOL_MAX);
  });

  it('skips unreadable drafts and string-only channel specs without crashing', () => {
    const stringy: ChartDraft = { mark: 'line', encoding: { x: 'region', y: 'sales' } };
    const pool = composedOf([null as unknown as ChartDraft, { mark: 'bar' }, stringy], 'Region and sales');
    expect(pool.some((entry) => entry.source === 'model')).toBe(true);
    expect(new Set(pool.map((entry) => entry.signature)).size).toBe(pool.length);
  });
});

describe('composed pool — channel completion families', () => {
  it('adds category colours and a rect count colour, but never replaces an existing colour', () => {
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = composedOf([line], 'Count by region with product');
    expect(pool.some((entry) => entry.source === 'add-channel'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['color']?.['field'] === 'product')).toBe(true);
    const rect: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    expect(has(composedOf([rect], 'Display region sales country'), {
      mark: 'rect',
      encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { aggregate: 'count' } },
    })).toBe(true);
    const coloured: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'product' } } };
    expect(composedOf([coloured], 'Count by region product').some((entry) => entry.source === 'add-channel'
      && JSON.stringify((entry.chart['encoding'] as Record<string, unknown>)['color']) !== JSON.stringify({ field: 'product' }))).toBe(false);
  });

  it('adds size only to a point chart without size, offering count and quantitative sum/mean', () => {
    const point: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const pool = composedOf([point], 'Region and sales with profit');
    expect(has(pool, { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { aggregate: 'count' } } })).toBe(true);
    expect(pool.some((entry) => entry.source === 'add-channel'
      && JSON.stringify((entry.chart['encoding'] as Record<string, Record<string, unknown>>)['size']) === JSON.stringify({ field: 'profit', aggregate: 'mean' }))).toBe(true);
    expect(pool.some((entry) => entry.source === 'add-channel'
      && JSON.stringify((entry.chart['encoding'] as Record<string, Record<string, unknown>>)['size']) === JSON.stringify({ field: 'profit', aggregate: 'sum' }))).toBe(true);
    // A size field never repeats a field the same chart already encodes on another channel.
    expect(pool.some((entry) => {
      if (entry.source !== 'add-channel') return false;
      const encoding = entry.chart['encoding'] as Record<string, Record<string, unknown> | undefined>;
      const sizeField = encoding['size']?.['field'];
      if (typeof sizeField !== 'string') return false;
      return ['x', 'y', 'color'].some((channel) => encoding[channel]?.['field'] === sizeField);
    })).toBe(false);
    const sized: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { aggregate: 'count' } } };
    expect(composedOf([sized], 'Region sales').some((entry) => entry.source === 'add-channel'
      && JSON.stringify((entry.chart['encoding'] as Record<string, unknown>)['size']) !== JSON.stringify({ aggregate: 'count' }))).toBe(false);
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(composedOf([bar], 'Region sales').some((entry) => entry.source === 'add-channel'
      && (entry.chart['encoding'] as Record<string, unknown>)['size'] !== undefined)).toBe(false);
  });
});

describe('composed pool — aggregate editing families', () => {
  it('rewrites y aggregates, adds sum/mean and raw variants, and counts a rect colour', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = composedOf([bar], 'Display region and sales');
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'mean' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'product' } } })).toBe(true);
    const summed: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'sum' } } };
    expect(has(composedOf([summed], 'Display region profit'), {
      mark: 'line',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' } },
    })).toBe(true);
    const rect: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'product' }, color: { field: 'product' } } };
    expect(has(composedOf([rect], 'Display region product'), {
      mark: 'rect',
      encoding: { x: { field: 'region' }, y: { field: 'product' }, color: { aggregate: 'count' } },
    })).toBe(true);
  });

  it('deaggregates an x channel over every compatible column and edits theta on an arc', () => {
    const oddX: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region', aggregate: 'count' }, y: { field: 'sales' } } };
    const pool = composedOf([oddX], 'Display region and sales');
    expect(pool.some((entry) => entry.source === 'aggregate'
      && JSON.stringify((entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']) === JSON.stringify({ field: 'region' }))).toBe(true);
    expect(pool.some((entry) => entry.source === 'aggregate'
      && JSON.stringify((entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']) === JSON.stringify({ field: 'sales' }))).toBe(true);
    const arc: ChartDraft = { mark: 'arc', encoding: { color: { field: 'product' }, theta: { aggregate: 'count' } } };
    expect(has(composedOf([arc], 'Display product sales'), {
      mark: 'arc',
      encoding: { color: { field: 'product' }, theta: { field: 'sales', aggregate: 'mean' } },
    })).toBe(true);
  });
});

describe('composed pool — structural shape families', () => {
  it('changes marks within the template grammar and records the shape source', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const pool = composedOf([bar], 'Display region and sales');
    const line = pool.find((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'line');
    expect(line).toBeDefined();
    expect(line?.chart).toEqual({ mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    expect(pool.some((entry) => entry.source === 'shape' && (entry.chart as { mark?: string }).mark === 'point')).toBe(true);
    // A point or boxplot mark rewrite keeps the count y and is gated; only a raw-y base reaches
    // the point template, so no shape point or boxplot ever carries a counted y.
    const counted: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const countedPool = composedOf([counted], 'Display region and sales');
    for (const mark of ['point', 'boxplot'] as const) {
      expect(countedPool.some((entry) => entry.source === 'shape'
        && (entry.chart as { mark?: string }).mark === mark
        && JSON.stringify((entry.chart['encoding'] as Record<string, unknown>)['y']) === JSON.stringify({ aggregate: 'count' }))).toBe(false);
    }
    expect(countedPool.some((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'line')).toBe(true);
  });

  it('drops a colour channel on marks that do not require one, but never on rect or arc', () => {
    const point: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { field: 'product' } } };
    expect(has(composedOf([point], 'Display region sales product'), {
      mark: 'point',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
    })).toBe(true);
    const rect: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'product' }, color: { aggregate: 'count' } } };
    const rectPool = composedOf([rect], 'Display region product');
    expect(rectPool.some((entry) => entry.source === 'shape'
      && ((entry.chart as { mark?: string }).mark === 'rect' || (entry.chart as { mark?: string }).mark === 'arc')
      && (entry.chart['encoding'] as Record<string, unknown>)['color'] === undefined)).toBe(false);
    const arc: ChartDraft = { mark: 'arc', encoding: { color: { field: 'product' }, theta: { aggregate: 'count' } } };
    const arcPool = composedOf([arc], 'Display product');
    expect(arcPool.some((entry) => entry.source === 'shape'
      && ((entry.chart as { mark?: string }).mark === 'rect' || (entry.chart as { mark?: string }).mark === 'arc')
      && (entry.chart['encoding'] as Record<string, unknown>)['color'] === undefined)).toBe(false);
    const plain: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(composedOf([plain], 'Count by region').some((entry) => entry.source === 'shape')).toBe(true);
  });

  it('reshapes into rect, arc, boxplot and point templates from the fields already on the chart', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { field: 'product' } } };
    const pool = composedOf([bar], 'Display region sales product');
    expect(has(pool, { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { aggregate: 'count' } } })).toBe(true);
    // The colour category wins the arc's colour channel; the x category is the fallback.
    expect(has(pool, { mark: 'arc', encoding: { color: { field: 'product' }, theta: { field: 'sales' } } })).toBe(true);
    expect(has(pool, { mark: 'boxplot', encoding: { x: { field: 'region' }, y: { field: 'sales' } } })).toBe(true);
    const counted: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(has(composedOf([counted], 'Display region count'), {
      mark: 'arc',
      encoding: { color: { field: 'region' }, theta: { aggregate: 'count' } },
    })).toBe(true);
    // With no category column anywhere in the schema no arc template can be built.
    const numeric: SchemaView = {
      columns: ['sales', 'profit'],
      types: { sales: 'quantitative', profit: 'quantitative' },
    };
    const noCategory: ChartDraft = { mark: 'bar', encoding: { x: { field: 'sales' }, y: { field: 'profit' } } };
    expect(composedOf([noCategory], 'Display sales and profit', numeric).some((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'arc')).toBe(false);
    // An arc's colour can already supply the category and its y the measure.
    const arc: ChartDraft = { mark: 'arc', encoding: { color: { field: 'product' }, theta: { aggregate: 'count' } } };
    expect(composedOf([arc], 'Display product sales').some((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'arc')).toBe(false);
    // An existing rect is not rewritten by the rect reshape; a point chart can still receive the rect reshape.
    const rect: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'product' }, color: { aggregate: 'count' } } };
    expect(has(composedOf([rect], 'Display region product'), rect)).toBe(true);
  });

  it('keeps the transform list while reshaping', () => {
    const filtered: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { field: 'product' } },
      transform: [{ filter: { field: 'sales', gte: 2 } }],
    };
    const pool = composedOf([filtered], 'Display region sales product above 2');
    const rect = pool.find((entry) => entry.source === 'shape'
      && (entry.chart as { mark?: string }).mark === 'rect');
    expect(rect?.chart['transform']).toEqual([{ filter: { field: 'sales', gte: 2 } }]);
  });
});
