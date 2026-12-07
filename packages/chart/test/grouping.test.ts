/**
 * The category channels read the question.
 *
 * A bar or a line has read the question's own words for two rounds: the axis from the table's order
 * (measured, twice) and the second grouping from `namesColumn`. The pie and the heatmap never did.
 * Both took their categories from the table's shape alone — the pie the widest column small enough to
 * slice, the heatmap the first two categories the query wrote — so a question that said "the
 * distribution of customer names" over a table of `payment_method_code, customer_name` was drawn as a
 * pie of payment methods, and a question that said "faults by description" over
 * `fault_log_entry_id, asset_id, fault_description` was drawn with the entry id as its x lane.
 *
 * nvBench 2.0 prices the two fixes on both splits, before either was written: the heatmap's second
 * lane gains 12 dev and 21 test questions against none lost, and the pie's category gains 8 and 3
 * against one and two. The asymmetry is the point — the heatmap's second lane has no competition for
 * its position (the table's next column is the only alternative, and it is arbitrary), while the pie
 * has a cap that decides which columns it may draw at all, and a named column over that cap is not
 * drawn: the cap is an admission condition, not a preference.
 *
 * The axis still does not move, in either mark. That was measured for the bar twice (§2.325, and again
 * for the unique-key rule, §2.327) and the heatmap inherits it: `GROUP BY` writes its key first.
 */
import { describe, expect, it } from 'vitest';
import type { ChartIR } from '@agentix-e/nl2charts-spec';
import { lint, toChartIR } from '../src/index.js';

type Row = Readonly<Record<string, unknown>>;

const field = (value: unknown): string | undefined => {
  const first = Array.isArray(value) ? (value[0] as unknown) : value;
  return (first as { field?: string } | undefined)?.field;
};

/** Six orders over three statuses and eight regions: the widest category is not the asked one. */
const ORDERS: readonly Row[] = [
  { region: 'north', status: 'paid', orders: 3 },
  { region: 'south', status: 'paid', orders: 5 },
  { region: 'east', status: 'open', orders: 2 },
  { region: 'west', status: 'open', orders: 7 },
  { region: 'north', status: 'void', orders: 1 },
  { region: 'south', status: 'void', orders: 4 },
  { region: 'east', status: 'paid', orders: 6 },
  { region: 'west', status: 'paid', orders: 2 },
];

/** A heatmap's table: an entry id, an asset, and the description the question asks about. */
const FAULTS: readonly Row[] = [
  { fault_log_entry_id: 'e1', asset_id: 'a', fault_description: 'system error' },
  { fault_log_entry_id: 'e2', asset_id: 'a', fault_description: 'failed part' },
  { fault_log_entry_id: 'e3', asset_id: 'b', fault_description: 'system error' },
  { fault_log_entry_id: 'e4', asset_id: 'b', fault_description: 'failed part' },
];

describe('a pie reads the question', () => {
  it('slices the category the question names, not the widest column there is', () => {
    const ir = toChartIR('the number of orders by status in a pie chart', ORDERS, { mark: 'pie' });
    // `region` holds eight values and `status` three; the widest drawable column used to win, and the
    // pie was then a chart of something the question never mentioned.
    expect(field(ir.encoding.theta)).toBe('status');
    expect(new Set(ir.data.map((row) => row['status']))).toEqual(new Set(['paid', 'open', 'void']));
  });

  it('falls back to the widest drawable column when the question names none', () => {
    const ir = toChartIR('a pie chart of the orders', ORDERS, { mark: 'pie' });
    expect(field(ir.encoding.theta)).toBe('region');
  });

  it('does not draw a named category the cap refuses', () => {
    const wide: readonly Row[] = Array.from({ length: 15 }, (_, index) => ({
      customer_name: `c${String(index)}`,
      payment_method_code: index % 2 === 0 ? 'card' : 'cash',
      orders: 1,
    }));
    const ir = toChartIR('the number of orders by customer name in a pie chart', wide, { mark: 'pie' });
    // Fifteen slices are not a pie. The cap is an admission condition, and the answer to "too many" is
    // the widest column that fits rather than a chart of fifteen angles nobody can compare.
    expect(field(ir.encoding.theta)).toBe('payment_method_code');
  });

  it('does not slice a column with one value', () => {
    const same: readonly Row[] = [
      { region: 'north', status: 'paid', orders: 2 },
      { region: 'south', status: 'paid', orders: 3 },
      { region: 'east', status: 'paid', orders: 4 },
    ];
    const ir = toChartIR('the number of orders by status in a pie chart', same, { mark: 'pie' });
    expect(field(ir.encoding.theta)).toBe('region');
  });

  it('slices a funnel the same way', () => {
    const ir = toChartIR('the number of orders by status in a funnel chart', ORDERS, { mark: 'funnel' });
    expect(field(ir.encoding.theta)).toBe('status');
  });
});

describe('a heatmap reads the question', () => {
  it('puts the named column on the second lane', () => {
    const ir = toChartIR('the number of faults by description and asset in a heat map', FAULTS, {
      mark: 'heatmap',
    });
    // The x lane is the query's first column and stays there; the second lane is the column the
    // question asks about rather than whatever the `SELECT` listed next.
    expect(field(ir.encoding.x)).toBe('fault_log_entry_id');
    expect(field(ir.encoding.y)).toBe('fault_description');
  });

  it("keeps the table's second category when the question names none", () => {
    const ir = toChartIR('the number of faults in a heat map', FAULTS, { mark: 'heatmap' });
    expect(field(ir.encoding.y)).toBe('asset_id');
  });

  it('does not put the same column on both lanes', () => {
    const ir = toChartIR('the number of entry ids by asset in a heat map', FAULTS, { mark: 'heatmap' });
    // `fault_log_entry_id` is named and is already the x lane; naming it cannot make it the y lane.
    expect(field(ir.encoding.x)).toBe('fault_log_entry_id');
    expect(field(ir.encoding.y)).toBe('asset_id');
  });
});

describe('the slice cap and the warning agree', () => {
  const twelve = (count: number): readonly Row[] =>
    Array.from({ length: count }, (_, index) => ({ category: `c${String(index)}`, amount: 1 }));

  it('draws a twelve-slice pie without warning about its own drawing', () => {
    const ir = toChartIR('the amount by category in a pie chart', twelve(12), { mark: 'pie' });
    expect(lint(ir).filter((issue) => issue.rule === 'pie-slice-overflow')).toEqual([]);
  });

  it('warns when a caller raises the cap past the readable number', () => {
    const ir = toChartIR('the amount by category in a pie chart', twelve(13), { mark: 'pie', maxSlices: 13 });
    const overflow = lint(ir).filter((issue) => issue.rule === 'pie-slice-overflow');
    expect(overflow).toHaveLength(1);
    expect(overflow[0]?.message).toContain('13');
  });

  it('keeps the IR renderable either way', () => {
    const ir: ChartIR = toChartIR('the amount by category in a pie chart', twelve(13), {
      mark: 'pie',
      maxSlices: 13,
    });
    // A warning is a statement about the chart, not a refusal to draw it.
    expect(lint(ir).every((issue) => issue.severity === 'warn')).toBe(true);
  });
});
