import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FIELD_CHANNEL_CANDIDATES,
  FIELD_CHANNEL_CANDIDATE_IDS,
  arcDropDuplicateTheta,
  fieldChannelCensus,
  fieldChannelVerdictOf,
  main,
  mentionsField,
  namedColumnPreference,
  parseArgs,
  rectCountColorAny,
  reviewFieldChannel,
} from '../eval/nvbench2/field-channel.js';
import type { FieldChannelReview } from '../eval/nvbench2/field-channel.js';
import type { ResidualSurvey } from '../eval/nvbench2/residual.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';

const TYPES: FieldTypes = { cat: 'category', grp: 'category', num: 'quantitative' };

describe('mentionsField — normalised question vocabulary', () => {
  it('matches underscore and multi-word names case-insensitively', () => {
    expect(mentionsField('How many faults by Fault Description?', 'fault_description')).toBe(true);
    expect(mentionsField('Show each fault description', 'fault_description')).toBe(true);
    expect(mentionsField('plot g name by g', 'g_name')).toBe(true);
    expect(mentionsField('plot the categories', 'cat')).toBe(false);
    expect(mentionsField('anything', '')).toBe(false);
    expect(mentionsField('', 'cat')).toBe(false);
    expect(mentionsField('___', '___')).toBe(false);
  });
});

describe('rect-count-color-any — any rect without a colour gets the count channel', () => {
  it('adds a count colour to a rect with x or y and no colour', () => {
    expect(rectCountColorAny({ mark: 'rect', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } })).toEqual({
      mark: 'rect',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { aggregate: 'count' } },
    });
    expect(rectCountColorAny({ mark: 'rect', encoding: { y: { field: 'num' } } })?.encoding).toBeDefined();
  });

  it('refuses other marks, missing encoding, an existing colour and empty axes', () => {
    expect(rectCountColorAny({ mark: 'bar', encoding: { x: { field: 'cat' } } })).toBeUndefined();
    expect(rectCountColorAny({ mark: 'rect' })).toBeUndefined();
    expect(rectCountColorAny({ mark: 'rect', encoding: { x: { field: 'cat' }, color: { aggregate: 'count' } } })).toBeUndefined();
    expect(rectCountColorAny({ mark: 'rect', encoding: {} })).toBeUndefined();
  });
});

describe('arc-drop-duplicate-theta — a field repeated on theta and colour collapses to a count', () => {
  it('drops the duplicate field and keeps or adds the count aggregate', () => {
    expect(arcDropDuplicateTheta({
      mark: 'arc',
      encoding: { theta: { field: 'cat', aggregate: 'count' }, color: { field: 'cat' } },
    })).toEqual({
      mark: 'arc',
      encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' } },
    });
    expect(arcDropDuplicateTheta({
      mark: 'arc',
      encoding: { theta: { field: 'cat' }, color: { field: 'cat' } },
    })).toEqual({
      mark: 'arc',
      encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' } },
    });
  });

  it('refuses other marks, malformed channels and distinct fields', () => {
    expect(arcDropDuplicateTheta({ mark: 'bar', encoding: { theta: { field: 'cat' }, color: { field: 'cat' } } })).toBeUndefined();
    expect(arcDropDuplicateTheta({ mark: 'arc' })).toBeUndefined();
    expect(arcDropDuplicateTheta({ mark: 'arc', encoding: { theta: 'cat', color: { field: 'cat' } } })).toBeUndefined();
    expect(arcDropDuplicateTheta({ mark: 'arc', encoding: { theta: { field: 'cat' }, color: 'cat' } })).toBeUndefined();
    expect(arcDropDuplicateTheta({ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' } } })).toBeUndefined();
    expect(arcDropDuplicateTheta({ mark: 'arc', encoding: { theta: { field: 'cat' }, color: { field: 'grp' } } })).toBeUndefined();
  });
});

describe('named-column-preference — swap to the unique unused column the question names', () => {
  it('replaces the unique unmentioned encoded field with the unique named schema column', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'cat' }, color: { field: 'num' } } };
    expect(namedColumnPreference(chart, 'show num by grp values', TYPES)).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'grp' }, color: { field: 'num' } },
    });
  });

  it('refuses weak signals: encoding missing, zero or several unmentioned fields, zero or several unused columns', () => {
    expect(namedColumnPreference({ mark: 'bar' }, 'show grp', TYPES)).toBeUndefined();
    expect(namedColumnPreference({ mark: 'bar', encoding: { x: { field: 'cat' } } }, 'show cat', TYPES)).toBeUndefined();
    const twoChannels = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } };
    expect(namedColumnPreference(twoChannels, 'show grp', TYPES)).toBeUndefined();
    const oneChannel = { mark: 'bar', encoding: { x: { field: 'cat' } } };
    expect(namedColumnPreference(oneChannel, 'show cat and all columns', { cat: 'category', grp: 'category', num: 'quantitative' })).toBeUndefined();
    const named = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } };
    expect(namedColumnPreference(named, 'q', { cat: 'category', num: 'quantitative', a: 'category', b: 'category' })).toBeUndefined();
    expect(namedColumnPreference(oneChannel, 'show nothing', TYPES)).toBeUndefined();
    const outsideSchema = { mark: 'bar', encoding: { x: { field: 'unknown' }, y: { aggregate: 'count' } } };
    expect(namedColumnPreference(outsideSchema, 'show grp', TYPES)).toBeUndefined();
  });
});

function sample(question: string, predictions: unknown[], golds: unknown[], csv = 't.csv'): Record<string, unknown> {
  return { csv, question, predictions, golds };
}

describe('fieldChannelCensus — residual decidability diagnostics', () => {
  it('buckets field and channel failures and records the lexical diagnostics', () => {
    const artifact = {
      samples: [
        sample('pass', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: { field: 'cat' } } }]),
        sample('show grp', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }]),
        sample('compare cat and grp', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }]),
        sample('plot values', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }]),
        sample('show cat', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }]),
        sample('show grp', [{ mark: 'bar', encoding: { x: { field: 'unknown' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }], 'other.csv'),
        sample('plot it', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }], [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } } }]),
        sample('plot it', [{ mark: 'bar', encoding: { x: { field: 'cat' }, color: { field: 'grp' } } }], [{ mark: 'bar', encoding: { x: { field: 'cat' } } }]),
        sample('plot it', [{ mark: 'point', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }], [{ mark: 'point', encoding: { x: { field: 'cat' }, y: { field: 'num' }, size: { aggregate: 'count' } } }]),
        sample('plot it', [{ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }], [{ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'num' }, color: { aggregate: 'count' } } }]),
        sample('plot it', [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }], [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } } }]),
        sample('plot it', [{ mark: 'arc', encoding: { theta: { field: 'cat', aggregate: 'count' }, color: { field: 'cat' } } }], [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'cat' }, size: { field: 'num' } } }]),
        sample('plot it', ['not-a-chart'], [{ mark: 'bar', encoding: {} }]),
        sample('plot it', [], []),
      ],
    };
    const census = fieldChannelCensus(artifact, { 't.csv': TYPES });
    expect(census.questions).toBe(13);
    expect(census.failed).toBe(12);
    expect(census.field).toBe(5);
    expect(census.channel).toBe(6);
    expect(census.fieldDiagnostics).toMatchObject({
      total: 5,
      goldInSchema: 4,
      predInSchema: 4,
      goldNamedOnly: 2,
      predNamedOnly: 1,
      bothNamed: 1,
      neitherNamed: 1,
      unusedNamed: 2,
      lexicalCeiling: 2,
    });
    expect(census.channelDiagnostics).toMatchObject({
      total: 6,
      rectNoColor: 1,
      arcDuplicateThetaColor: 1,
      barCountNoColor: 2,
      pointNoSize: 1,
    });
    expect(census.channelDiagnostics.missing.color).toBe(3);
    expect(census.channelDiagnostics.missing.size).toBe(2);
    expect(census.channelDiagnostics.extra.color).toBe(1);
  });

  it('covers missing fields, absent predictions and multiple golds', () => {
    const artifact = {
      samples: [
        sample('show grp', [{ mark: 'bar', encoding: { x: { aggregate: 'sum' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }]),
        sample('show grp', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: {} } }]),
        sample('q', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar' }]),
        sample('q', [{ mark: 'bar' }], [{ mark: 'bar', encoding: { x: { field: 'cat' } } }]),
        sample('q', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [
          { mark: 'bar', encoding: { x: { field: 'grp' } } },
          { mark: 'line', encoding: { x: { field: 'grp' } } },
        ]),
        sample('show grp', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [
          { mark: 'line', encoding: { x: { field: 'cat', aggregate: 'sum' } } },
          { mark: 'bar', encoding: { x: { field: 'grp' } } },
        ]),
        { csv: 't.csv', golds: [{ mark: 'bar', encoding: {} }] },
      ],
    };
    const census = fieldChannelCensus(artifact, { 't.csv': TYPES });
    expect(census.field).toBe(4);
    expect(census.channel).toBeGreaterThanOrEqual(2);
  });

  it('skips questions whose prediction or gold cannot be parsed and refuses missing samples', () => {
    const artifact = {
      samples: [
        sample('q', ['bad'], [{ mark: 'bar', encoding: {} }]),
        sample('q', [{ mark: 'bar', encoding: {} }], ['bad']),
        { csv: 't.csv', question: 'q', predictions: [{ mark: 'bar', encoding: {} }], golds: undefined },
      ],
    };
    const census = fieldChannelCensus(artifact, { 't.csv': TYPES });
    expect(census.failed).toBe(2);
    expect(census.field).toBe(0);
    expect(census.channel).toBe(0);
    expect(() => fieldChannelCensus({}, {})).toThrow('samples');
  });
});

describe('candidates and the four-arm verdict', () => {
  it('exposes every candidate id with matching apply and rewrite functions', () => {
    expect(FIELD_CHANNEL_CANDIDATES.map((one) => one.id)).toEqual([...FIELD_CHANNEL_CANDIDATE_IDS]);
    for (const one of FIELD_CHANNEL_CANDIDATES) expect(one.apply).toBe(one.rewrite);
  });

  it('prices candidates on top of the shipped constraint', () => {
    const artifact = {
      split: 'dev',
      samples: [
        sample('plot', [{ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }], [{ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'num' }, color: { aggregate: 'count' } } }]),
      ],
    };
    const dir = mkdtempSync(join(tmpdir(), 'nv-field-channel-'));
    const path = join(dir, 'artifact.json');
    writeFileSync(path, JSON.stringify(artifact));
    const review = reviewFieldChannel(path, { types: { 't.csv': TYPES } }, 'dev');
    expect(review.label).toBe('dev');
    expect(review.split).toBe('dev');
    expect(review.model).toBe('');
    expect(review.candidates).toHaveLength(FIELD_CHANNEL_CANDIDATE_IDS.length);
    expect(review.candidates.find((one) => one.candidate === 'rect-count-color-any')?.wins).toBe(1);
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

function reviewOf(split: string, rows: readonly (readonly [string, boolean, number, boolean?])[]): FieldChannelReview {
  return {
    artifact: 'x',
    label: split,
    split,
    model: 'm',
    census: {
      questions: 1,
      failed: 0,
      baseF1At3: 1,
      field: 0,
      channel: 0,
      fieldDiagnostics: {
        total: 0, goldInSchema: 0, predInSchema: 0, goldNamedOnly: 0, predNamedOnly: 0,
        bothNamed: 0, neitherNamed: 0, unusedNamed: 0, lexicalCeiling: 0,
      },
      channelDiagnostics: {
        total: 0, missing: {}, extra: {}, rectNoColor: 0, arcDuplicateThetaColor: 0,
        barCountNoColor: 0, pointNoSize: 0,
      },
    },
    candidates: rows.map(([id, clears, delta, noReg]) => surveyOf(id, split, clears, delta, noReg ?? true)),
  };
}

describe('fieldChannelVerdictOf — unique candidate bar', () => {
  it('pre-registers a unique candidate that clears dev and does not regress test', () => {
    const reviews = [
      reviewOf('dev', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, id === 'rect-count-color-any', id === 'rect-count-color-any' ? 2.5 : 0])),
      reviewOf('test', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, id === 'rect-count-color-any' ? 0.4 : 0])),
    ];
    expect(fieldChannelVerdictOf(reviews)).toEqual({
      action: 'preregister',
      candidate: 'rect-count-color-any',
      reason: expect.stringContaining('Only rect-count-color-any'),
    });
  });

  it('retires the round for several, none, missing splits, missing rows, shape or test regression', () => {
    const two = [
      reviewOf('dev', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, id !== 'named-column-preference', 2.5])),
      reviewOf('test', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(fieldChannelVerdictOf(two)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('More than one') });
    const none = [
      reviewOf('dev', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, 0])),
      reviewOf('test', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(fieldChannelVerdictOf(none)).toEqual({ action: 'no-new-arm', candidate: null, reason: expect.stringContaining('No candidate') });
    expect(fieldChannelVerdictOf([reviewOf('dev', [])])).toEqual({
      action: 'no-new-arm',
      candidate: null,
      reason: expect.stringContaining('at least one dev and one test'),
    });
    const shape = [
      reviewOf('dev', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, id === 'rect-count-color-any', 2.5, false])),
      reviewOf('test', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(fieldChannelVerdictOf(shape).action).toBe('no-new-arm');
    const missing = [
      reviewOf('dev', FIELD_CHANNEL_CANDIDATE_IDS.slice(1).map((id) => [id, true, 2.5])),
      reviewOf('test', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, 0])),
    ];
    expect(fieldChannelVerdictOf(missing).action).toBe('no-new-arm');
    const testRegression = [
      reviewOf('dev', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, id === 'rect-count-color-any', 2.5])),
      reviewOf('test', FIELD_CHANNEL_CANDIDATE_IDS.map((id) => [id, false, id === 'rect-count-color-any' ? -0.2 : 0])),
    ];
    expect(fieldChannelVerdictOf(testRegression).action).toBe('no-new-arm');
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
    const dir = mkdtempSync(join(tmpdir(), 'nv-field-channel-main-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: { 't.csv': TYPES } }));
    writeFileSync(artifact, JSON.stringify({
      split: 'dev',
      model: 'fake',
      samples: [
        sample('plot', [{ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }], [{ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'num' }, color: { aggregate: 'count' } } }]),
        sample('show grp', [{ mark: 'bar', encoding: { x: { field: 'cat' } } }], [{ mark: 'bar', encoding: { x: { field: 'grp' } } }]),
      ],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { arms: FieldChannelReview[]; verdict: { action: string } };
    expect(report.arms).toHaveLength(1);
    expect(report.arms[0]!.census.field).toBe(1);
    expect(report.arms[0]!.census.channel).toBe(1);
    expect(lines[0]).toContain('field-channel dev:');
    expect(lines[0]).toContain('field 1');
    expect(lines[0]).toContain('channel 1');
    expect(lines.some((line) => line.includes('rect-count-color-any'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-new-arm');
  });

  it('logs none when no field or channel bucket is populated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-field-channel-empty-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({
      samples: [sample('q', [{ mark: 'bar', encoding: {} }], [{ mark: 'bar', encoding: {} }])],
    }));
    const lines: string[] = [];
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('none');
  });

  it('runs with the default logger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nv-field-channel-log-'));
    const metadata = join(dir, 'metadata.json');
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(metadata, JSON.stringify({ types: {} }));
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples: [sample('q', [{ mark: 'bar', encoding: {} }], [{ mark: 'line', encoding: {} }])] }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--artifact', `dev=${artifact}`, '--metadata', metadata, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
