/**
 * The axis reads the question, once.
 *
 * The axis was the table's first category for the whole life of this layer, and four rules that moved
 * it were priced and rejected: the named category (38 gains against 45 losses on dev), the widest
 * column of at most twelve values, the unique key, and the chart of ones. `GROUP BY` writes its key
 * first and the corpus drew its charts from those queries, so the column order is evidence — the
 * fourth rejection says a fifth rule needs "a new kind of evidence".
 *
 * There are two, and neither is a rule about which column is *widest* or *unique*:
 *
 *   1. the naming layer now has two tiers (round 304), so "the sentence names this column" no longer
 *      means "every word of its name is in the sentence" but "every word that is not a schema suffix";
 *   2. the second-column census (round 304) says *which channel* each one-column miss got wrong, and
 *      in 25 of the 53 nameable misses it was `x` — the axis — not the second grouping.
 *
 * With the quantifier the earlier rules lacked, the new rule is narrow: **when the sentence names
 * exactly one column, that column is the axis; otherwise the table's first column is.** On nvBench
 * 2.0's bar and line questions the axis reading goes 62.1% -> 70.5% on dev (+23 / -1) and 59.6% ->
 * 70.2% on test (+24 / -1), against 55 flips of 261 and 66 of 218 — so 206 questions on dev keep the
 * table's order, which is the `GROUP BY` evidence still deciding everywhere the sentence does not.
 */
import { describe, expect, it } from 'vitest';
import type { ChartIR } from '@agentix-e/nl2charts-spec';
import { toChartIR } from '../src/index.js';

type Row = Readonly<Record<string, unknown>>;

const field = (value: unknown): string | undefined => {
  const first = Array.isArray(value) ? (value[0] as unknown) : value;
  return (first as { field?: string } | undefined)?.field;
};

/** A key with one value per row, a product, a warehouse and a measure: the key comes first. */
const SHIPMENTS: readonly Row[] = [
  { shipment_id: 's1', product_id: 'hinge', warehouse: 'north', units: 4 },
  { shipment_id: 's2', product_id: 'hinge', warehouse: 'south', units: 6 },
  { shipment_id: 's3', product_id: 'latch', warehouse: 'north', units: 2 },
  { shipment_id: 's4', product_id: 'latch', warehouse: 'south', units: 8 },
  { shipment_id: 's5', product_id: 'handle', warehouse: 'north', units: 5 },
  { shipment_id: 's6', product_id: 'handle', warehouse: 'south', units: 3 },
];

/** Two columns one schema suffix apart: `product_id` and `product_name` say the same thing twice. */
const CATALOGUE: readonly Row[] = [
  { entry_id: 'e1', product_id: 'h1', product_name: 'hinge', channel: 'web', units: 4 },
  { entry_id: 'e2', product_id: 'h2', product_name: 'hinge', channel: 'store', units: 6 },
  { entry_id: 'e3', product_id: 'l1', product_name: 'latch', channel: 'web', units: 2 },
  { entry_id: 'e4', product_id: 'l2', product_name: 'latch', channel: 'store', units: 8 },
];

/** A month column and a region, so a line has an order to run along. */
const REVENUE: readonly Row[] = [
  { month: '2024-01', region: 'north', sales: 3 },
  { month: '2024-02', region: 'north', sales: 5 },
  { month: '2024-01', region: 'south', sales: 7 },
  { month: '2024-02', region: 'south', sales: 2 },
];

const axisOf = (ir: ChartIR): string | undefined => field(ir.encoding.x);

describe('a bar takes the axis the sentence names', () => {
  it('takes the one column the question names over the table’s first column', () => {
    const ir = toChartIR('the number of units for each product', SHIPMENTS, { mark: 'bar' });
    // `shipment_id` holds one value per row and used to be the axis; the question points at `product`.
    expect(axisOf(ir)).toBe('product_id');
  });

  it('reads the schema’s suffixes, so "product" reaches `product_id` through the second tier', () => {
    const ir = toChartIR('the number of units for each product', SHIPMENTS, { mark: 'bar' });
    // Every word of `product_id` is `product` and `id`, and the sentence says the first and not the
    // second — the tier round 304 added, asked here for the axis rather than for the series.
    expect(axisOf(ir)).toBe('product_id');
  });

  it('leaves the table’s order alone when the question names no column', () => {
    const ir = toChartIR('the number of units shipped', SHIPMENTS, { mark: 'bar' });
    expect(axisOf(ir)).toBe('shipment_id');
  });

  it('leaves the table’s order alone when the question names two columns in the same tier', () => {
    const ir = toChartIR('the number of units for each product and each shipment', SHIPMENTS, { mark: 'bar' });
    // Two candidates is not a choice: neither is spelled out, both are one suffix away, and the
    // sentence did not say which — so the `GROUP BY` order does.
    expect(axisOf(ir)).toBe('shipment_id');
  });

  it('cannot tell `product_id` from `product_name` when the sentence says only "product"', () => {
    const ir = toChartIR('the number of units for each product', CATALOGUE, { mark: 'bar' });
    // Both columns are one suffix away from the sentence's word, so neither is *the* column.
    expect(axisOf(ir)).toBe('entry_id');
  });

  it('leaves the table’s order alone when two columns are spelled out', () => {
    const ir = toChartIR('the number of units for each product name and channel', CATALOGUE, { mark: 'bar' });
    // The sentence spelled two names and no way to rank them, so the strict tier has no answer and
    // the looser one is not asked: it would answer `product_id` as well and pick whichever is first.
    expect(axisOf(ir)).toBe('entry_id');
  });

  it('prefers the exact spelling when one of two candidates is spelled out', () => {
    const ir = toChartIR('the number of units for each product name', CATALOGUE, { mark: 'bar' });
    expect(axisOf(ir)).toBe('product_name');
  });

  it('takes the second grouping from the columns the axis left', () => {
    const ir = toChartIR('the number of units for each product', SHIPMENTS, { mark: 'bar' });
    // `product_id` is the axis, so the series cannot be it: the table's next column is `shipment_id`.
    expect(axisOf(ir)).toBe('product_id');
    expect(field(ir.encoding.series)).toBe('shipment_id');
  });

  it('puts the two named columns on the two channels, whether or not one is spelled out', () => {
    const ir = toChartIR('the number of units for each product and warehouse', SHIPMENTS, { mark: 'bar' });
    // `warehouse` is spelled out and `product_id` is one suffix away, so the stricter tier decides the
    // axis; the second grouping then reaches `product_id` through the looser one. Neither is dropped.
    expect(axisOf(ir)).toBe('warehouse');
    expect(field(ir.encoding.series)).toBe('product_id');
  });
});

describe('the axis a line runs along keeps its own order', () => {
  it('keeps the ordered column even when the question names another one', () => {
    const ir = toChartIR('the sales by region each period', REVENUE, { mark: 'line' });
    // A line's axis is its timeline; a region is a series, and moving the axis there would draw the
    // regions in the order the table happens to enumerate them.
    expect(axisOf(ir)).toBe('month');
    expect(field(ir.encoding.series)).toBe('region');
  });

  it('takes the named column when the table carries nothing ordered', () => {
    const ir = toChartIR('the units for each product', SHIPMENTS, { mark: 'line' });
    expect(axisOf(ir)).toBe('product_id');
  });
});

describe('the marks whose first lane is not an axis do not move', () => {
  it('leaves a heatmap’s first lane to the table', () => {
    const ir = toChartIR('the units by product and warehouse on a heat map', SHIPMENTS, { mark: 'heatmap' });
    // The heatmap's two lanes are one decision, and the second one is the one that reads the
    // question; moving both would put the same column on both.
    expect(axisOf(ir)).toBe('shipment_id');
    expect(field(ir.encoding.y)).toBe('warehouse');
  });

  it('leaves a pie’s category to the cap and the question, as before', () => {
    const ir = toChartIR('the units for each product in a pie chart', SHIPMENTS, { mark: 'pie' });
    expect(field(ir.encoding.theta)).toBe('product_id');
  });
});
