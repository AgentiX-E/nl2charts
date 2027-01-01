import { describe, expect, it } from 'vitest';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { enumeratePool } from '../eval/nvbench2/core/pool.js';
import type { ChartDraft, GroundingMap, SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales', 'profit', 'year'],
  types: { region: 'category', product: 'category', sales: 'quantitative', profit: 'quantitative', year: 'quantitative' },
  examples: { region: ['East', 'West'], product: ['Widget', 'Gadget'] },
};

const QUESTION = 'Show average sales by region per product for Widget with sales above 10 by year';
const GROUNDING: GroundingMap = groundingOf(QUESTION, SCHEMA);
const PLAIN: GroundingMap = groundingOf('Show the count by region', SCHEMA);

function sourcesOf(charts: readonly ChartDraft[], grounding: GroundingMap = GROUNDING, max?: number): string[] {
  return enumeratePool({ charts, schema: SCHEMA, grounding, ...(max === undefined ? {} : { max }) })
    .map((candidate) => candidate.source);
}

describe('pool — model charts first and deterministic identity', () => {
  it('keeps the model charts first with a stable id and signature', () => {
    const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = enumeratePool({ charts: [chart], schema: SCHEMA, grounding: GROUNDING });
    const first = pool[0];
    expect(first?.source).toBe('model');
    expect(first?.originRank).toBe(0);
    expect(first?.id).toMatch(/^c_[0-9a-f]{10}$/);
    expect(first?.signature).toContain('bar|');
    const again = enumeratePool({ charts: [chart], schema: SCHEMA, grounding: GROUNDING });
    expect(again.map((candidate) => candidate.id)).toEqual(pool.map((candidate) => candidate.id));
  });

  it('skips unreadable charts and returns nothing for non-positive max', () => {
    const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = enumeratePool({ charts: [null as unknown as ChartDraft, { mark: 'pie' }, chart], schema: SCHEMA, grounding: GROUNDING });
    expect(pool.filter((candidate) => candidate.source === 'model')).toHaveLength(1);
    expect(enumeratePool({ charts: [chart], schema: SCHEMA, grounding: GROUNDING, max: 0 })).toEqual([]);
  });

  it('deduplicates by signature and honours the pool ceiling', () => {
    const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const pool = enumeratePool({ charts: [chart, chart], schema: SCHEMA, grounding: GROUNDING });
    expect(new Set(pool.map((candidate) => candidate.signature)).size).toBe(pool.length);
    const capped = enumeratePool({ charts: [chart], schema: SCHEMA, grounding: GROUNDING, max: 2 });
    expect(capped).toHaveLength(2);
    expect(capped[0]?.source).toBe('model');
  });
});

describe('pool — controlled edits', () => {
  const barCount: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };

  it('adds the missing colour grouping to a count bar chart', () => {
    const pool = enumeratePool({ charts: [barCount], schema: SCHEMA, grounding: GROUNDING });
    const added = pool.find((candidate) => candidate.source === 'add-channel');
    expect(added?.chart).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'product' } },
    });
    expect(sourcesOf([barCount], groundingOf('Show the count by region', {
      columns: ['region'],
      types: { region: 'category' },
    }))).not.toContain('add-channel');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { field: 'product' }, y: { aggregate: 'count' }, color: { field: 'region' } } }]))
      .not.toContain('add-channel');
    expect(sourcesOf([{ mark: 'bar', encoding: { y: { aggregate: 'count' } } }])).not.toContain('add-channel');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { aggregate: 'count' }, y: { aggregate: 'count' } } }])).not.toContain('add-channel');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } }])).not.toContain('add-channel');
    expect(sourcesOf([{ mark: 'line', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } }])).not.toContain('add-channel');
  });

  it('replaces a field with the next grounded candidate in the same channel', () => {
    const pool = enumeratePool({ charts: [barCount], schema: SCHEMA, grounding: GROUNDING });
    const replaced = pool.filter((candidate) => candidate.source === 'replace');
    expect(replaced.length).toBeGreaterThan(0);
    expect(replaced.some((candidate) => (candidate.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['field'] === 'product')).toBe(true);
    expect(sourcesOf([{ mark: 'bar', encoding: { x: 'region' } }])).not.toContain('replace');
  });

  it('swaps compatible channels and mirrors rect and point axes', () => {
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const pool = enumeratePool({ charts: [line], schema: SCHEMA, grounding: GROUNDING });
    expect(pool.some((candidate) => candidate.source === 'swap')).toBe(true);
    const swapped = pool.find((candidate) => candidate.source === 'swap');
    expect((swapped?.chart['encoding'] as Record<string, unknown>)['x']).toEqual({ field: 'sales' });
    const rect: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const rectPool = enumeratePool({ charts: [rect], schema: SCHEMA, grounding: GROUNDING });
    expect(rectPool.some((candidate) => candidate.source === 'mirror')).toBe(true);
    expect(rectPool.some((candidate) => candidate.source === 'swap' && JSON.stringify(candidate.chart['encoding']) === JSON.stringify(rect['encoding']))).toBe(false);
    expect(sourcesOf([{ mark: 'point', encoding: { x: { field: 'region' } } }])).not.toContain('mirror');
    expect(sourcesOf([{ mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' } } }])).toContain('mirror');
  });

  it('skips swaps that would put a field on an incompatible channel', () => {
    const arc: ChartDraft = { mark: 'arc', encoding: { x: { field: 'region' }, theta: { field: 'sales' } } };
    const swaps = enumeratePool({ charts: [arc], schema: SCHEMA, grounding: GROUNDING })
      .filter((candidate) => candidate.source === 'swap');
    expect(swaps).toHaveLength(0);
  });

  it('sets an aggregate the question asks for, on y or theta', () => {
    const pool = enumeratePool({ charts: [barCount], schema: SCHEMA, grounding: GROUNDING });
    const agg = pool.find((candidate) => candidate.source === 'aggregate');
    expect(agg?.chart).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } },
    });
    const theta = enumeratePool({
      charts: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'product' } } }],
      schema: SCHEMA,
      grounding: GROUNDING,
    }).find((candidate) => candidate.source === 'aggregate');
    expect(theta?.chart).toEqual({
      mark: 'arc',
      encoding: { theta: { field: 'sales', aggregate: 'mean' }, color: { field: 'product' } },
    });
    expect(sourcesOf([barCount], PLAIN)).not.toContain('aggregate');
    expect(sourcesOf([{ mark: 'rect', encoding: { x: { field: 'region' }, color: { field: 'product' } } }])).not.toContain('aggregate');
    const count = enumeratePool({
      charts: [{ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } }],
      schema: SCHEMA,
      grounding: groundingOf('how many by region', SCHEMA),
    }).find((candidate) => candidate.source === 'aggregate');
    expect(count?.chart).toEqual({ mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } });
    expect(sourcesOf([barCount], groundingOf('average by region', {
      columns: ['region'],
      types: { region: 'category' },
    }))).not.toContain('aggregate');
  });

  it('adds a bin for a time cue and a filter for a numeric cue', () => {
    const pool = enumeratePool({ charts: [barCount], schema: SCHEMA, grounding: GROUNDING });
    const binned = pool.find((candidate) => candidate.source === 'transform');
    expect((binned?.chart['encoding'] as Record<string, Record<string, unknown>>)['x']?.['bin']).toEqual({ maxbins: 10 });
    const filtered = pool.find((candidate) => candidate.source === 'filter');
    expect(filtered?.chart['transform']).toEqual([{ filter: { field: 'sales', gt: 10 } }]);
    expect(sourcesOf([barCount], PLAIN)).not.toContain('transform');
    expect(sourcesOf([barCount], PLAIN)).not.toContain('filter');
    expect(sourcesOf([{ mark: 'bar', encoding: { y: { aggregate: 'count' }, color: { field: 'product' } } }])).not.toContain('transform');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { aggregate: 'count' }, y: { aggregate: 'count' } } }])).not.toContain('transform');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { aggregate: 'count' } } }])).not.toContain('transform');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } }], groundingOf('sales above 10', {
      columns: ['region'],
      types: { region: 'category' },
    }))).not.toContain('filter');
    expect(sourcesOf([{ mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } }, transform: 'x' as unknown as ChartDraft[] }])).toContain('filter');
    expect(sourcesOf([{
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'sales', gt: 10 } }, 'skip' as unknown as ChartDraft],
    }])).not.toContain('filter');
  });
});

describe('pool — numeric coercion of filter literals', () => {
  // A model writes a numeric filter as text ("9") about one time in twenty, and the corpus's gold
  // writes it as a number (9). The chart is the same chart; a literal that never matched is the
  // only thing between the pool and a hit.
  const base: ChartDraft = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'product' } } };

  function filterVariantsOf(transform: unknown): ChartDraft[] {
    return enumeratePool({
      charts: [{ ...base, transform } as unknown as ChartDraft],
      schema: SCHEMA,
      grounding: PLAIN,
    }).filter((candidate) => candidate.source === 'coerce').map((candidate) => candidate.chart);
  }

  function hasCoerced(variants: readonly ChartDraft[], transform: unknown): boolean {
    return variants.some((candidate) => JSON.stringify(candidate) === JSON.stringify({ ...base, transform }));
  }

  it('coerces numeric strings in oneOf and in comparison thresholds', () => {
    expect(hasCoerced(filterVariantsOf([{ filter: { field: 'region', oneOf: ['9', '15', '5'] } }]),
      [{ filter: { field: 'region', oneOf: [9, 15, 5] } }])).toBe(true);
    expect(hasCoerced(filterVariantsOf([{ filter: { field: 'sales', gt: '10', lte: ' 20 ' } }]),
      [{ filter: { field: 'sales', gt: 10, lte: 20 } }])).toBe(true);
    expect(hasCoerced(filterVariantsOf([{ filter: { field: 'year', equal: '2020' } }]),
      [{ filter: { field: 'year', equal: 2020 } }])).toBe(true);
  });

  it('leaves numbers, non-numeric strings and malformed filters alone', () => {
    expect(filterVariantsOf([{ filter: { field: 'sales', gt: 10 } }])).toEqual([]);
    expect(filterVariantsOf([{ filter: { field: 'region', oneOf: [1, 2] } }])).toEqual([]);
    expect(filterVariantsOf([{ filter: { field: 'region', oneOf: ['East', 'West'] } }])).toEqual([]);
    expect(filterVariantsOf([{ filter: { field: 'sales', gt: '' } }])).toEqual([]);
    expect(filterVariantsOf([{ filter: { field: 'sales', gt: 'many' } }])).toEqual([]);
    expect(filterVariantsOf([{ filter: 'skip' }, 'entry', { other: 1 }])).toEqual([]);
    expect(filterVariantsOf('not-an-array')).toEqual([]);
    expect(filterVariantsOf(undefined)).toEqual([]);
  });

  it('coerces the numeric members of a mixed oneOf and keeps the rest', () => {
    const mixed = filterVariantsOf([{ filter: { field: 'region', oneOf: ['2', 'East', '3'] } }, { filter: { field: 'sales', lt: '4' } }]);
    expect(hasCoerced(mixed, [
      { filter: { field: 'region', oneOf: [2, 'East', 3] } },
      { filter: { field: 'sales', lt: 4 } },
    ])).toBe(true);
  });
});

describe('pool — axis field enumeration (round 512)', () => {
  // PLAIN names only the region: every other column of SCHEMA is unmentioned, so any axis candidate
  // that places one of them is enumerating by channel type rather than by grounding.
  const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };

  function axisCharts(charts: readonly ChartDraft[], grounding: GroundingMap = PLAIN): ChartDraft[] {
    return enumeratePool({ charts, schema: SCHEMA, grounding })
      .filter((candidate) => candidate.source === 'axis')
      .map((candidate) => candidate.chart);
  }

  function channelField(candidate: ChartDraft, channel: string): unknown {
    return (candidate['encoding'] as Record<string, Record<string, unknown>>)[channel]?.['field'];
  }

  it('replaces an encoded field with every compatible column, including unmentioned ones', () => {
    const charts = axisCharts([chart]);
    const xFields = new Set(charts.map((candidate) => channelField(candidate, 'x')).filter((field) => field !== undefined));
    const yFields = new Set(charts.map((candidate) => channelField(candidate, 'y')).filter((field) => field !== undefined));
    // Every column is reachable once axis edits also seed from edited candidates (a swap puts
    // sales on x, so axis offers region back), and the unmentioned profit / year appear by type.
    expect(xFields).toEqual(new Set(['region', 'product', 'sales', 'profit', 'year']));
    expect(yFields).toEqual(new Set(['region', 'product', 'sales', 'profit', 'year']));
    expect(charts.some((candidate) => channelField(candidate, 'x') === 'profit')).toBe(true);
    expect(charts.some((candidate) => channelField(candidate, 'y') === 'year')).toBe(true);
  });

  it('keeps the channel type rules: color only takes categories, theta and size only quantitative', () => {
    const colored = axisCharts([{ mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'region' } } }]);
    expect(colored.some((candidate) => channelField(candidate, 'color') === 'product')).toBe(true);
    for (const candidate of colored) {
      const field = channelField(candidate, 'color');
      expect(SCHEMA.types[field as string]).toBe('category');
    }

    const arc = axisCharts([{ mark: 'arc', encoding: { theta: { field: 'sales' }, color: { field: 'region' } } }]);
    const thetaFields = new Set(arc.map((candidate) => channelField(candidate, 'theta')).filter((field) => field !== undefined));
    expect(thetaFields).toEqual(new Set(['sales', 'profit', 'year']));
    expect(arc.some((candidate) => channelField(candidate, 'theta') === 'profit')).toBe(true);

    const sized = axisCharts([{ mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' }, size: { field: 'sales' } } }]);
    const sizeFields = new Set(sized.map((candidate) => channelField(candidate, 'size')).filter((field) => field !== undefined));
    expect(sizeFields.has('profit')).toBe(true);
    expect(sizeFields.has('year')).toBe(true);
    expect(sizeFields.has('region')).toBe(false);
  });

  it('seeds axis edits from the edited candidates too, so an axis swap keeps depth-one edits', () => {
    const filtered: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { aggregate: 'count' } },
      transform: [{ filter: { field: 'sales', gt: 10 } }],
    };
    const charts = axisCharts([filtered], GROUNDING);
    expect(charts.some((candidate) => Array.isArray(candidate['transform'])
      && channelField(candidate, 'x') === 'profit')).toBe(true);
  });

  it('never displaces the model chart and yields nothing without an encoded field or a compatible column', () => {
    const capped = enumeratePool({ charts: [chart], schema: SCHEMA, grounding: PLAIN, max: 2 });
    expect(capped).toHaveLength(2);
    expect(capped.some((candidate) => candidate.source === 'axis')).toBe(false);
    expect(axisCharts([{ mark: 'bar', encoding: { y: { aggregate: 'count' } } }])).toEqual([]);
    expect(sourcesOf([{ mark: 'bar', encoding: { x: 'region' } }])).not.toContain('axis');
    // A single-column schema offers no other field to swap in.
    expect(enumeratePool({
      charts: [{ mark: 'bar', encoding: { x: { field: 'only' } } }],
      schema: { columns: ['only'], types: { only: 'category' } },
      grounding: groundingOf('only', { columns: ['only'], types: { only: 'category' } }),
    }).some((candidate) => candidate.source === 'axis')).toBe(false);
    // A quantitative channel with no other quantitative column to offer stays empty.
    const narrow: SchemaView = { columns: ['region', 'sales'], types: { region: 'category', sales: 'quantitative' } };
    const noSwap = enumeratePool({
      charts: [{ mark: 'arc', encoding: { theta: { field: 'sales' } } }],
      schema: narrow,
      grounding: groundingOf('sales', narrow),
    }).filter((candidate) => candidate.source === 'axis');
    expect(noSwap).toEqual([]);
  });

  it('defaults to the 64-slot ceiling and never truncates an axis pool below it', () => {
    const pool = enumeratePool({ charts: [chart], schema: SCHEMA, grounding: PLAIN });
    const full = enumeratePool({ charts: [chart], schema: SCHEMA, grounding: PLAIN, max: 1000 });
    expect(pool.length).toBe(full.length);
    expect(pool.length).toBeLessThanOrEqual(64);
  });
});
