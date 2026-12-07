/**
 * The fold: when the chart is a total, a mean or a count, rather than one row per mark.
 *
 * `toChartIR` used to fold rows only when the table carried no measure at all — the counted path.
 * Every other table was drawn row by row, so `the total revenue by region` drew one bar per row and
 * said nothing about a total. nvBench 2.0 prices that gap: on its dev split the value *column* is
 * right 81.9% of the time and the value with its fold 61.5%, and 234 of 563 questions are folded by
 * the corpus and not by this product.
 *
 * The rule is two facts, and the tests below are one per fact:
 *
 *   - **the question has to ask** — `number of`, `how many`, `total`, `average`, `distribution`, and
 *     their Chinese equivalents. A fold nobody asked for would be a second opinion about the caller's
 *     arithmetic, which is what the product's contract forbids.
 *   - **a count has to merge rows** — a count *replaces* the value rather than summarising it, so a
 *     table that already carries one row per group would lose the number it holds: `how many cities`
 *     over a `number_cities` column is that column, not 1. `sum` and `mean` need no such guard — a
 *     total over one row is that row.
 */
import { describe, expect, it } from 'vitest';
import type { ChartIR, FieldRef } from '@agentix-e/nl2charts-spec';
import { lint } from '../src/lint.js';
import { askedFold, toChartIR } from '../src/recommend.js';

type Row = Readonly<Record<string, unknown>>;

const value = (ir: ChartIR): FieldRef => {
  const y = ir.encoding.y;
  return (Array.isArray(y) ? y[0] : y) as FieldRef;
};

const sales: readonly Row[] = [
  { region: 'north', revenue: 10 },
  { region: 'north', revenue: 30 },
  { region: 'south', revenue: 5 },
];

describe('the words that ask for a fold', () => {
  it('reads a count, a total and a mean apart', () => {
    expect(askedFold('the number of orders by region')).toBe('count');
    expect(askedFold('How many orders did each region take?')).toBe('count');
    expect(askedFold('the distribution of orders across regions')).toBe('count');
    expect(askedFold('the proportion of orders by region')).toBe('count');
    expect(askedFold('the total revenue by region')).toBe('sum');
    expect(askedFold('the sum of revenue by region')).toBe('sum');
    expect(askedFold('the average revenue by region')).toBe('mean');
  });

  it('lets the narrower word win, because it is the one the question is about', () => {
    // "the total number of" is a count that happens to be a total, and "the average total" is a mean.
    // A table read top-down would make both of these the weaker word.
    expect(askedFold('the total number of orders by region')).toBe('count');
    expect(askedFold('the average total revenue by region')).toBe('mean');
  });

  it('reads the Chinese questions the same way', () => {
    expect(askedFold('各地区的订单数量')).toBe('count');
    expect(askedFold('各地区的销售总额')).toBe('sum');
    expect(askedFold('各地区的平均收入')).toBe('mean');
  });

  it('reads no fold out of a question that names none', () => {
    // The default has to stay the default: a chart drawn from rows the query returned is the common
    // case, and a rule that fires on it would be rewriting charts nobody asked to have rewritten.
    expect(askedFold('revenue by region')).toBeUndefined();
    expect(askedFold('plot revenue against region')).toBeUndefined();
    // A word that merely contains one is not one.
    expect(askedFold('the county with most revenue')).toBeUndefined();
    expect(askedFold('meaningful revenue by region')).toBeUndefined();
  });
});

describe('the fold on a chart', () => {
  it('totals the rows a bar would otherwise draw on top of each other', () => {
    const chart = toChartIR('the total revenue by region', sales);
    expect(chart.mark).toBe('bar');
    expect(value(chart)).toEqual({ field: 'revenue', type: 'quantitative', aggregate: 'sum' });
    // One row per bar, and the number under it is the total the question asked for.
    expect(chart.data).toEqual([
      { region: 'north', revenue: 40 },
      { region: 'south', revenue: 5 },
    ]);
    // The linter's own complaint — two rows in one bar — is what the fold answers.
    expect(lint(chart).map((issue) => issue.rule)).not.toContain('measure-without-aggregate');
  });

  it('counts the rows when the question asks for a count and the axis repeats', () => {
    const chart = toChartIR('the number of orders by region', sales);
    expect(value(chart)).toEqual({ field: 'count', type: 'quantitative', aggregate: 'count' });
    expect(chart.data).toEqual([
      { region: 'north', count: 2 },
      { region: 'south', count: 1 },
    ]);
  });

  it('does not count over a column that is already a count', () => {
    // `number_cities` is what one market holds. Counting rows per market would draw the number of
    // rows — 1 — and call it the number of cities, which is a different chart and a worse one.
    const cities: readonly Row[] = [
      { market: 'eastern', number_cities: 12 },
      { market: 'western', number_cities: 7 },
    ];
    const chart = toChartIR('how many cities are there', cities);
    expect(value(chart)).toEqual({ field: 'number_cities', type: 'quantitative' });
    expect(chart.data).toEqual(cities);
  });

  it('totals a table that is already one row per group, because a total of one row is that row', () => {
    // The count guard cannot be a guard on every fold: a query that grouped by region and summed
    // returns one row per region, and `the total revenue by region` over it is still a total. The
    // numbers do not move; what the IR gains is the statement that the question asked for one.
    const grouped: readonly Row[] = [
      { region: 'north', revenue: 40 },
      { region: 'south', revenue: 5 },
    ];
    const chart = toChartIR('the total revenue by region', grouped);
    expect(value(chart)).toEqual({ field: 'revenue', type: 'quantitative', aggregate: 'sum' });
    expect(chart.data).toEqual(grouped);
  });

  it('divides by the values a group holds, not by the rows it has', () => {
    // `AVG` skips the nulls: a mean over two numbers and a blank is the mean of the two. Counting
    // the blank as a zero would answer a question about a different table.
    const rows: readonly Row[] = [
      { region: 'north', revenue: 10 },
      { region: 'north', revenue: null },
      { region: 'north', revenue: 30 },
      { region: 'south', revenue: 5 },
    ];
    const chart = toChartIR('the average revenue by region', rows);
    expect(value(chart).aggregate).toBe('mean');
    expect(chart.data).toEqual([
      { region: 'north', revenue: 20 },
      { region: 'south', revenue: 5 },
    ]);
  });

  it('keeps a group with no numbers as a blank rather than as a zero', () => {
    const rows: readonly Row[] = [
      { region: 'north', revenue: null },
      { region: 'south', revenue: 5 },
    ];
    const chart = toChartIR('the total revenue by region', rows);
    // The query's order: a total is not a ranking, so nothing is sorted — and the blank is the
    // group's total, which is a number the picture does not have.
    expect(chart.data).toEqual([
      { region: 'north', revenue: null },
      { region: 'south', revenue: 5 },
    ]);
  });

  it('leaves a scatter unfolded, because its two axes are both measurements', () => {
    // `the total of height and weight` is not a total of anything: a scatter plots one row as one
    // point, and folding would put the whole table in a single point.
    const rows: readonly Row[] = [
      { height: 170, weight: 70 },
      { height: 180, weight: 80 },
    ];
    const chart = toChartIR('the total of height and weight', rows);
    expect(chart.mark).toBe('scatter');
    expect(value(chart).aggregate).toBeUndefined();
    expect(chart.data).toHaveLength(2);
  });

  it('keeps the order an ordered axis states when it folds', () => {
    // A line over months visits them in the order the axis writes, and a total per month does not
    // reorder the months by how large the total is.
    const rows: readonly Row[] = [
      { month: '2024-01', revenue: 10 },
      { month: '2024-02', revenue: 90 },
      { month: '2024-01', revenue: 1 },
    ];
    const chart = toChartIR('the total revenue by month', rows);
    expect(chart.data.map((row) => row['month'])).toEqual(['2024-01', '2024-02']);
    expect(chart.data).toEqual([
      { month: '2024-01', revenue: 11 },
      { month: '2024-02', revenue: 90 },
    ]);
  });

  it('leaves a column that names itself a count alone, even when the axis repeats', () => {
    // The one thing a count must not replace is a column that already counts. Four markets holding
    // twelve, seven, three and nine cities are four numbers; counting rows per market would draw 1.
    const cities: readonly Row[] = [
      { market: 'eastern', number_cities: 12 },
      { market: 'eastern', number_cities: 12 },
      { market: 'western', number_cities: 7 },
    ];
    const chart = toChartIR('how many cities are there in each market', cities);
    expect(value(chart)).toEqual({ field: 'number_cities', type: 'quantitative' });
  });

  it('counts the rows of a table that holds one row per group', () => {
    // The corpus draws `how many` over an already grouped table as a bar of 1s, and the alternative
    // is a bar of the money column — an answer to a question nobody asked. Counting is the reading
    // that says what the table holds; refusing would say nothing.
    const rows: readonly Row[] = [
      { region: 'north', revenue: 10 },
      { region: 'south', revenue: 20 },
    ];
    const chart = toChartIR('the number of sales by region', rows);
    expect(value(chart)).toEqual({ field: 'count', type: 'quantitative', aggregate: 'count' });
    expect(chart.data).toEqual([
      { region: 'north', count: 1 },
      { region: 'south', count: 1 },
    ]);
  });

  it('leaves a count unfolded when the axis cannot name two groups', () => {
    // A count needs an axis to count *by*, and one label is not an axis: every bar would be the whole
    // table. `countMeasure` refuses it, so the chart keeps the measure it was given rather than
    // drawing the same number twice.
    const rows: readonly Row[] = [
      { region: 'north', amount: 2 },
      { region: 'north', amount: 3 },
    ];
    const chart = toChartIR('the number of orders by region', rows);
    expect(value(chart)).toEqual({ field: 'amount', type: 'quantitative' });
    expect(chart.data).toHaveLength(2);
  });

  it('sorts a ranked total, and leaves two blanks where the query put them', () => {
    // A rank the question asked for is an order the chart owes; a blank has no place in it, and two
    // blanks have no order between them.
    const ranked = (rows: readonly Row[]): unknown[] =>
      toChartIR('the total revenue by region, highest first', rows).data.map((row) => row['region']);
    // A blank sorts after a number whether it is the row being placed or the row it is placed
    // against, and two blanks keep the query's order between them.
    expect(
      ranked([
        { region: 'east', revenue: 5 },
        { region: 'north', revenue: null },
        { region: 'south', revenue: null },
      ]),
    ).toEqual(['east', 'north', 'south']);
    expect(
      ranked([
        { region: 'north', revenue: null },
        { region: 'east', revenue: 5 },
      ]),
    ).toEqual(['east', 'north']);
  });

  it('runs a folded line along the values when its axis orders nothing', () => {
    // A line over categories the data does not order has only the measure to run along, and folding
    // does not take that order away: the line visits the smallest total first.
    const rows: readonly Row[] = [
      { region: 'north', revenue: 5 },
      { region: 'south', revenue: 1 },
      { region: 'north', revenue: 5 },
    ];
    const chart = toChartIR('a line chart of the total revenue by region', rows);
    expect(chart.mark).toBe('line');
    expect(chart.data).toEqual([
      { region: 'south', revenue: 1 },
      { region: 'north', revenue: 10 },
    ]);
  });

  it('folds a pie by the slices it draws', () => {
    const rows: readonly Row[] = [
      { channel: 'web', orders: 3 },
      { channel: 'web', orders: 4 },
      { channel: 'store', orders: 1 },
    ];
    const chart = toChartIR('a pie chart of the number of orders by channel', rows);
    expect(chart.mark).toBe('pie');
    expect(chart.data).toEqual([
      { channel: 'web', count: 2 },
      { channel: 'store', count: 1 },
    ]);
  });

  it('folds every measure of a chart that reads several', () => {
    // A radar over three measures is one row per category, and a total per category folds each of
    // them: three columns summed into one row, not one column summed and two read off row one.
    const rows: readonly Row[] = [
      { team: 'red', a: 1, b: 2, c: 3 },
      { team: 'red', a: 10, b: 20, c: 30 },
      { team: 'blue', a: 5, b: 5, c: 5 },
    ];
    const chart = toChartIR('a parallel chart of the total of a, b and c by team', rows, { mark: 'parallel' });
    expect(chart.mark).toBe('parallel');
    const y = chart.encoding.y as FieldRef[];
    expect(y.map((field) => field.aggregate)).toEqual(['sum', 'sum', 'sum']);
    expect(chart.data).toEqual([{ team: 'red', a: 11, b: 22, c: 33 }, { team: 'blue', a: 5, b: 5, c: 5 }]);
  });
});
