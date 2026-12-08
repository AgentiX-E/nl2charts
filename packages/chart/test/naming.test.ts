/**
 * A column's name has two kinds of word in it, and a sentence only ever spells one of them.
 *
 * `job_title_code` is about job titles. `code` is what the schema calls its shape, and no English
 * question says it: nvBench 2.0 asks "the number of staff in each job title" and the corpus groups by
 * `job_title_code`, so the rule that required *every* word of the name lost the column. It was not a
 * rare shape: of the 123 one-column misses in the corpus's 2x2 grouping cell, 109 were a second
 * column the question never named, and a third of those were columns whose only missing word was a
 * suffix — `job_title_code` ("job title"), `time_slot_id` ("time slot"), `product_category_code`
 * ("product category"), `supplier_phone` ("contact number" — no suffix, and still missed).
 *
 * So naming is two tiers, and the order between them is the whole rule:
 *
 *   1. **exact** — every word of the name, suffix included (the rule that was already there);
 *   2. **tolerant** — every word after the schema's trailing suffixes are set aside.
 *
 * The order matters more than the tier. Asking only the tolerant question would answer yes to
 * `customer_id` and to `customer_name` for a question about the customer's name, and the first one in
 * table order would win: priced alone it gained 27 dev questions and lost 15. Asking exact first and
 * tolerant second gains 20 and loses 1 — the same evidence, read in the right order.
 *
 * What this is *not* is the partial match that was rejected a round earlier. That rule accepted any
 * subset of a column's words, so `payment_method_code` answered yes to a question about payments, and
 * a rule that reads "some of the words" is a rule about English. This one drops a closed list of SQL
 * suffixes and still requires the rest; "total payments by region" names `payment_method_code` under
 * neither. The list is deliberately small and every word in it is a schema convention rather than a
 * synonym of something: a synonym table would be a dictionary fitted to one corpus.
 */
import { describe, expect, it } from 'vitest';
import type { ChartIR } from '@agentix-e/nl2charts-spec';
import { mentionsColumn, namesColumn, toChartIR } from '../src/index.js';

type Row = Readonly<Record<string, unknown>>;

const field = (value: unknown): string | undefined => {
  const first = Array.isArray(value) ? (value[0] as unknown) : value;
  return (first as { field?: string } | undefined)?.field;
};

describe('the exact tier reads every word of the name', () => {
  it('does not accept a name whose suffix the sentence left out', () => {
    expect(namesColumn('the number of staff in each job title', 'job_title_code')).toBe(false);
  });

  it('accepts the name when the sentence spells the suffix too', () => {
    expect(namesColumn('the number of staff for each job title code', 'job_title_code')).toBe(true);
  });
});

describe('the tolerant tier sets the schema suffix aside', () => {
  it('names the column whose only missing word is a suffix', () => {
    expect(mentionsColumn('the number of staff in each job title', 'job_title_code')).toBe(true);
  });

  it('names an id column the sentence calls by its subject', () => {
    // The exact tier's own doc used this as its example of an honest false: `id` is not "identifier".
    expect(namesColumn('the bookings of each customer identifier', 'customer_id')).toBe(false);
    expect(mentionsColumn('the bookings of each customer identifier', 'customer_id')).toBe(true);
  });

  it('keeps every word that is not a suffix', () => {
    // `payment` is a word of this column and `method` is another; a question about payments does not
    // name it. This is the rule that was rejected as a partial match, restated.
    expect(mentionsColumn('the total payments by region', 'payment_method_code')).toBe(false);
    expect(mentionsColumn('the total payments by payment method', 'payment_method_code')).toBe(true);
  });

  it('keeps a name that is nothing but a suffix', () => {
    // The last word is never dropped, so a column called `name` is still the thing the sentence says.
    expect(mentionsColumn('the orders by name', 'name')).toBe(true);
    expect(mentionsColumn('the orders by region', 'name')).toBe(false);
  });

  it('does not reach inside the name', () => {
    // `recorded_by_staff_id` is grouped by in the corpus for "attributed to each staff member", and it
    // stays unnamed here: `recorded` and `by` are words the sentence does not have, and dropping them
    // would make the rule about English rather than about the schema. Recorded as a limit, not a bug.
    expect(mentionsColumn('the number of faults attributed to each staff member', 'recorded_by_staff_id')).toBe(false);
  });

  it('reads no name out of a column that has no words', () => {
    expect(mentionsColumn('the orders by region', '__')).toBe(false);
    expect(mentionsColumn('', 'job_title_code')).toBe(false);
  });
});

describe('the second grouping is the exact name first, the tolerant name second', () => {
  it('prefers the column the sentence spells in full over one it only mentions', () => {
    // `customer_id` is earlier in the table and would win a tolerant-only search; the sentence says
    // "name", and the exact tier is what can hear that.
    const table: readonly Row[] = [
      { region: 'north', customer_id: 'c1', customer_name: 'ada', amount: 3 },
      { region: 'south', customer_id: 'c2', customer_name: 'grace', amount: 5 },
      { region: 'north', customer_id: 'c2', customer_name: 'grace', amount: 7 },
    ];
    const ir = toChartIR('the amount by customer name in each region as a bar chart', table);
    expect(field(ir.encoding.x)).toBe('region');
    expect(field(ir.encoding.series)).toBe('customer_name');
  });

  it('falls back to the tolerant name when no column is spelled in full', () => {
    const table: readonly Row[] = [
      { department: 'a', start_month: 'jan', job_title_code: 'dev', amount: 3 },
      { department: 'b', start_month: 'feb', job_title_code: 'ops', amount: 5 },
      { department: 'a', start_month: 'feb', job_title_code: 'ops', amount: 7 },
    ];
    const ir = toChartIR('the number of staff in each job title by department', table);
    expect(field(ir.encoding.x)).toBe('department');
    // The table's next column is `start_month`; the question never said it, and did say job titles.
    expect(field(ir.encoding.series)).toBe('job_title_code');
  });

  it('does not draw a series over the cap even when the sentence names it', () => {
    const table: readonly Row[] = Array.from({ length: 25 }, (_, index) => ({
      region: index % 2 === 0 ? 'north' : 'south',
      time_slot_id: `slot-${String(index)}`,
      amount: index,
    }));
    const ir = toChartIR('the amount in each time slot by region', table, { maxSeries: 20 });
    expect(field(ir.encoding.series)).toBeUndefined();
  });
});

describe('the pie slices the category the sentence names, in either tier', () => {
  it('slices the named column instead of the widest one that fits', () => {
    const table: readonly Row[] = [
      ...Array.from({ length: 10 }, (_, index) => ({
        course_id: `c${String(index)}`,
        time_slot_id: `t${String(index % 4)}`,
        amount: index,
      })),
    ];
    const ir: ChartIR = toChartIR('the number of bookings in each time slot as a pie chart', table, {
      mark: 'pie',
    });
    // `course_id` is the widest column the cap admits, and `time_slot_id` is the one that was asked
    // for; the tolerant tier is the only thing that can hear "time slot".
    expect(field(ir.encoding.theta)).toBe('time_slot_id');
  });
});
