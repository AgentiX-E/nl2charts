import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  OPTION_KINDS,
  TAIL_BUCKETS,
  TAIL_CANDIDATES,
  TAIL_CANDIDATE_IDS,
  axisSortFromQuestion,
  binAnyChannel,
  dateNameTimeUnitYear,
  dropUnaaskedSum,
  main,
  parseArgs,
  reviewTailResidual,
  tailResidualCensus,
  tailResidualVerdictOf,
} from '../eval/nvbench2/tail-residual.js';
import type { TailReview } from '../eval/nvbench2/tail-residual.js';
import type { ResidualSurvey } from '../eval/nvbench2/residual.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';

const TYPES: FieldTypes = { cat: 'category', grp: 'category', num: 'quantitative' };

function sample(question: string, predictions: unknown[], golds: unknown[], csv = 't.csv'): Record<string, unknown> {
  return { csv, question, predictions, golds };
}

describe('axisSortFromQuestion — categorical axis sort from the question wording', () => {
  const chart = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'sum' } } };

  it('adds y for ascending and -y for descending on the first categorical axis', () => {
    expect(axisSortFromQuestion(chart, 'Organized from lowest to highest')).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat', sort: 'y' }, y: { field: 'num', aggregate: 'sum' } },
    });
    expect(axisSortFromQuestion(chart, 'sorted from highest to lowest')).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat', sort: '-y' }, y: { field: 'num', aggregate: 'sum' } },
    });
    expect(axisSortFromQuestion({ mark: 'bar', encoding: { x: { field: 'cat', aggregate: 'mean' }, y: { field: 'cat' } } }, 'ordered ascending')).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat', aggregate: 'mean' }, y: { field: 'cat', sort: 'y' } },
    });
  });

  it('refuses missing wording, missing direction, missing encoding and unusable channels', () => {
    expect(axisSortFromQuestion(chart, 'Show it')).toBeUndefined();
    expect(axisSortFromQuestion(chart, 'sorted somehow')).toBeUndefined();
    expect(axisSortFromQuestion({ mark: 'bar' }, 'sorted ascending')).toBeUndefined();
    expect(axisSortFromQuestion({ mark: 'bar', encoding: {} }, 'sorted ascending')).toBeUndefined();
    expect(axisSortFromQuestion({ mark: 'bar', encoding: { x: 'cat', y: 'num' } }, 'sorted ascending')).toBeUndefined();
    expect(axisSortFromQuestion({ mark: 'bar', encoding: { x: { field: 'cat', sort: 'y' } } }, 'sorted ascending')).toBeUndefined();
    expect(axisSortFromQuestion({ mark: 'bar', encoding: { x: { field: 'cat', aggregate: 'mean' }, y: { field: 'cat', aggregate: 'sum' } } }, 'sorted ascending')).toBeUndefined();
  });
});

describe('binAnyChannel — bin the first unaggregated quantitative axis on range wording', () => {
  it('bins x or y when the question asks for ranges or bins', () => {
    expect(binAnyChannel({ mark: 'bar', encoding: { x: { field: 'num' }, y: { aggregate: 'count' } } }, 'ranges of 10')).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'num', bin: { maxbins: 10 } }, y: { aggregate: 'count' } },
    });
    expect(binAnyChannel({ mark: 'line', encoding: { x: { field: 'cat', aggregate: 'mean' }, y: { field: 'num' } } }, 'a histogram')).toEqual({
      mark: 'line',
      encoding: { x: { field: 'cat', aggregate: 'mean' }, y: { field: 'num', bin: { maxbins: 10 } } },
    });
  });

  it('refuses without wording, encoding, or an eligible channel', () => {
    expect(binAnyChannel({ mark: 'bar', encoding: { x: { field: 'num' } } }, 'plot it')).toBeUndefined();
    expect(binAnyChannel({ mark: 'bar' }, 'ranges')).toBeUndefined();
    expect(binAnyChannel({ mark: 'bar', encoding: {} }, 'ranges')).toBeUndefined();
    expect(binAnyChannel({ mark: 'bar', encoding: { x: 'num' } }, 'ranges')).toBeUndefined();
    expect(binAnyChannel({ mark: 'bar', encoding: { x: { field: 'num', bin: { maxbins: 5 } }, y: { field: 'num', aggregate: 'mean' } } }, 'ranges')).toBeUndefined();
  });
});

describe('dateNameTimeUnitYear — year or date-named axis without a time unit', () => {
  it('adds timeUnit year on a year, date or _year field', () => {
    expect(dateNameTimeUnitYear({ mark: 'bar', encoding: { x: { field: 'year' }, y: { aggregate: 'count' } } })).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'year', timeUnit: 'year' }, y: { aggregate: 'count' } },
    });
    expect(dateNameTimeUnitYear({ mark: 'line', encoding: { x: { field: 'invoice_date' }, y: { field: 'num' } } })).toEqual({
      mark: 'line',
      encoding: { x: { field: 'invoice_date', timeUnit: 'year' }, y: { field: 'num' } },
    });
    expect(dateNameTimeUnitYear({ mark: 'line', encoding: { x: { field: 'cat' }, y: { field: 'FoundedDate' } } })).toEqual({
      mark: 'line',
      encoding: { x: { field: 'cat' }, y: { field: 'FoundedDate', timeUnit: 'year' } },
    });
    expect(dateNameTimeUnitYear({ mark: 'line', encoding: { x: { field: 'start_year' } } })).toEqual({
      mark: 'line',
      encoding: { x: { field: 'start_year', timeUnit: 'year' } },
    });
  });

  it('refuses missing encoding, existing time units and non-date fields', () => {
    expect(dateNameTimeUnitYear({ mark: 'bar' })).toBeUndefined();
    expect(dateNameTimeUnitYear({ mark: 'bar', encoding: {} })).toBeUndefined();
    expect(dateNameTimeUnitYear({ mark: 'bar', encoding: { x: 'year' } })).toBeUndefined();
    expect(dateNameTimeUnitYear({ mark: 'bar', encoding: { x: { field: 'year', timeUnit: 'month' } } })).toBeUndefined();
    expect(dateNameTimeUnitYear({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } })).toBeUndefined();
  });
});

describe('dropUnaaskedSum — remove a sum aggregate when no aggregate is asked', () => {
  it('drops sum on y or theta and keeps the rest of the channel', () => {
    expect(dropUnaaskedSum({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'sum' } } }, 'Show num by cat')).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { field: 'num' } },
    });
    expect(dropUnaaskedSum({ mark: 'arc', encoding: { color: { field: 'cat' }, theta: { field: 'num', aggregate: 'sum' } } }, 'Draw it')).toEqual({
      mark: 'arc',
      encoding: { color: { field: 'cat' }, theta: { field: 'num' } },
    });
  });

  it('refuses aggregate wording, missing encoding and non-sum aggregates', () => {
    expect(dropUnaaskedSum({ mark: 'bar', encoding: { y: { field: 'num', aggregate: 'sum' } } }, 'Show the total')).toBeUndefined();
    expect(dropUnaaskedSum({ mark: 'bar' }, 'Show it')).toBeUndefined();
    expect(dropUnaaskedSum({ mark: 'bar', encoding: {} }, 'Show it')).toBeUndefined();
    expect(dropUnaaskedSum({ mark: 'bar', encoding: { y: { field: 'num', aggregate: 'mean' }, theta: { field: 'num', aggregate: 'count' } } }, 'Show it')).toBeUndefined();
    expect(dropUnaaskedSum({ mark: 'bar', encoding: { y: 'num' } }, 'Show it')).toBeUndefined();
  });
});

describe('tailResidualCensus — three buckets with diagnostics and ceilings', () => {
  it('records option kinds, aggregate transitions and both unparseable reasons', () => {
    const artifact = {
      failed: 7,
      truncated: 2,
      samples: [
        sample('sorted ascending', [{ mark: 'arc', encoding: { color: { field: 'cat' } } }], [
          { mark: 'arc', encoding: { color: { field: 'cat', sort: 'y' } } },
        ]),
        sample('binned', [{ mark: 'bar', encoding: { x: { field: 'num' } } }], [
          { mark: 'bar', encoding: { x: { field: 'num', bin: { maxbins: 10 } } } },
        ]),
        sample('timed', [{ mark: 'bar', encoding: { x: { field: 'year' } } }], [
          { mark: 'bar', encoding: { x: { field: 'year', timeUnit: 'year' } } },
        ]),
        sample('stacked', [{ mark: 'bar', encoding: { x: { field: 'cat' }, color: { field: 'grp', stack: 'zero' } } }], [
          { mark: 'bar', encoding: { x: { field: 'cat' }, color: { field: 'grp' } } },
        ]),
        sample('summed', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'sum' } } }], [
          { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } },
        ]),
        sample('empty', [], [{ mark: 'bar', encoding: { x: { field: 'cat' } } }]),
        sample('bad gold', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], ['not a chart']),
      ],
    };
    const census = tailResidualCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(7);
    expect(census.failed).toBe(7);
    expect(census.buckets).toEqual({ aggregate: 1, 'encoding-option': 4, unparseable: 2 });
    expect(census.encodingDiagnostics.kinds).toEqual({ sort: 1, bin: 1, timeUnit: 1, other: 1 });
    expect(census.encodingDiagnostics.optionKeys).toEqual({ sort: 1, bin: 1, timeUnit: 1, stack: 1 });
    expect(census.aggregateDiagnostics.transitions).toEqual({ 'y: "sum" -> undefined': 1 });
    expect(census.unparseableDiagnostics).toEqual({ total: 2, noPrediction: 1, noUsableGold: 1, failedCalls: 7, truncatedCalls: 2 });
    expect(census.ceilingsPp['aggregate']).toBeCloseTo(100 / 7, 6);
  });

  it('handles an artifact with no questions, missing counters and no samples list', () => {
    const empty = tailResidualCensus({ samples: [] }, {});
    expect(empty.questions).toBe(0);
    expect(empty.ceilingsPp).toEqual({ aggregate: 0, 'encoding-option': 0, unparseable: 0 });
    expect(empty.unparseableDiagnostics.failedCalls).toBe(0);
    expect(() => tailResidualCensus({}, {})).toThrow('samples');
    const noMeta = tailResidualCensus({ samples: [sample('q', [{ mark: 'bar', encoding: {} }], [{ mark: 'line', encoding: {} }])] }, {});
    expect(noMeta.failed).toBe(1);
    expect(noMeta.buckets['unparseable']).toBe(0);
  });

  it('switches to the closest gold, records other option kinds and keeps equal options out', () => {
    const artifact = {
      samples: [
        sample('closest gold', [{ mark: 'arc', encoding: { color: { field: 'cat' } } }], [
          { mark: 'bar', encoding: { color: { field: 'cat', sort: 'y' } } },
          { mark: 'arc', encoding: { color: { field: 'cat', sort: 'y' } } },
        ]),
        sample('equal option', [
          { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'sum' }, color: { field: 'grp', stack: 'zero' } } },
        ], [
          { mark: 'bar', encoding: { x: { field: 'cat', sort: 'y' }, y: { field: 'num', aggregate: 'sum' }, color: { field: 'grp', stack: 'zero' } } },
        ]),
        sample('null prediction', [null], [{ mark: 'bar', encoding: { x: { field: 'cat' } } }]),
      ],
    };
    const census = tailResidualCensus(artifact, { 't.csv': TYPES });
    expect(census.buckets['encoding-option']).toBe(2);
    expect(census.encodingDiagnostics.kinds.sort).toBe(2);
    expect(census.unparseableDiagnostics.noPrediction).toBe(1);
  });

  it('skips passing questions, missing questions and missing or non-list golds', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'cat' } } };
    const artifact = {
      samples: [
        { csv: 't.csv', question: 'same', predictions: [chart], golds: [chart] },
        { csv: 't.csv', golds: 'not a list' },
        { csv: 't.csv', golds: [] },
        { csv: 't.csv', question: 'no predictions', golds: [chart] },
      ],
    };
    const census = tailResidualCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(2);
    expect(census.failed).toBe(1);
    expect(census.unparseableDiagnostics.noPrediction).toBe(1);
  });

  it('prices candidates on a real-shaped artifact and exposes matching apply/rewrite', () => {
    expect(TAIL_CANDIDATES.map((one) => one.id)).toEqual([...TAIL_CANDIDATE_IDS]);
    for (const one of TAIL_CANDIDATES) expect(one.apply).toBe(one.rewrite);
    const artifact = {
      split: 'dev',
      model: 'fake',
      failed: 1,
      samples: [
        sample('sorted from lowest to highest', [{
          mark: 'bar',
          encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'sum' } },
        }], [{
          mark: 'bar',
          encoding: { x: { field: 'cat', sort: 'y' }, y: { field: 'num', aggregate: 'sum' } },
        }]),
      ],
    };
    const dir = mkdtempSync(join(tmpdir(), 'nv-tail-review-'));
    const path = join(dir, 'artifact.json');
    writeFileSync(path, JSON.stringify(artifact));
    const review = reviewTailResidual(path, { types: { 't.csv': TYPES } }, 'dev');
    expect(review.label).toBe('dev');
    expect(review.split).toBe('dev');
    expect(review.model).toBe('fake');
    const bare = join(dir, 'bare.json');
    writeFileSync(bare, JSON.stringify({ samples: [sample('q', [{ mark: 'bar', encoding: {} }], [{ mark: 'line', encoding: {} }])] }));
    const bareReview = reviewTailResidual(bare, { types: {} }, 'bare');
    expect(bareReview.split).toBe('');
    expect(bareReview.model).toBe('');
    expect(review.candidates).toHaveLength(TAIL_CANDIDATE_IDS.length);
    expect(review.candidates.find((one) => one.candidate === 'axis-sort-from-question')?.wins).toBe(1);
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

function reviewOf(
  split: string,
  rows: readonly (readonly [string, boolean, number, boolean?])[],
  encodingCeiling = 1,
): TailReview {
  const kinds = {} as Record<(typeof OPTION_KINDS)[number], number>;
  for (const kind of OPTION_KINDS) kinds[kind] = 0;
  return {
    artifact: 'x',
    label: split,
    split,
    model: 'm',
    census: {
      questions: 100,
      failed: 0,
      baseF1At3: 1,
      buckets: { aggregate: 0, 'encoding-option': 0, unparseable: 0 },
      ceilingsPp: { aggregate: 0.8, 'encoding-option': encodingCeiling, unparseable: 0.2 },
      encodingDiagnostics: { total: 0, kinds, optionKeys: {} },
      aggregateDiagnostics: { total: 0, transitions: {} },
      unparseableDiagnostics: { total: 0, noPrediction: 0, noUsableGold: 0, failedCalls: 0, truncatedCalls: 0 },
    },
    candidates: rows.map(([id, clears, delta, noReg]) => surveyOf(id, split, clears, delta, noReg ?? true)),
  };
}

describe('tailResidualVerdictOf — unique candidate bar and ceiling rule', () => {
  it('pre-registers a unique candidate that clears dev and does not regress test', () => {
    const reviews = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.map((id) => [id, id === 'axis-sort-from-question', id === 'axis-sort-from-question' ? 2.5 : 0])),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, id === 'axis-sort-from-question' ? 0.4 : 0])),
    ];
    expect(tailResidualVerdictOf(reviews)).toEqual({
      action: 'preregister',
      candidate: 'axis-sort-from-question',
      reason: expect.stringContaining('Only axis-sort-from-question'),
    });
  });

  it('retires the round for several, none, ceilings above bar, missing splits, rows, shape or test regression', () => {
    const two = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.map((id) => [id, id !== 'bin-any-channel', 2.5])),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(tailResidualVerdictOf(two)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('More than one') });
    const none = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0])),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(tailResidualVerdictOf(none).reason).toContain('every tail bucket ceiling is below the bar');
    const wide = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0]), 2.5),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(tailResidualVerdictOf(wide).reason).not.toContain('every tail bucket ceiling');
    expect(tailResidualVerdictOf([reviewOf('dev', [])])).toEqual({
      action: 'no-new-arm',
      candidate: null,
      reason: expect.stringContaining('at least one dev and one test'),
    });
    const shape = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.map((id) => [id, id === 'axis-sort-from-question', 2.5, false])),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(tailResidualVerdictOf(shape).action).toBe('no-new-arm');
    const missing = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.slice(1).map((id) => [id, true, 2.5])),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(tailResidualVerdictOf(missing).action).toBe('no-new-arm');
    const testRegression = [
      reviewOf('dev', TAIL_CANDIDATE_IDS.map((id) => [id, id === 'axis-sort-from-question', 2.5])),
      reviewOf('test', TAIL_CANDIDATE_IDS.map((id) => [id, false, id === 'axis-sort-from-question' ? -0.2 : 0])),
    ];
    expect(tailResidualVerdictOf(testRegression).action).toBe('no-new-arm');
    expect(TAIL_BUCKETS).toEqual(['aggregate', 'encoding-option', 'unparseable']);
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
    expect(() => parseArgs(['--artifact'])).toThrow('bad argument');
    expect(() => parseArgs(['--artifact', 'dev=', '--metadata', 'm.json', '--out', 'o.json'])).toThrow('label=path');
  });

  it('writes the report and logs census, candidates and verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-tail-main-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: { 't.csv': TYPES } }));
    writeFileSync(artifact, JSON.stringify({
      split: 'dev',
      model: 'fake',
      samples: [
        sample('sorted from lowest to highest', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }], [
          { mark: 'bar', encoding: { x: { field: 'cat', sort: 'y' }, y: { field: 'num' } } },
        ]),
        sample('summed', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num', aggregate: 'sum' } } }], [
          { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } },
        ]),
      ],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { arms: TailReview[]; verdict: { action: string } };
    expect(report.arms).toHaveLength(1);
    expect(report.arms[0]!.census.buckets['encoding-option']).toBe(1);
    expect(report.arms[0]!.census.buckets.aggregate).toBe(1);
    expect(lines[0]).toContain('tail-residual dev:');
    expect(lines[0]).toContain('encoding-option 1');
    expect(lines.some((line) => line.includes('axis-sort-from-question'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-new-arm');
  });

  it('runs with the default logger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-tail-log-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({
      split: 'dev',
      samples: [sample('q', [{ mark: 'bar', encoding: {} }], [{ mark: 'line', encoding: {} }])],
    }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
