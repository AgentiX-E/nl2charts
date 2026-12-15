import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { compileChart, numericValuesIn } from '../src/adapter.js';
import { dataFromOption } from '../src/ssr.js';

// The real kernel, end to end: real profiles, the real recommender, the real compiler. No stub
// of `recommendChart` anywhere — the claim under test is precisely that a model's preference
// cannot move the server's decision, and a stubbed recommender could not show that.

const SERIES_ROWS = [
  { year: '2019', population: 2154 },
  { year: '2020', population: 2300 },
  { year: '2021', population: 2424 },
  { year: '2022', population: 2487 },
];

const QUESTION = 'how did population change over the years?';

function seriesTypes(option: unknown): readonly string[] {
  const series = (option as { series?: unknown }).series;
  const one = Array.isArray(series) ? series : [series];
  return one.map((entry) => (entry as { type?: string }).type ?? '');
}

describe('compileChart — the server decides the mark', () => {
  it('draws a line for a temporal series', () => {
    const compiled = compileChart({ question: QUESTION, rows: SERIES_ROWS });
    expect(compiled.mark).toBe('line');
    expect(compiled.decidedBy).toBe('server');
    expect(seriesTypes(compiled.option)).toEqual(['line']);
    expect(compiled.renderable).toBe(true);
  });

  it('records a preference for a bar and does not adopt it', () => {
    const compiled = compileChart({ question: QUESTION, rows: SERIES_ROWS, preferredMark: 'bar' });
    expect(compiled.mark).toBe('line');
    expect(compiled.preferredMark).toBe('bar');
    expect(compiled.preferredMarkAdopted).toBe(false);
    expect(seriesTypes(compiled.option)).toEqual(['line']);
  });

  it('records adoption when the preference happens to agree', () => {
    const compiled = compileChart({ question: QUESTION, rows: SERIES_ROWS, preferredMark: 'line' });
    expect(compiled.preferredMarkAdopted).toBe(true);
  });

  it('hands the host props with no number in them', () => {
    const compiled = compileChart({ question: QUESTION, rows: SERIES_ROWS });
    expect(compiled.numericProps).toBe(0);
    expect(compiled.props.alt).toBe(QUESTION);
    expect(compiled.props.queryRef).toMatch(/^query:/);
  });

  it('derives the same query reference for the same rows', () => {
    const first = compileChart({ question: QUESTION, rows: SERIES_ROWS });
    const second = compileChart({ question: 'population over time', rows: SERIES_ROWS });
    expect(first.props.queryRef).toBe(second.props.queryRef);
  });

  it('honours a caller-supplied reference, title and alt text', () => {
    const compiled = compileChart({
      question: QUESTION,
      rows: SERIES_ROWS,
      queryRef: 'q-17',
      title: 'Population',
      alt: 'Population rose every year from 2019 to 2022.',
    });
    expect(compiled.props).toEqual({ queryRef: 'q-17', alt: 'Population rose every year from 2019 to 2022.' });
    expect(JSON.stringify(compiled.ir)).toContain('Population');
  });

  it('carries the result set into the option, so the chart draws the rows it was given', () => {
    const compiled = compileChart({ question: QUESTION, rows: SERIES_ROWS });
    // `compileToECharts` writes a dataset, not per-series arrays; the reverse read follows it.
    expect(dataFromOption(compiled.option)).toEqual([
      ['2019', 2154],
      ['2020', 2300],
      ['2021', 2424],
      ['2022', 2487],
    ]);
  });

  it('draws a gauge for a single scalar, and still hands over numeric-free props', () => {
    const compiled = compileChart({ question: 'what is the total?', rows: [{ total: 42 }] });
    expect(compiled.mark).toBe('gauge');
    expect(compiled.numericProps).toBe(0);
  });
});

/**
 * The row count is a fact the adapter holds and the recommender cannot infer.
 *
 * Three admissions read it — a derived boxplot, a candlestick's sequence, and the counted measure a
 * table without one always has — and each of the three was dead on this path for as long as the
 * adapter passed profiles alone. The refusal the kernel wrote said so out loud ("this result has 1
 * measures over an unstated number of rows") and no test read it.
 */
describe('compileChart — the row count the caller already has', () => {
  const SETTLEMENTS = Array.from({ length: 10 }, (_, index) => ({
    claim: `c${String(index)}`,
    amount: 100 + index * 37,
  }));

  it('draws a boxplot for a distribution over one measure, because the table has ten rows', () => {
    const compiled = compileChart({ question: 'What is the distribution of settlement values?', rows: SETTLEMENTS });
    expect(compiled.mark).toBe('boxplot');
    expect(compiled.renderable).toBe(true);
  });

  it('draws the counted measure of a table that has no measure column', () => {
    const regions = Array.from({ length: 6 }, (_, index) => ({ region: index % 2 === 0 ? 'north' : 'south' }));
    const compiled = compileChart({ question: 'How many rows per region?', rows: regions });
    expect(compiled.mark).toBe('bar');
    expect(compiled.renderable).toBe(true);
  });

  it('draws candles for four prices on a stated sequence', () => {
    const prices = Array.from({ length: 7 }, (_, index) => ({
      day: `Day ${String(index + 1)}`,
      open: 10 + index,
      high: 12 + index,
      low: 9 + index,
      close: 11 + index,
    }));
    const compiled = compileChart({ question: 'Show the open and close prices by day', rows: prices });
    expect(compiled.mark).toBe('candlestick');
  });

  it('still refuses a single row, which no count can group', () => {
    // The counted measure needs an axis with two labels, so one row of two labels is a table with
    // nothing to count over — the case the refusal test below pins, now for the reason the kernel
    // gives.
    expect(() => compileChart({ question: 'what is this?', rows: [{ a: 'x', b: 'y' }] })).toThrow();
  });
});

describe('compileChart — the two refusals', () => {
  it('refuses an empty result set rather than drawing an empty chart', () => {
    expect.assertions(2);
    try {
      compileChart({ question: QUESTION, rows: [] });
    } catch (error) {
      expect((error as { code: string }).code).toBe('NL2C_E_EMPTY_RESULT');
      expect(isNl2ChartsError(error)).toBe(true);
    }
  });

  it('refuses a shape no mark can draw, naming what was ruled out', () => {
    expect.assertions(3);
    try {
      compileChart({ question: 'what is this?', rows: [{ a: 'x', b: 'y' }] });
    } catch (error) {
      const failure = error as { code: string; details: { refused: readonly string[] } };
      expect(failure.code).toBe('NL2C_E_NOT_SUPPORTED');
      expect(failure.details.refused.length).toBeGreaterThan(0);
      expect(failure.details.refused[0]).toContain(':');
    }
  });

  it('passes the result set column order through, so a year column stays where the query put it', () => {
    const compiled = compileChart({ question: QUESTION, rows: SERIES_ROWS, columns: ['year', 'population'] });
    expect(compiled.renderable).toBe(true);
    expect(compiled.mark).toBe('line');
  });
});

describe('numericValuesIn — the reading behind numericProps', () => {
  it('counts numbers at any depth', () => {
    expect(numericValuesIn({ a: 1, b: [2, { c: 3 }] })).toBe(3);
  });

  it('counts nothing in a string, a boolean or a null', () => {
    expect(numericValuesIn({ a: '1', b: true, c: null })).toBe(0);
  });
});

describe('compileChart — query reference order', () => {
  const REVERSED = [...SERIES_ROWS].reverse();

  it('keeps row order in the default reference', () => {
    const forward = compileChart({ question: QUESTION, rows: SERIES_ROWS });
    const backward = compileChart({ question: QUESTION, rows: REVERSED });
    expect(forward.props.queryRef).not.toBe(backward.props.queryRef);
  });

  it('derives one reference for the same row multiset when asked to sort', () => {
    const forward = compileChart({ question: QUESTION, rows: SERIES_ROWS, queryRefOrder: 'sorted' });
    const backward = compileChart({ question: QUESTION, rows: REVERSED, queryRefOrder: 'sorted' });
    expect(forward.props.queryRef).toBe(backward.props.queryRef);
  });

  it('keeps an explicit reference regardless of the order option', () => {
    const compiled = compileChart({ question: QUESTION, rows: REVERSED, queryRef: 'q-fixed', queryRefOrder: 'sorted' });
    expect(compiled.props.queryRef).toBe('q-fixed');
  });
});
