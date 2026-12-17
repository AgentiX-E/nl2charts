import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FILTER_DIAGNOSTIC_KEYS,
  MARK_FILTER_CANDIDATES,
  MARK_FILTER_CANDIDATE_IDS,
  barToBoxplotDistribution,
  castNumericFilterValues,
  equalToOneOf,
  filterEntriesOf,
  filterLiteralNormaliser,
  main,
  markFilterCensus,
  markFilterVerdictOf,
  markFromQuestion,
  namedMarkInQuestion,
  parseArgs,
  reviewMarkFilter,
} from '../eval/nvbench2/mark-filter.js';
import type { FilterDiagnosticKey, MarkFilterReview } from '../eval/nvbench2/mark-filter.js';
import type { ResidualSurvey } from '../eval/nvbench2/residual.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';

const TYPES: FieldTypes = { cat: 'category', grp: 'category', num: 'quantitative' };

function sample(question: string, predictions: unknown[], golds: unknown[], csv = 't.csv'): Record<string, unknown> {
  return { csv, question, predictions, golds };
}

function filter(field: string, operator: string, value: unknown): Record<string, unknown> {
  return { filter: { field, [operator]: value } };
}

function bar(field: string): Record<string, unknown> {
  return { mark: 'bar', encoding: { x: { field } } };
}

describe('namedMarkInQuestion — explicit mark words in the question', () => {
  it('maps every explicit mark word and ignores questions without one', () => {
    expect(namedMarkInQuestion('Draw a scatter plot of the rows')).toBe('point');
    expect(namedMarkInQuestion('Show a scatter')).toBe('point');
    expect(namedMarkInQuestion('Use a pie chart')).toBe('arc');
    expect(namedMarkInQuestion('a pie of parts')).toBe('arc');
    expect(namedMarkInQuestion('a donut chart')).toBe('arc');
    expect(namedMarkInQuestion('a doughnut')).toBe('arc');
    expect(namedMarkInQuestion('a heat map of counts')).toBe('rect');
    expect(namedMarkInQuestion('a heatmap of counts')).toBe('rect');
    expect(namedMarkInQuestion('a box plot of values')).toBe('boxplot');
    expect(namedMarkInQuestion('a boxplot of values')).toBe('boxplot');
    expect(namedMarkInQuestion('a line chart')).toBe('line');
    expect(namedMarkInQuestion('a line graph')).toBe('line');
    expect(namedMarkInQuestion('a line plot')).toBe('line');
    expect(namedMarkInQuestion('a bar chart')).toBe('bar');
    expect(namedMarkInQuestion('a bar graph')).toBe('bar');
    expect(namedMarkInQuestion('a bar plot')).toBe('bar');
    expect(namedMarkInQuestion('How many rows are there?')).toBeUndefined();
  });
});

describe('markFromQuestion — replace the mark with the named word', () => {
  it('changes a mismatching mark and refuses a missing or matching one', () => {
    expect(markFromQuestion({ mark: 'bar', encoding: { x: { field: 'cat' } } }, 'a line chart')).toEqual({
      mark: 'line',
      encoding: { x: { field: 'cat' } },
    });
    expect(markFromQuestion({ mark: 'line', encoding: { x: { field: 'cat' } } }, 'a line chart')).toBeUndefined();
    expect(markFromQuestion({ mark: 'bar', encoding: {} }, 'How many rows?')).toBeUndefined();
  });
});

describe('barToBoxplotDistribution — distribution wording on one categorical bar', () => {
  it('rewrites a bar of one category and one quantitative measure to a raw boxplot', () => {
    expect(barToBoxplotDistribution(
      { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'mean' } } },
      'What is the distribution of num by cat?',
      TYPES,
    )).toEqual({
      mark: 'boxplot',
      encoding: { x: { field: 'cat' }, y: { field: 'num' } },
    });
  });

  it('refuses other marks, missing wording, malformed channels, color, and wrong types', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } };
    expect(barToBoxplotDistribution({ mark: 'line', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }, 'distribution', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution(chart, 'plot it', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution({ mark: 'bar' }, 'distribution', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution({ mark: 'bar', encoding: {} }, 'distribution', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution({ mark: 'bar', encoding: { x: { field: 'cat' }, y: 'num' } }, 'distribution', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' }, color: { field: 'grp' } } }, 'distribution', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution({ mark: 'bar', encoding: { x: { field: 'num' }, y: { field: 'cat' } } }, 'distribution', TYPES)).toBeUndefined();
    expect(barToBoxplotDistribution({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'cat' } } }, 'distribution', TYPES)).toBeUndefined();
  });
});

describe('filter normalisations — literal casts and equal-to-oneOf', () => {
  it('casts numeric strings in list and scalar operators and leaves other forms alone', () => {
    expect(castNumericFilterValues({
      mark: 'bar',
      transform: [filter('num', 'oneOf', ['1', '2', 'x']), filter('num', 'range', [' 3 ', '4']), filter('num', 'gt', '5'), filter('cat', 'equal', '1'), filter('num', 'lt', 7)],
    })).toEqual({
      mark: 'bar',
      transform: [filter('num', 'oneOf', [1, 2, 'x']), filter('num', 'range', [3, 4]), filter('num', 'gt', 5), filter('cat', 'equal', 1), filter('num', 'lt', 7)],
    });
    expect(castNumericFilterValues({ mark: 'bar' })).toBeUndefined();
    expect(castNumericFilterValues({ mark: 'bar', transform: {} })).toBeUndefined();
    expect(castNumericFilterValues({ mark: 'bar', transform: [{ calculate: 'x' }, 'bad'] })).toBeUndefined();
    expect(castNumericFilterValues({ mark: 'bar', transform: [filter('cat', 'oneOf', ['a', 'b'])] })).toBeUndefined();
  });

  it('converts equal to oneOf for string and number values only', () => {
    expect(equalToOneOf({ mark: 'bar', transform: [filter('cat', 'equal', 'a'), filter('num', 'equal', 4)] })).toEqual({
      mark: 'bar',
      transform: [filter('cat', 'oneOf', ['a']), filter('num', 'oneOf', [4])],
    });
    expect(equalToOneOf({ mark: 'bar', transform: [filter('cat', 'equal', true)] })).toBeUndefined();
    expect(equalToOneOf({ mark: 'bar', transform: [filter('cat', 'oneOf', ['a'])] })).toBeUndefined();
    expect(equalToOneOf({ mark: 'bar' })).toBeUndefined();
  });

  it('combines both normalisations and returns the part that changed', () => {
    expect(filterLiteralNormaliser({ mark: 'bar', transform: [filter('num', 'equal', '9')] })).toEqual({
      mark: 'bar',
      transform: [filter('num', 'oneOf', [9])],
    });
    expect(filterLiteralNormaliser({ mark: 'bar', transform: [filter('cat', 'equal', 'a')] })).toEqual({
      mark: 'bar',
      transform: [filter('cat', 'oneOf', ['a'])],
    });
    expect(filterLiteralNormaliser({ mark: 'bar', transform: [filter('num', 'oneOf', ['1'])] })).toEqual({
      mark: 'bar',
      transform: [filter('num', 'oneOf', [1])],
    });
    expect(filterLiteralNormaliser({ mark: 'bar' })).toBeUndefined();
    expect(filterLiteralNormaliser({ mark: 'bar', transform: [filter('cat', 'oneOf', ['a'])] })).toBeUndefined();
  });

  it('reads filter entries and drops everything that is not a filter', () => {
    expect(filterEntriesOf(undefined)).toEqual([]);
    expect(filterEntriesOf([{ calculate: 'x' }, { filter: 'bad' }, 'bad', { filter: {} }, filter('cat', 'oneOf', ['a'])])).toEqual([
      { field: '', filter: {} },
      { field: 'cat', filter: { field: 'cat', oneOf: ['a'] } },
    ]);
  });
});

describe('markFilterCensus — residual diagnostics', () => {
  it('buckets mark and filter failures and records every diagnostic class', () => {
    const artifact = {
      samples: [
        // passing question
        sample('plot', [bar('cat')], [bar('cat')]),
        // mark: only mark differs
        sample('plot', [bar('cat')], [{ mark: 'line', encoding: { x: { field: 'cat' } } }]),
        // mark: the question names the gold mark
        sample('show a line chart', [bar('cat')], [{ mark: 'line', encoding: { x: { field: 'cat' } } }]),
        // mark: prediction is not a bar and faces include a channel
        sample('plot it', [{ mark: 'point', encoding: { x: { field: 'cat' } } }], [bar('cat')]),
        // mark: two golds, the closer one wins
        sample('plot it', [{ mark: 'point', encoding: { x: { field: 'cat' } } }], [
          { mark: 'line', encoding: { x: { field: 'cat' }, y: { field: 'num' } } },
          { mark: 'line', encoding: { x: { field: 'cat' } } },
        ]),
        // mark: another face differs too
        sample('plot it', [bar('cat')], [{ mark: 'line', encoding: { x: { field: 'grp' } } }]),
        // filter: missing
        sample('plot', [bar('cat')], [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'oneOf', [1, 2])] }]),
        // filter: extra
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a'])] }], [bar('cat')]),
        // filter: count differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a']), filter('grp', 'oneOf', ['b'])] },
        ]),
        // filter: field differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('grp', 'oneOf', ['a'])] },
        ]),
        // filter: equal-to-oneof
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'equal', 'a')] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a'])] },
        ]),
        // filter: range-to-oneof
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'range', [1, 2])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'oneOf', [1, 2])] },
        ]),
        // filter: operator differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'lt', 5)] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'gt', 5)] },
        ]),
        // filter: numeric type differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'oneOf', ['1', '2'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'oneOf', [1, 2])] },
        ]),
        // filter: numeric scalar type differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'equal', '5')] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('num', 'equal', 5)] },
        ]),
        // filter: case or space differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['A'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', [' a '])] },
        ]),
        // filter: value differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['b'])] },
        ]),
        // filter: one reordered list is identical while another pair differs
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a', 'b']), filter('grp', 'oneOf', ['x'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('grp', 'oneOf', ['y']), filter('cat', 'oneOf', ['b', 'a'])] },
        ]),
        // filter: equal-to-oneof outranks identical in a multi-filter transform
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a']), filter('grp', 'equal', 'x')] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a']), filter('grp', 'oneOf', ['x'])] },
        ]),
      ],
    };
    const census = markFilterCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(19);
    expect(census.failed).toBe(18);
    expect(census.mark).toBe(5);
    expect(census.filter).toBe(13);
    expect(census.markDiagnostics).toMatchObject({
      total: 5,
      markOnly: 4,
      namedGoldMark: 1,
      predBar: 3,
    });
    expect(census.markDiagnostics.predMarks).toEqual({ bar: 3, point: 2 });
    expect(census.markDiagnostics.goldMarks).toEqual({ line: 4, bar: 1 });
    expect(census.filterDiagnostics.total).toBe(13);
    expect(census.filterDiagnostics.counts).toEqual({
      missing: 1,
      extra: 1,
      'count-differs': 1,
      'field-differs': 1,
      'equal-to-oneof': 2,
      'range-to-oneof': 1,
      'operator-differs': 1,
      'numeric-type': 2,
      'case-space': 1,
      'value-differs': 2,
      identical: 0,
    });
    for (const key of FILTER_DIAGNOSTIC_KEYS) expect(census.filterDiagnostics.counts[key]).toBeGreaterThanOrEqual(0);
  });

  it('skips unparseable questions, missing golds, unknown tables and empty questions', () => {
    const artifact = {
      samples: [
        sample('q', ['bad'], [bar('cat')]),
        sample('q', [bar('cat')], ['bad']),
        { csv: 't.csv', question: 'q', predictions: [bar('cat')], golds: undefined },
        { csv: 'unknown.csv', predictions: [bar('cat')], golds: [bar('cat')] },
        sample('q', [], [bar('cat')]),
      ],
    };
    const census = markFilterCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(4);
    expect(census.failed).toBe(3);
    expect(census.mark).toBe(0);
    expect(census.filter).toBe(0);
    expect(() => markFilterCensus({}, {})).toThrow('samples');
  });

  it('records a missing mark as none and handles a sample without predictions', () => {
    const artifact = {
      samples: [
        sample('plot', [{ encoding: { x: { field: 'cat' } } }], [{ mark: 'line', encoding: { x: { field: 'cat' } } }]),
        sample('plot', [{ mark: 'line', encoding: { x: { field: 'cat' } } }], [{ encoding: { x: { field: 'cat' } } }]),
        { csv: 't.csv', question: 'q', golds: [bar('cat')] },
      ],
    };
    const census = markFilterCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(3);
    expect(census.failed).toBe(3);
    expect(census.mark).toBe(2);
    expect(census.filter).toBe(0);
    expect(census.markDiagnostics.predMarks).toEqual({ none: 1, line: 1 });
    expect(census.markDiagnostics.goldMarks).toEqual({ line: 1, none: 1 });
  });

  it('prices candidates on a real-shaped artifact and leaves clean when every candidate refuses', () => {
    const artifact = {
      split: 'dev',
      samples: [
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } }, transform: [filter('num', 'oneOf', ['1', '2'])] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } }, transform: [filter('num', 'oneOf', [1, 2])] },
        ]),
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }], [
          { mark: 'boxplot', encoding: { x: { field: 'cat' }, y: { field: 'num' } } },
        ]),
      ],
    };
    const dir = mkdtempSync(join(tmpdir(), 'nv-mark-filter-'));
    const path = join(dir, 'artifact.json');
    writeFileSync(path, JSON.stringify(artifact));
    const review = reviewMarkFilter(path, { types: { 't.csv': TYPES } }, 'dev');
    expect(review.label).toBe('dev');
    expect(review.split).toBe('dev');
    expect(review.model).toBe('');
    expect(review.candidates).toHaveLength(MARK_FILTER_CANDIDATE_IDS.length);
    expect(review.candidates.find((one) => one.candidate === 'numeric-filter-values')?.wins).toBe(1);
  });

  it('exposes every candidate id with matching apply and rewrite functions', () => {
    expect(MARK_FILTER_CANDIDATES.map((one) => one.id)).toEqual([...MARK_FILTER_CANDIDATE_IDS]);
    for (const one of MARK_FILTER_CANDIDATES) expect(one.apply).toBe(one.rewrite);
  });
});

function surveyOf(candidate: string, split: string, clearsBar: boolean, deltaPp: number, noRegression = true): ResidualSurvey {
  return {
    candidate,
    mechanism: 'm',
    label: `${candidate}-${split}`,
    split,
    questions: 10,
    changed: 0,
    wins: 0,
    losses: 0,
    base: { hit: { 3: 0.5 }, recall: { 3: 0.5 }, precision: { 3: 0.5 }, f1: { 3: 0.5 }, questions: 10 },
    arm: { hit: { 3: 0.5 }, recall: { 3: 0.5 }, precision: { 3: 0.5 }, f1: { 3: 0.5 }, questions: 10 },
    deltaPp,
    comparison: { k: 3, base: 0.5, arm: 0.5 + deltaPp / 100, delta: deltaPp / 100, low: 0, high: 0.01, questions: 10, resamples: 10, separated: true },
    shape: { base: { charts: 1, malformed: 0, duplicateFields: 0 }, arm: { charts: 1, malformed: 0, duplicateFields: 0 }, noRegression },
    clearsBar,
  };
}

function reviewOf(split: string, rows: readonly (readonly [string, boolean, number, boolean?])[]): MarkFilterReview {
  const counts = {} as Record<FilterDiagnosticKey, number>;
  for (const key of FILTER_DIAGNOSTIC_KEYS) counts[key] = 0;
  return {
    artifact: 'x',
    label: split,
    split,
    model: 'm',
    census: {
      questions: 1,
      failed: 0,
      baseF1At3: 1,
      mark: 0,
      filter: 0,
      markDiagnostics: { total: 0, markOnly: 0, namedGoldMark: 0, predBar: 0, predMarks: {}, goldMarks: {} },
      filterDiagnostics: { total: 0, counts },
    },
    candidates: rows.map(([id, clears, delta, noReg]) => surveyOf(id, split, clears, delta, noReg ?? true)),
  };
}

describe('markFilterVerdictOf — unique candidate bar', () => {
  it('pre-registers a unique candidate that clears dev and does not regress test', () => {
    const reviews = [
      reviewOf('dev', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, id === 'numeric-filter-values', id === 'numeric-filter-values' ? 2.5 : 0])),
      reviewOf('test', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, id === 'numeric-filter-values' ? 0.4 : 0])),
    ];
    expect(markFilterVerdictOf(reviews)).toEqual({
      action: 'preregister',
      candidate: 'numeric-filter-values',
      reason: expect.stringContaining('Only numeric-filter-values'),
    });
  });

  it('retires the round for several, none, missing splits, missing rows, shape or test regression', () => {
    const two = [
      reviewOf('dev', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, id !== 'equal-to-oneof', 2.5])),
      reviewOf('test', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(markFilterVerdictOf(two)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('More than one') });
    const none = [
      reviewOf('dev', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, 0])),
      reviewOf('test', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(markFilterVerdictOf(none)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('No candidate') });
    expect(markFilterVerdictOf([reviewOf('dev', [])])).toEqual({
      action: 'no-new-arm',
      candidate: null,
      reason: expect.stringContaining('at least one dev and one test'),
    });
    const shape = [
      reviewOf('dev', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, id === 'numeric-filter-values', 2.5, false])),
      reviewOf('test', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(markFilterVerdictOf(shape).action).toBe('no-new-arm');
    const missing = [
      reviewOf('dev', MARK_FILTER_CANDIDATE_IDS.slice(1).map((id) => [id, true, 2.5])),
      reviewOf('test', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(markFilterVerdictOf(missing).action).toBe('no-new-arm');
    const testRegression = [
      reviewOf('dev', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, id === 'numeric-filter-values', 2.5])),
      reviewOf('test', MARK_FILTER_CANDIDATE_IDS.map((id) => [id, false, id === 'numeric-filter-values' ? -0.2 : 0])),
    ];
    expect(markFilterVerdictOf(testRegression).action).toBe('no-new-arm');
  });
});

describe('parseArgs and main — the command line', () => {
  it('parses artifact pairs, metadata and out', () => {
    expect(parseArgs(['--artifact', 'dev=a.json', '--artifact', 'test=b.json', '--metadata', 'm.json', '--out', 'o.json'])).toEqual({
      labels: ['dev', 'test'], artifacts: ['a.json', 'b.json'], metadata: 'm.json', out: 'o.json',
    });
  });

  it('refuses bad flags, malformed pairs and missing flags', () => {
    expect(() => parseArgs(['--bad', 'x'])).toThrow('bad argument');
    expect(() => parseArgs(['--artifact', 'noequals', '--metadata', 'm.json', '--out', 'o.json'])).toThrow('label=path');
    expect(() => parseArgs(['--artifact', '=a', '--metadata', 'm.json', '--out', 'o.json'])).toThrow('label=path');
    expect(() => parseArgs(['--metadata', 'm.json', '--out', 'o.json'])).toThrow('at least one --artifact');
    expect(() => parseArgs(['--artifact', 'dev=a.json', '--out', 'o.json'])).toThrow('--metadata');
    expect(() => parseArgs(['--artifact', 'dev=a.json', '--metadata', 'm.json'])).toThrow('--out');
  });

  it('writes the report and logs census, candidates and verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-mark-filter-main-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: { 't.csv': TYPES } }));
    writeFileSync(artifact, JSON.stringify({
      split: 'dev',
      model: 'fake',
      samples: [
        sample('plot', [bar('cat')], [{ mark: 'line', encoding: { x: { field: 'cat' } } }]),
        sample('plot', [{ mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'equal', 'a')] }], [
          { mark: 'bar', encoding: { x: { field: 'cat' } }, transform: [filter('cat', 'oneOf', ['a'])] },
        ]),
      ],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { arms: MarkFilterReview[]; verdict: { action: string } };
    expect(report.arms).toHaveLength(1);
    expect(report.arms[0]!.census.mark).toBe(1);
    expect(report.arms[0]!.census.filter).toBe(1);
    expect(lines[0]).toContain('mark-filter dev:');
    expect(lines[0]).toContain('mark 1');
    expect(lines[0]).toContain('filter 1');
    expect(lines.some((line) => line.includes('mark-from-question'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-new-arm');
  });

  it('logs none when no mark or filter bucket is populated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-mark-filter-empty-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({
      samples: [sample('q', [bar('cat')], [bar('cat')])],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('none');
  });

  it('runs with the default logger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-mark-filter-log-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples: [sample('q', [bar('cat')], [{ mark: 'line', encoding: { x: { field: 'cat' } } }])] }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
