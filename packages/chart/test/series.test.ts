/**
 * The second grouping: a table with two categories is one mark per group, not two rows over one bar.
 *
 * A chart of `region, channel, orders` was drawn as one series over every row, so two rows sharing a
 * region and differing only in channel were drawn in the same place — the collision the linter has
 * named since round 299 (`measure-without-aggregate`, "two rows draw in the same bar") — and the
 * second category was dropped on the floor. nvBench 2.0 prices the drop: on its dev split, 126 of 563
 * questions are grouped by two columns by the corpus and by one by this product, and every one of
 * them is a miss before the chart is even drawn.
 *
 * ## Which column, and why the axis does not move
 *
 * The axis stays `dims[0]` — the first category the query wrote. That is not a preference, it is a
 * measurement: moving the axis to the category the question names gained 38 dev questions and lost
 * 45, because a `GROUP BY` writes its key first and the corpus's charts were drawn from those
 * queries. The *second* dimension has no such evidence behind it: its position is whatever the
 * `SELECT` happened to say, so the question's own words are the only evidence there is, and they are
 * worth 25 gains against 0 losses. When the question names nothing, the table's own next column is
 * the fallback — 43 more gains, 12 losses.
 *
 * ## A legend is not a pie
 *
 * The series' cardinality is capped at twenty, and the constant is priced rather than chosen: on the
 * dev split the curve reads 257 at 10, 279 at 16, 281 at 20, 281 at 22, 279 at 30, 280 unbounded —
 * a plateau from 16 to 22 and a peak at 20–22, with the test split agreeing (262, 278, 278, 278, 276,
 * 274). Capping is therefore both the more readable chart and the higher score, which is the rare
 * case where the two arguments point the same way. It is a *different* constant from the pie's
 * twelve, because it is a different channel: a pie's cap is an angle, a legend's is a list.
 */
import { describe, expect, it } from 'vitest';
import type { ChartIR } from '@agentix-e/nl2charts-spec';
import { compileToECharts, lint, toChartIR } from '../src/index.js';

type Row = Readonly<Record<string, unknown>>;

const series = (ir: ChartIR): { field?: string; type?: string } =>
  (ir.encoding.series ?? {}) as { field?: string; type?: string };

describe('the second grouping', () => {
  it('draws one series per second category, folded by both', () => {
    const rows: readonly Row[] = [
      { region: 'north', channel: 'web' },
      { region: 'north', channel: 'web' },
      { region: 'north', channel: 'store' },
      { region: 'south', channel: 'web' },
    ];
    const ir = toChartIR('the number of orders by region and channel', rows, { mark: 'bar' });
    expect(series(ir).field).toBe('channel');
    expect(ir.data).toHaveLength(3);
    expect(ir.data.find((row) => row.region === 'north' && row.channel === 'web')?.count).toBe(2);
  });

  it('names the second grouping the way the question names it', () => {
    const rows: readonly Row[] = [
      { year: 2020, semester: 'fall', entries: 4 },
      { year: 2020, semester: 'spring', entries: 6 },
      { year: 2021, semester: 'fall', entries: 5 },
    ];
    const ir = toChartIR('the total number of entries by academic semester', rows, { mark: 'bar' });
    // The named column takes the axis and the table's next column the second grouping — this pairing
    // used to be the other way round, when the axis was the table's first column and only the series
    // read the sentence. `axis.test.ts` carries the measurement that moved it (+23 / -1 dev).
    expect(ir.encoding.x).toMatchObject({ field: 'semester' });
    expect(series(ir).field).toBe('year');
  });

  it('falls back to the table’s next column when the question names none', () => {
    const rows: readonly Row[] = [
      { year: 2020, semester: 'fall', entries: 4 },
      { year: 2020, semester: 'spring', entries: 6 },
      { year: 2021, semester: 'fall', entries: 5 },
    ];
    const ir = toChartIR('the total number of entries', rows, { mark: 'bar' });
    expect(series(ir).field).toBe('semester');
  });

  it('does not gate on cardinality agreement, though the two columns hold two values each', () => {
    // A gate that refused a colour partitioning exactly like the axis looked principled and cost 38
    // dev gains against 4 saved. The pair below is the shape it was aimed at and the price it paid.
    const rows: readonly Row[] = [
      { grade: 'a', band: 'x', score: 1 },
      { grade: 'b', band: 'y', score: 2 },
      { grade: 'a', band: 'y', score: 3 },
    ];
    const ir = toChartIR('the total score by grade and band', rows, { mark: 'bar' });
    expect(series(ir).field).toBe('band');
  });

  it('leaves a table with one category as one series', () => {
    const rows: readonly Row[] = [
      { region: 'north', revenue: 10 },
      { region: 'south', revenue: 20 },
    ];
    const ir = toChartIR('the total revenue by region', rows, { mark: 'bar' });
    expect(ir.encoding.series).toBeUndefined();
  });

  it('leaves a heatmap colouring its measure, and a pie slicing its category', () => {
    const rows: readonly Row[] = [
      { region: 'north', channel: 'web', revenue: 10 },
      { region: 'north', channel: 'store', revenue: 4 },
      { region: 'south', channel: 'web', revenue: 7 },
      { region: 'east', channel: 'web', revenue: 3 },
    ];
    const heat = toChartIR('the total revenue by region and channel in a heat map', rows, { mark: 'heatmap' });
    expect(heat.encoding.series).toBeUndefined();
    expect(heat.encoding.color).toMatchObject({ type: 'quantitative' });
    const pie = toChartIR('the share of revenue by region', rows, { mark: 'pie' });
    expect(pie.encoding.series).toBeUndefined();
    expect(pie.encoding.theta).toMatchObject({ field: 'region' });
  });

  it('does not name a column whose name carries no word', () => {
    // `a` is a name with nothing in it to match, and an empty spelling matched against a sentence
    // would answer "yes" to every question — `[].every(...)` is true — and put an unnameable column
    // on the chart. The guard is what makes the fallback reach `cc` instead.
    const rows: readonly Row[] = [
      { bb: 'x', a: 'p', cc: 'i', revenue: 1 },
      { bb: 'y', a: 'q', cc: 'j', revenue: 2 },
    ];
    const ir = toChartIR('the total revenue by cc', rows, { mark: 'bar' });
    expect(series(ir).field).toBe('cc');
  });

  it('splits a line into one line per category', () => {
    const rows: readonly Row[] = [
      { month: '2026-01-01', region: 'north', revenue: 10 },
      { month: '2026-01-01', region: 'south', revenue: 4 },
      { month: '2026-02-01', region: 'north', revenue: 12 },
      { month: '2026-02-01', region: 'south', revenue: 5 },
    ];
    const ir = toChartIR('the total revenue over time by region', rows, { mark: 'line' });
    expect(series(ir).field).toBe('region');
  });

  it('stops at twenty series, and a caller can say otherwise', () => {
    const rows: readonly Row[] = Array.from({ length: 21 }, (_, index) => ({
      region: index % 2 === 0 ? 'north' : 'south',
      code: `c${String(index)}`,
      revenue: index,
    }));
    const capped = toChartIR('the total revenue by region and code', rows, { mark: 'bar' });
    expect(capped.encoding.series).toBeUndefined();
    const raised = toChartIR('the total revenue by region and code', rows, { mark: 'bar', maxSeries: 30 });
    expect(series(raised).field).toBe('code');
  });

  it('counts the second grouping in the rows it folds', () => {
    // The fold groups by every field the encoding groups by. A colour the fold did not read would
    // average one channel's rows into the other's bar — the arithmetic version of the collision.
    const rows: readonly Row[] = [
      { region: 'north', channel: 'web', revenue: 10 },
      { region: 'north', channel: 'web', revenue: 30 },
      { region: 'north', channel: 'store', revenue: 5 },
    ];
    const ir = toChartIR('the total revenue by region and channel', rows, { mark: 'bar' });
    expect(ir.data).toHaveLength(2);
    const web = ir.data.find((row) => row.channel === 'web');
    const store = ir.data.find((row) => row.channel === 'store');
    expect(web?.revenue).toBe(40);
    expect(store?.revenue).toBe(5);
  });

  it('compiles one ECharts series per group, with a legend that names them', () => {
    const rows: readonly Row[] = [
      { region: 'north', channel: 'web' },
      { region: 'north', channel: 'web' },
      { region: 'north', channel: 'store' },
      { region: 'south', channel: 'web' },
    ];
    const option = compileToECharts(toChartIR('the number of orders by region and channel', rows, { mark: 'bar' })) as {
      series?: { name?: string; data?: unknown[] }[];
      legend?: { type?: string };
    };
    expect(option.series?.map((entry) => entry.name)).toEqual(['web', 'store']);
    expect(option.series?.map((entry) => entry.data?.length)).toEqual([2, 1]);
    expect(option.legend?.type).toBe('scroll');
  });

  it('renders without a lint error', () => {
    const rows: readonly Row[] = [
      { region: 'north', channel: 'web' },
      { region: 'north', channel: 'store' },
      { region: 'south', channel: 'web' },
    ];
    const ir = toChartIR('the number of orders by region and channel', rows, { mark: 'bar' });
    expect(lint(ir).filter((issue) => issue.severity === 'error')).toEqual([]);
  });
});
