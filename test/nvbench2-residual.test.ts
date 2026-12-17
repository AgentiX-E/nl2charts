import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  RESIDUAL_BUCKETS,
  RESIDUAL_CANDIDATES,
  RESIDUAL_CANDIDATE_IDS,
  arcSort,
  binRanges,
  facesOf,
  main,
  parseArgs,
  priceOnResidual,
  rectCountColor,
  residualCensus,
  residualVerdictOf,
} from '../eval/nvbench2/residual.js';
import type { Candidate } from '../eval/nvbench2/constraints.js';
import type { ResidualReview, ResidualSurvey } from '../eval/nvbench2/residual.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';

const TYPES: FieldTypes = { cat: 'category', grp: 'category', num: 'quantitative', when: 'temporal', other: 'category' };

describe('arc-sort — the order the question names', () => {
  const chart = { mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' } } };
  it('adds theta for ascending and -theta for descending orders', () => {
    expect(arcSort(chart, 'pie sorted from lowest to highest')).toEqual({
      mark: 'arc',
      encoding: { theta: { aggregate: 'count' }, color: { field: 'cat', sort: 'theta' } },
    });
    expect(arcSort(chart, 'ordered from highest to lowest')).toEqual({
      mark: 'arc',
      encoding: { theta: { aggregate: 'count' }, color: { field: 'cat', sort: '-theta' } },
    });
    expect(arcSort(chart, 'ascending order')).toEqual({
      mark: 'arc',
      encoding: { theta: { aggregate: 'count' }, color: { field: 'cat', sort: 'theta' } },
    });
    expect(arcSort(chart, 'descending order')).toEqual({
      mark: 'arc',
      encoding: { theta: { aggregate: 'count' }, color: { field: 'cat', sort: '-theta' } },
    });
  });

  it('refuses other marks, missing channels, an existing sort, and an unnamed order', () => {
    expect(arcSort({ mark: 'bar', encoding: { color: { field: 'cat' } } }, 'sorted')).toBeUndefined();
    expect(arcSort({ mark: 'arc' }, 'sorted')).toBeUndefined();
    expect(arcSort({ mark: 'arc', encoding: { color: 'cat' } }, 'sorted')).toBeUndefined();
    expect(arcSort({ mark: 'arc', encoding: { color: { field: 'cat', sort: 'theta' } } }, 'sorted')).toBeUndefined();
    expect(arcSort(chart, 'show the categories')).toBeUndefined();
    expect(arcSort(chart, 'sorted by category')).toBeUndefined();
  });
});

describe('rect-count-color — the heat-map count colour', () => {
  it('adds a count colour to a two-field rect without one', () => {
    expect(rectCountColor({ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'grp' } } })).toEqual({
      mark: 'rect',
      encoding: { x: { field: 'cat' }, y: { field: 'grp' }, color: { aggregate: 'count' } },
    });
  });

  it('refuses other marks, missing encoding, an existing colour, and incomplete axes', () => {
    expect(rectCountColor({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'grp' } } })).toBeUndefined();
    expect(rectCountColor({ mark: 'rect' })).toBeUndefined();
    expect(rectCountColor({ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'grp' }, color: { field: 'other' } } })).toBeUndefined();
    expect(rectCountColor({ mark: 'rect', encoding: { x: { aggregate: 'count' }, y: { field: 'grp' } } })).toBeUndefined();
    expect(rectCountColor({ mark: 'rect', encoding: { x: { field: 'cat' } } })).toBeUndefined();
  });
});

describe('bin-ranges — ten bins when the question asks for ranges', () => {
  it('bins an unaggregated quantitative x axis', () => {
    expect(binRanges({ mark: 'line', encoding: { x: { field: 'num' }, y: { field: 'other' } } }, 'group in ranges of 10', TYPES)).toEqual({
      mark: 'line',
      encoding: { x: { field: 'num', bin: { maxbins: 10 } }, y: { field: 'other' } },
    });
    expect(binRanges({ mark: 'line', encoding: { x: { field: 'num' } } }, 'a histogram', TYPES)?.encoding).toBeDefined();
  });

  it('refuses missing encoding, a binned or non-quantitative axis, and questions without range words', () => {
    expect(binRanges({ mark: 'line' }, 'ranges', TYPES)).toBeUndefined();
    expect(binRanges({ mark: 'line', encoding: { x: { field: 'num', bin: { maxbins: 10 } } } }, 'ranges', TYPES)).toBeUndefined();
    expect(binRanges({ mark: 'line', encoding: { x: { field: 'cat' } } }, 'ranges', TYPES)).toBeUndefined();
    expect(binRanges({ mark: 'line', encoding: { x: { aggregate: 'count' } } }, 'ranges', TYPES)).toBeUndefined();
    expect(binRanges({ mark: 'line', encoding: { x: { field: 'num' } } }, 'plot the values', TYPES)).toBeUndefined();
  });
});

describe('combined candidate — each step can fire alone', () => {
  const combined = RESIDUAL_CANDIDATES.find((one) => one.id === 'residual-combined')!;
  it('fires on an arc sort, a rect colour, a binned axis, and returns undefined when none applies', () => {
    expect(combined.rewrite({ mark: 'arc', encoding: { color: { field: 'cat' } } }, 'sorted ascending', TYPES)).toBeDefined();
    expect(combined.rewrite({ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'grp' } } }, 'q', TYPES)).toBeDefined();
    expect(combined.rewrite({ mark: 'line', encoding: { x: { field: 'num' } } }, 'binned ranges', TYPES)).toBeDefined();
    expect(combined.rewrite({ mark: 'bar', encoding: { x: { field: 'cat' } } }, 'q', TYPES)).toBeUndefined();
  });
  it('exposes every candidate id with an apply and a rewrite function', () => {
    expect(RESIDUAL_CANDIDATES.map((one) => one.id)).toEqual([...RESIDUAL_CANDIDATE_IDS]);
    for (const one of RESIDUAL_CANDIDATES) expect(one.apply).toBe(one.rewrite);
  });
});

describe('facesOf — structural faces separating two normalised charts', () => {
  it('names every differing face in bucket order', () => {
    const prediction = {
      mark: 'bar',
      encoding: { x: { field: 'cat', aggregate: 'sum', bin: true }, y: { aggregate: 'count' }, color: 'bad' },
      transform: [{ filter: { field: 'cat', equal: 'a' } }],
      title: 'left',
    };
    const gold = {
      mark: 'line',
      encoding: { x: { field: 'grp', aggregate: 'mean', sort: 'x' }, y: { field: 'num' } },
      transform: [],
      title: 'right',
    };
    expect(facesOf(prediction, gold)).toEqual(['mark', 'channel', 'field', 'aggregate', 'encoding-option', 'filter', 'other']);
  });

  it('returns an empty list for identical charts and ignores non-record encodings', () => {
    expect(facesOf({ mark: 'bar', encoding: { x: { field: 'cat' } } }, { mark: 'bar', encoding: { x: { field: 'cat' } } })).toEqual([]);
    expect(facesOf({ mark: 'bar', encoding: 'x' }, { mark: 'bar', encoding: { x: { field: 'cat' } } })).toEqual(['channel']);
    expect(facesOf({ mark: 'bar' }, { mark: 'bar' })).toEqual([]);
  });
});

describe('residualCensus — post-shipped-constraint buckets', () => {
  it('skips matched questions and buckets failures by their first face', () => {
    const artifact = {
      samples: [
        {
          csv: 't.csv',
          question: 'count per grp',
          predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
          golds: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } } }],
        },
        {
          csv: 't.csv',
          question: 'q',
          predictions: [{ mark: 'line', encoding: { x: { field: 'cat' } } }],
          golds: [{ mark: 'line', encoding: { x: { field: 'grp' } } }],
        },
        {
          csv: 't.csv',
          question: 'q',
          predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' } } }],
          golds: [
            { mark: 'line', encoding: { x: { field: 'cat' } } },
            { mark: 'bar', encoding: { x: { field: 'grp' } } },
          ],
        },
        {
          csv: 't.csv',
          question: 'q',
          predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' } } }],
          golds: [
            { mark: 'line', encoding: { x: { field: 'grp' } } },
            { mark: 'bar', encoding: { x: { field: 'grp' } } },
          ],
        },
        {
          csv: 'missing.csv',
          question: 'q',
          predictions: ['not-a-chart'],
          golds: [{ mark: 'bar', encoding: {} }],
        },
        {
          csv: 't.csv',
          question: 'q',
          predictions: [{ mark: 'bar', encoding: {} }],
          golds: ['not-a-chart'],
        },
        { csv: 't.csv', question: 'q', predictions: [], golds: [] },
        { csv: 't.csv', question: 'q', predictions: [{ mark: 'bar', encoding: {} }], golds: undefined },
        { csv: 't.csv', predictions: undefined, golds: [{ mark: 'bar', encoding: {} }] },
      ],
    };
    const census = residualCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(7);
    expect(census.failed).toBe(6);
    expect(census.baseF1At3).toBeGreaterThan(0);
    expect(Object.keys(census.buckets)).toEqual([...RESIDUAL_BUCKETS]);
    expect(census.buckets.field).toBe(2);
    expect(census.buckets.mark).toBe(1);
    expect(census.buckets.unparseable).toBe(3);
  });

  it('refuses an artifact with no samples list', () => {
    expect(() => residualCensus({}, {})).toThrow('samples');
  });
});

describe('priceOnResidual — a candidate on top of the shipped constraints', () => {
  const artifact = {
    split: 'dev',
    samples: [
      {
        csv: 't.csv',
        question: 'sort ascending',
        predictions: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' } } }],
        golds: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat', sort: 'theta' } } }],
      },
      {
        csv: 't.csv',
        question: 'q',
        predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' } } }],
        golds: [{ mark: 'line', encoding: { x: { field: 'cat' } } }],
      },
      { csv: 't.csv', question: 'q', predictions: [], golds: [] },
      { csv: 't.csv', predictions: ['raw'], golds: [{ mark: 'bar', encoding: {} }], },
      { csv: 't.csv', question: 'q', predictions: [], golds: undefined },
    ],
  };
  it('counts wins, losses and unchanged questions and prices the delta', () => {
    const win = RESIDUAL_CANDIDATES.find((one) => one.id === 'arc-sort')!;
    const survey = priceOnResidual(win, artifact, { 't.csv': TYPES }, 'dev');
    expect(survey.candidate).toBe('arc-sort');
    expect(survey.label).toBe('dev');
    expect(survey.split).toBe('dev');
    expect(survey.questions).toBe(5);
    expect(survey.changed).toBe(1);
    expect(survey.wins).toBe(1);
    expect(survey.losses).toBe(0);
    expect(survey.deltaPp).toBeGreaterThan(0);
    expect(survey.clearsBar).toBe(false);
    expect(survey.shape.noRegression).toBe(true);
  });

  it('counts a candidate that changes a chart into a loss', () => {
    const bad: Candidate = {
      id: 'bad',
      mechanism: 'break the matching chart',
      apply: (chart) => ({ ...chart, mark: 'point' }),
      rewrite: (chart) => ({ ...chart, mark: 'point' }),
    };
    const matched = {
      split: 'dev',
      samples: [{
        csv: 't.csv',
        question: 'q',
        predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' } } }],
        golds: [{ mark: 'bar', encoding: { x: { field: 'cat' } } }],
      }],
    };
    const survey = priceOnResidual(bad, matched, { 't.csv': TYPES }, 'dev');
    expect(survey.losses).toBe(1);
    expect(survey.deltaPp).toBeLessThan(0);
  });

  it('flags a shape regression when a rewrite adds duplicate fields', () => {
    const duplicate: Candidate = {
      id: 'dup',
      mechanism: 'duplicate fields',
      apply: (chart) => {
        const encoding = chart.encoding as Record<string, unknown>;
        return { ...chart, encoding: { ...encoding, size: encoding.x } };
      },
      rewrite: (chart) => {
        const encoding = chart.encoding as Record<string, unknown>;
        return { ...chart, encoding: { ...encoding, size: encoding.x } };
      },
    };
    expect(priceOnResidual(duplicate, artifact, { 't.csv': TYPES }, 'dev').shape.noRegression).toBe(false);
  });

  it('refuses an artifact without samples', () => {
    const win = RESIDUAL_CANDIDATES[0]!;
    expect(() => priceOnResidual(win, {}, {}, 'dev')).toThrow('samples');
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

function reviewOf(split: string, rows: readonly (readonly [string, boolean, number, boolean?])[]): ResidualReview {
  return {
    artifact: 'x',
    label: split,
    split,
    model: 'm',
    census: { questions: 1, failed: 0, baseF1At3: 1, buckets: Object.fromEntries(RESIDUAL_BUCKETS.map((bucket) => [bucket, 0])) as never },
    candidates: rows.map(([id, clears, delta, noReg]) => surveyOf(id, split, clears, delta, noReg ?? true)),
  };
}

describe('residualVerdictOf — the four-arm bar', () => {
  it('pre-registers the unique candidate that clears dev and holds test', () => {
    const reviews = [
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.map((id) => [id, id === 'arc-sort', id === 'arc-sort' ? 2.5 : 0.1])),
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.map((id) => [id, id === 'arc-sort', id === 'arc-sort' ? 2.2 : 0.0])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, id === 'arc-sort' ? 0.4 : -0.1])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(residualVerdictOf(reviews)).toEqual({
      action: 'preregister',
      candidate: 'arc-sort',
      reason: expect.stringContaining('Only arc-sort'),
    });
  });

  it('retires the round when more than one candidate passes, none passes, or a split is missing', () => {
    const two = [
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.map((id) => [id, id === 'arc-sort' || id === 'rect-count-color', 2.5])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(residualVerdictOf(two)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('More than one') });
    const none = [
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, 0])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(residualVerdictOf(none)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('No candidate') });
    expect(residualVerdictOf([reviewOf('dev', [])])).toEqual({
      action: 'no-new-arm',
      candidate: null,
      reason: expect.stringContaining('at least one dev and one test'),
    });
  });

  it('rejects a candidate with a shape regression, a missing row, or a test regression', () => {
    const shape = [
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.map((id) => [id, id === 'arc-sort', 2.5, false])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(residualVerdictOf(shape).action).toBe('no-new-arm');
    const missing = [
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.slice(1).map((id) => [id, true, 2.5])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(residualVerdictOf(missing).action).toBe('no-new-arm');
    const testRegression = [
      reviewOf('dev', RESIDUAL_CANDIDATE_IDS.map((id) => [id, id === 'arc-sort', 2.5])),
      reviewOf('test', RESIDUAL_CANDIDATE_IDS.map((id) => [id, false, id === 'arc-sort' ? -0.2 : 0])),
    ];
    expect(residualVerdictOf(testRegression).action).toBe('no-new-arm');
  });
});

describe('parseArgs and main — the command line', () => {
  it('parses artifact pairs, metadata and out', () => {
    expect(parseArgs(['--artifact', 'dev=a.json', '--artifact', 'test=b.json', '--metadata', 'm.json', '--out', 'o.json'])).toEqual({
      labels: ['dev', 'test'],
      artifacts: ['a.json', 'b.json'],
      metadata: 'm.json',
      out: 'o.json',
    });
  });

  it('refuses bad flags, malformed artifact pairs, and missing required flags', () => {
    expect(() => parseArgs(['--bad', 'x'])).toThrow('bad argument');
    expect(() => parseArgs(['--artifact', 'noequals', '--metadata', 'm.json', '--out', 'o.json'])).toThrow('label=path');
    expect(() => parseArgs(['--artifact', '=a', '--metadata', 'm.json', '--out', 'o.json'])).toThrow('label=path');
    expect(() => parseArgs(['--metadata', 'm.json', '--out', 'o.json'])).toThrow('at least one --artifact');
    expect(() => parseArgs(['--artifact', 'dev=a.json', '--out', 'o.json'])).toThrow('--metadata');
    expect(() => parseArgs(['--artifact', 'dev=a.json', '--metadata', 'm.json'])).toThrow('--out');
  });

  it('writes the report and logs census, candidates and verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-residual-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: { 't.csv': TYPES } }));
    writeFileSync(artifact, JSON.stringify({
      split: 'dev',
      model: 'fake',
      samples: [
        {
          csv: 't.csv',
          question: 'sort ascending',
          predictions: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' } } }],
          golds: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat', sort: 'theta' } } }],
        },
        {
          csv: 't.csv',
          question: 'q',
          predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' } } }],
          golds: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
        },
      ],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { arms: ResidualReview[]; verdict: { action: string } };
    expect(report.arms).toHaveLength(1);
    expect(report.arms[0]!.census.questions).toBe(2);
    expect(report.arms[0]!.census.failed).toBe(2);
    expect(report.arms[0]!.census.buckets.filter).toBe(0);
    expect(lines[0]).toContain('residual dev:');
    expect(lines.some((line) => line.includes('arc-sort'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-new-arm');
    expect(lines.join('\n')).toContain('channel');
  });

  it('defaults a missing split and model, and logs none when no bucket is populated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-residual-empty-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({
      samples: [{ question: 'q', predictions: [{ mark: 'bar', encoding: {} }], golds: [{ mark: 'bar', encoding: {} }] }],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('none');
  });

  it('runs with the default logger as a process entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-residual-log-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples: [{ csv: 't.csv', question: 'q', predictions: [{ mark: 'bar', encoding: {} }], golds: [{ mark: 'line', encoding: {} }] }] }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
