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
