import { describe, expect, it } from 'vitest';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { enumeratePool } from '../eval/nvbench2/core/pool.js';
import { enumerateWidePool, WIDE_POOL_MAX } from '../eval/nvbench2/core/pool-wide.js';
import { signatureOf } from '../eval/nvbench2/core/signature.js';
import { CANDIDATE_SOURCES, type ChartDraft, type GroundingMap, type SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales', 'profit', 'year', 'country', 'asset_id'],
  types: {
    region: 'category',
    product: 'category',
    sales: 'quantitative',
    profit: 'quantitative',
    year: 'temporal',
    country: 'category',
    asset_id: 'category',
  },
  examples: { region: ['East', 'West'], product: ['Widget', 'Gadget'] },
};

const PLAIN = 'Display region and sales with country and product';

function poolOf(
  charts: readonly ChartDraft[],
  question: string,
  schema: SchemaView = SCHEMA,
  max?: number,
): ReturnType<typeof enumerateWidePool> {
  const grounding: GroundingMap = groundingOf(question, schema);
  return enumerateWidePool({ charts, schema, grounding, question, ...(max === undefined ? {} : { max }) });
}

function legacyOf(charts: readonly ChartDraft[], question: string, schema: SchemaView = SCHEMA): ReturnType<typeof enumeratePool> {
  return enumeratePool({ charts, schema, grounding: groundingOf(question, schema) });
}

function has(pool: ReturnType<typeof enumerateWidePool>, chart: ChartDraft): boolean {
  const signature = signatureOf(chart);
  return pool.some((candidate) => candidate.signature === signature);
}

describe('wide pool — legacy first, identity, determinism and ceilings', () => {
  const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };

  it('keeps the legacy candidates first and appends the wider families deterministically', () => {
    const question = 'Sort region by sales highest first with country and product';
    const pool = poolOf([line], question);
    const legacy = legacyOf([line], question);
    expect(pool.slice(0, legacy.length).map((entry) => entry.id)).toEqual(legacy.map((entry) => entry.id));
    expect(pool.length).toBeGreaterThan(legacy.length);
    expect(pool.map((entry) => entry.id)).toEqual(poolOf([line], question).map((entry) => entry.id));
    expect(new Set(pool.map((entry) => entry.signature)).size).toBe(pool.length);
    for (const entry of pool) {
      expect(entry.id).toMatch(/^c_[0-9a-f]{10}$/);
      expect(CANDIDATE_SOURCES).toContain(entry.source);
      expect(entry.originRank).toBe(0);
    }
    const added = pool.slice(legacy.length);
    expect(added.some((entry) => entry.source === 'add-channel')).toBe(true);
    expect(added.some((entry) => entry.source === 'aggregate')).toBe(true);
    expect(added.some((entry) => entry.source === 'transform')).toBe(true);
    expect(added.some((entry) => entry.source === 'axis')).toBe(true);
  });

  it('refuses a non-positive ceiling, stops at a small ceiling inside the legacy pool, and caps at WIDE_POOL_MAX', () => {
    expect(poolOf([line], PLAIN, SCHEMA, 0)).toEqual([]);
    const legacy = legacyOf([line], PLAIN);
    const small = poolOf([line], PLAIN, SCHEMA, 2);
    expect(small).toHaveLength(2);
    expect(small.map((entry) => entry.id)).toEqual(legacy.slice(0, 2).map((entry) => entry.id));
    const full = poolOf([line], PLAIN);
    expect(WIDE_POOL_MAX).toBe(80);
    expect(full.length).toBeLessThanOrEqual(WIDE_POOL_MAX);
    expect(poolOf([line], PLAIN, SCHEMA, 1000).length).toBe(full.length);
    // A wide pool that would exceed the default ceiling stops adding once the ceiling is reached.
    const columns = ['region', ...Array.from({ length: 100 }, (_, index) => `q${index}`)];
    const types: Record<string, 'category' | 'quantitative'> = { region: 'category' };
    for (let index = 0; index < 100; index += 1) types[`q${index}`] = 'quantitative';
    const rich = poolOf([line], 'Sort region by q0 highest first', { columns, types });
    expect(rich.length).toBe(WIDE_POOL_MAX);
  });

  it('skips unreadable charts and lets a wide candidate that equals a legacy one keep one slot', () => {
    const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = poolOf([null as unknown as ChartDraft, { mark: 'pie', encoding: { x: { field: 'region' } } }, chart], 'Show the count by region for product');
    expect(new Set(pool.map((entry) => entry.signature)).size).toBe(pool.length);
    // The legacy add-channel already adds colour product on a count bar; the wide add-colour must not repeat it.
    expect(pool.filter((entry) => entry.signature === signatureOf({
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'product' } },
    }))).toHaveLength(1);
  });

  it('ignores string channel specs in the record-only edit families', () => {
    const chart: ChartDraft = { mark: 'line', encoding: { x: 'region', y: 'sales' } };
    const pool = poolOf([chart], 'Display region and sales');
    // No crash and no record-only edit from a string channel; only the colour add reads presence.
    expect(pool.length).toBeGreaterThanOrEqual(1);
    expect(pool.some((entry) => entry.source === 'add-channel')).toBe(true);
    for (const entry of pool) {
      expect(['model', 'add-channel']).toContain(entry.source);
    }
  });
});

describe('wide pool — add-colour family', () => {
  it('adds the heat-map cell count to a rect and unused category fields', () => {
    const rect: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { field: 'sales' } } };
    const pool = poolOf([rect], 'Display the distribution of region and sales');
    expect(has(pool, { mark: 'rect', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { field: 'sales' }, color: { aggregate: 'count' } } })).toBe(true);
    expect(pool.some((entry) => entry.source === 'add-channel'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['color']?.['field'] === 'country')).toBe(true);
  });

  it('adds a category field on non-bar marks, skips used columns and keeps an existing colour', () => {
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(has(poolOf([line], 'Count by region for product'), {
      mark: 'line',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'product' } },
    })).toBe(true);
    const point: ChartDraft = { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'product' } } };
    expect(poolOf([point], 'Region and product').some((entry) => entry.source === 'add-channel'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['color']?.['field'] === 'product')).toBe(false);
    const coloured: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'product' } } };
    expect(poolOf([coloured], 'Count by region for product').some((entry) => entry.source === 'add-channel'
      && JSON.stringify((entry.chart['encoding'] as Record<string, unknown>)['color']) !== JSON.stringify({ field: 'product' }))).toBe(false);
  });
});

describe('wide pool — aggregate edit family', () => {
  it('offers sum and mean from a bare count on y and theta without an aggregate cue', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = poolOf([bar], 'Display region and sales');
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } })).toBe(true);
    const arc: ChartDraft = { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product' } } };
    expect(has(poolOf([arc], 'Display product and sales'), {
      mark: 'arc',
      encoding: { theta: { field: 'sales', aggregate: 'mean' }, color: { field: 'product' } },
    })).toBe(true);
  });

  it('offers count from a quantitative y without an aggregate, and skips categorical y', () => {
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const pool = poolOf([line], 'Display region and sales');
    expect(has(pool, { mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } })).toBe(true);
    expect(has(pool, { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } })).toBe(true);
    const cat: ChartDraft = { mark: 'point', encoding: { x: { field: 'sales' }, y: { field: 'product' } } };
    expect(poolOf([cat], 'Display product and sales').some((entry) => entry.source === 'aggregate'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['y']?.['aggregate'] !== undefined)).toBe(false);
  });

  it('does not put an aggregate edit on x and keeps the current aggregate as the sum/mean reference', () => {
    const point: ChartDraft = { mark: 'point', encoding: { x: { field: 'sales' }, y: { field: 'profit' } } };
    const pool = poolOf([point], 'Display sales and profit');
    expect(pool.some((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['aggregate'] !== undefined)).toBe(false);
    const mean: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } };
    const meanPool = poolOf([mean], 'Display region and sales');
    expect(has(meanPool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'mean' } } })).toBe(true);
    expect(has(meanPool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'sum' } } })).toBe(true);
    expect(has(meanPool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } })).toBe(true);
  });

  it('falls back to a grounded quantitative column when an aggregate-only channel needs a field, and stays silent with none', () => {
    const narrow: SchemaView = { columns: ['region', 'product'], types: { region: 'category', product: 'category' } };
    const arc: ChartDraft = { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product' } } };
    const pool = poolOf([arc], 'Region and product', narrow);
    expect(pool.some((entry) => entry.source === 'aggregate'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['theta']?.['aggregate'] !== undefined)).toBe(false);
  });
});

describe('wide pool — bin and timeUnit edit families', () => {
  it('bins quantitative and temporal x and y without a time cue, and skips existing bins, aggregates and categories', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    expect(has(poolOf([bar], 'Display region and sales'), {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales', bin: { maxbins: 10 } } },
    })).toBe(true);
    const point: ChartDraft = { mark: 'point', encoding: { x: { field: 'year' }, y: { field: 'profit' } } };
    expect(has(poolOf([point], 'Display year and profit'), {
      mark: 'point',
      encoding: { x: { field: 'year', bin: { maxbins: 10 } }, y: { field: 'profit' } },
    })).toBe(true);
    const binned: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', bin: { maxbins: 10 } } } };
    const again = poolOf([binned], 'Display region and sales');
    expect(again.filter((entry) => entry.signature === signatureOf(binned))).toHaveLength(1);
    const agg: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } };
    expect(poolOf([agg], 'Display region and sales').some((entry) => entry.source === 'transform'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['y']?.['bin'] !== undefined)).toBe(false);
    const cat: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'product', aggregate: 'count' } } };
    expect(poolOf([cat], 'Display region and product').some((entry) => entry.source === 'transform'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['bin'] !== undefined)).toBe(false);
  });

  it('adds year to a x named year or a temporal x with a year cue, and skips aggregates, existing units and other fields', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'year' }, y: { aggregate: 'count' } } };
    const pool = poolOf([bar], 'Display the count by year');
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'year', timeUnit: 'year' }, y: { aggregate: 'count' } } })).toBe(true);
    const numericYear: SchemaView = { ...SCHEMA, types: { ...SCHEMA.types, year: 'quantitative' } };
    expect(has(poolOf([bar], 'Display by year', numericYear), {
      mark: 'bar',
      encoding: { x: { field: 'year', timeUnit: 'year' }, y: { aggregate: 'count' } },
    })).toBe(true);
    const dated: SchemaView = {
      ...SCHEMA,
      columns: [...SCHEMA.columns, 'invoicedate'],
      types: { ...SCHEMA.types, invoicedate: 'temporal' },
    };
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'invoicedate' }, y: { field: 'sales' } } };
    expect(has(poolOf([line], 'Sales by year', dated), {
      mark: 'line',
      encoding: { x: { field: 'invoicedate', timeUnit: 'year' }, y: { field: 'sales' } },
    })).toBe(true);
    expect(poolOf([line], 'Sales by month', dated).some((entry) => entry.source === 'transform'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['timeUnit'] !== undefined)).toBe(false);
    const unit: ChartDraft = { mark: 'bar', encoding: { x: { field: 'year', timeUnit: 'year' }, y: { aggregate: 'count' } } };
    expect(poolOf([unit], 'Count by year').filter((entry) => entry.signature === signatureOf(unit))).toHaveLength(1);
    const aggX: ChartDraft = { mark: 'line', encoding: { x: { field: 'year', aggregate: 'mean' }, y: { field: 'sales' } } };
    expect(poolOf([aggX], 'Sales by year').some((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['timeUnit'] !== undefined)).toBe(false);
    const noYear: ChartDraft = { mark: 'line', encoding: { x: { field: 'sales' }, y: { field: 'profit' } } };
    expect(poolOf([noYear], 'Sales by year').some((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['timeUnit'] !== undefined)).toBe(false);
    const fieldlessX: ChartDraft = { mark: 'line', encoding: { x: { aggregate: 'count' }, y: { field: 'sales' } } };
    expect(poolOf([fieldlessX], 'Sales by year').some((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['timeUnit'] !== undefined)).toBe(false);
  });
});

describe('wide pool — sort edit family', () => {
  it('adds y-direction sorts on x only when the question asks for an order, keeping other x options', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const ordered = poolOf([bar], 'Sort region by sales highest first');
    expect(has(ordered, { mark: 'bar', encoding: { x: { field: 'region', sort: '-y' }, y: { field: 'sales' } } })).toBe(true);
    expect(has(ordered, { mark: 'bar', encoding: { x: { field: 'region', sort: 'y' }, y: { field: 'sales' } } })).toBe(true);
    expect(poolOf([bar], 'Display region and sales').some((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['sort'] !== undefined)).toBe(false);
    const binned: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { field: 'sales' } } };
    expect(has(poolOf([binned], 'Sort by sales'), {
      mark: 'bar',
      encoding: { x: { field: 'region', bin: { maxbins: 10 }, sort: 'y' }, y: { field: 'sales' } },
    })).toBe(true);
  });

  it('adds theta-direction sorts on an arc colour, skips existing sorts and lone axes', () => {
    const arc: ChartDraft = { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product' } } };
    const pool = poolOf([arc], 'Rank product by amount');
    expect(has(pool, { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product', sort: '-theta' } } })).toBe(true);
    expect(has(pool, { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product', sort: 'theta' } } })).toBe(true);
    const sorted: ChartDraft = { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product', sort: 'theta' } } };
    expect(poolOf([sorted], 'Rank product by amount').filter((entry) => entry.signature === signatureOf(sorted))).toHaveLength(1);
    const onlyX: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' } } };
    expect(poolOf([onlyX], 'Rank by region').some((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['sort'] !== undefined)).toBe(false);
  });
});

describe('wide pool — oneOf filter edit family', () => {
  it('builds numeric and string oneOf filters from a stated list on grounded columns', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'asset_id' }, y: { aggregate: 'count' } } };
    const pool = poolOf([bar], 'Create a heat map for asset identifiers 9, 15, or 5.');
    expect(has(pool, {
      mark: 'bar',
      encoding: { x: { field: 'asset_id' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'asset_id', oneOf: [9, 15, 5] } }],
    })).toBe(true);
    expect(has(pool, {
      mark: 'bar',
      encoding: { x: { field: 'asset_id' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'asset_id', oneOf: ['9', '15', '5'] } }],
    })).toBe(true);
    expect(pool.some((entry) => entry.source === 'filter')).toBe(true);
  });

  it('skips grounded columns of a temporal type, uses example values named in the question, and merges transforms', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(has(poolOf([bar], 'Compare East and West regions by sales and count'), {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'region', oneOf: ['East', 'West'] } }],
    })).toBe(true);
    const existing: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } }, transform: [{ filter: { field: 'sales', gt: 10 } }] };
    expect(has(poolOf([existing], 'Compare East and West regions with sales above 10'), {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'sales', gt: 10 } }, { filter: { field: 'region', oneOf: ['East', 'West'] } }],
    })).toBe(true);
    const dated: SchemaView = { ...SCHEMA, columns: ['year', 'asset_id'], types: { year: 'temporal', asset_id: 'category' } };
    const pool = poolOf(
      [{ mark: 'bar', encoding: { x: { field: 'asset_id' }, y: { aggregate: 'count' } } }],
      'Asset identifiers 9, 15, or 5 by year',
      dated,
    );
    expect(pool.some((entry) => entry.source === 'filter'
      && (entry.chart['transform'] as Array<{ filter: { field: string } }>)[0]?.filter.field === 'year')).toBe(false);
  });

  it('does nothing without a stated list, with a single number, or without examples on the schema', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(poolOf([bar], 'Show the count by region').some((entry) => entry.source === 'filter')).toBe(false);
    expect(poolOf([bar], 'Show East by count').some((entry) => entry.source === 'filter')).toBe(false);
    expect(poolOf([bar], 'Show the count for 5').some((entry) => entry.source === 'filter')).toBe(false);
    expect(poolOf([bar], 'Show the count for 5, 5').some((entry) => entry.source === 'filter')).toBe(false);
    const bare: SchemaView = { columns: ['region', 'asset_id'], types: { region: 'category', asset_id: 'category' } };
    expect(poolOf([{ mark: 'bar', encoding: { x: { field: 'asset_id' }, y: { aggregate: 'count' } } }],
      'Asset identifiers by region', bare).some((entry) => entry.source === 'filter')).toBe(false);
  });
});

describe('wide pool — axis edit family', () => {
  it('gives a fieldless count channel a field, including sum/mean combinations over unused quantitative columns', () => {
    const arc: ChartDraft = { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product' } } };
    const pool = poolOf([arc], 'Display product and sales by country');
    expect(has(pool, { mark: 'arc', encoding: { theta: { field: 'sales' }, color: { field: 'product' } } })).toBe(true);
    expect(has(pool, { mark: 'arc', encoding: { theta: { field: 'sales', aggregate: 'mean' }, color: { field: 'product' } } })).toBe(true);
    expect(has(pool, { mark: 'arc', encoding: { theta: { field: 'region' }, color: { field: 'product' } } })).toBe(true);
    expect(has(pool, { mark: 'arc', encoding: { theta: { field: 'profit' }, color: { field: 'product' } } })).toBe(true);
    expect(pool.some((entry) => entry.source === 'axis'
      && (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['theta']?.['field'] === 'product')).toBe(false);
  });

  it('combines a y or theta field swap with aggregates and skips incompatible columns', () => {
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const pool = poolOf([bar], 'Display region and sales with profit');
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'mean' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'country' } } })).toBe(true);
    expect(has(pool, { mark: 'bar', encoding: { x: { field: 'country' }, y: { field: 'sales' } } })).toBe(true);
    const mean: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } };
    const meanPool = poolOf([mean], 'Display region and sales with profit');
    expect(has(meanPool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'mean' } } })).toBe(true);
    expect(has(meanPool, { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'sum' } } })).toBe(true);
    expect(meanPool.some((entry) => {
      const y = (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['y'];
      return y?.['field'] === 'country' && y?.['aggregate'] === 'sum';
    })).toBe(false);
    const arc: ChartDraft = { mark: 'arc', encoding: { theta: { field: 'sales' }, color: { field: 'product' } } };
    expect(has(poolOf([arc], 'Display product and sales with profit'), {
      mark: 'arc',
      encoding: { theta: { field: 'profit', aggregate: 'sum' }, color: { field: 'product' } },
    })).toBe(true);
  });

  it('keeps a count aggregate on a quantitative column, gives a single-column theta no plain swap, and leaves an aggregated x alone', () => {
    const counted: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'count' } } };
    expect(has(poolOf([counted], 'Display region and sales with profit'), {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'profit', aggregate: 'count' } },
    })).toBe(true);
    const narrow: SchemaView = { columns: ['sales'], types: { sales: 'quantitative' } };
    const single = enumerateWidePool({
      charts: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'sales' } } }],
      schema: narrow,
      grounding: groundingOf('sales', narrow),
      question: 'sales',
    });
    const thetas = single.map((entry) => (entry.chart['encoding'] as Record<string, Record<string, unknown>>)['theta']);
    expect(thetas.every((theta) => theta?.['field'] === undefined || theta?.['aggregate'] !== undefined)).toBe(true);
    expect(thetas.some((theta) => theta?.['field'] === 'sales' && theta?.['aggregate'] === 'mean')).toBe(true);
    const xAgg: ChartDraft = { mark: 'bar', encoding: { x: { field: 'sales', aggregate: 'mean' }, y: { field: 'region' } } };
    const xPool = poolOf([xAgg], 'Display region and sales');
    expect(xPool.length).toBeGreaterThanOrEqual(1);
    // The wide x swap never runs when x carries an aggregate; the legacy axis copies keep their aggregate.
    expect(xPool.filter((entry) => entry.source === 'model')).toHaveLength(1);
  });
});
