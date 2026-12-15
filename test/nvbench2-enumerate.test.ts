import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHIPPED_CAP,
  acceptsDtype,
  barsOf,
  enumerateCharts,
  freeChannelOf,
  main,
  replayEnumerate,
} from '../eval/nvbench2/enumerate.js';
import type { ReplayOutcome } from '../eval/nvbench2/enumerate.js';
import type { FieldTypes, Reading } from '../eval/nvbench2/judge.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-enumerate-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const chart = (encoding: Record<string, unknown>, mark = 'bar', transform?: unknown): Record<string, unknown> => ({
  mark,
  encoding,
  ...(transform === undefined ? {} : { transform }),
});

const types: FieldTypes = {
  a: 'category',
  b: 'category',
  c: 'quantitative',
  money: 'quantitative',
};

describe('choosing the free channel', () => {
  it('returns the channel with the most distinct fields, breaking ties in channel order', () => {
    const predictions = [
      chart({ x: { field: 'a' }, color: { field: 'b' } }),
      chart({ x: { field: 'b' }, color: { field: 'a' } }),
    ];
    expect(freeChannelOf(predictions)).toBe('x');
    expect(freeChannelOf([])).toBeUndefined();
    expect(freeChannelOf([chart({ x: { field: 'a' } })])).toBeUndefined();
    expect(freeChannelOf([chart({ x: 'a' }), chart({ x: 'b' })])).toBe('x');
    expect(freeChannelOf([null, { encoding: 'bad' }, chart({})])).toBeUndefined();
    expect(freeChannelOf([{ encoding: { x: { aggregate: 'sum' } } }, chart({ x: { field: 'a' } })])).toBeUndefined();
  });
});

describe('the dtype rule per channel', () => {
  it('accepts exactly the channels the golds use for each column kind', () => {
    expect(acceptsDtype('color', 'category', false)).toBe(true);
    expect(acceptsDtype('color', 'quantitative', false)).toBe(false);
    expect(acceptsDtype('size', 'quantitative', true)).toBe(true);
    expect(acceptsDtype('size', 'category', false)).toBe(false);
    expect(acceptsDtype('theta', 'quantitative', true)).toBe(true);
    expect(acceptsDtype('theta', 'category', false)).toBe(false);
    expect(acceptsDtype('x', 'category', false)).toBe(true);
    expect(acceptsDtype('x', 'quantitative', false)).toBe(true);
    expect(acceptsDtype('x', 'temporal', false)).toBe(false);
    expect(acceptsDtype('y', 'category', false)).toBe(true);
    expect(acceptsDtype('y', 'quantitative', true)).toBe(true);
    expect(acceptsDtype('y', 'category', true)).toBe(false);
    expect(acceptsDtype('other', 'category', false)).toBe(false);
  });
});

describe('enumerating the free axis', () => {
  it('adds one chart per remaining eligible column and never drops an original', () => {
    const predictions = [
      chart({ x: { field: 'a' }, y: { field: 'c' }, color: { field: 'b' } }),
      chart({ x: { field: 'b' }, y: { field: 'c' }, color: { field: 'b' } }),
    ];
    const result = enumerateCharts(predictions, { ...types, a: 'category', b: 'category', c: 'quantitative', money: 'quantitative' });
    expect(result.freeChannel).toBe('x');
    expect(result.added).toEqual(['money']);
    expect(result.predictions[0]).toBe(predictions[0]);
    expect(result.predictions[1]).toBe(predictions[1]);
    expect(result.predictions).toHaveLength(3);
    expect(result.predictions[2]).toEqual(chart({ x: { field: 'money' }, y: { field: 'c' }, color: { field: 'b' } }));
  });

  it('reuses a string channel as a field object and preserves an aggregate', () => {
    const stringChart = [chart({ x: 'a', y: { field: 'c', aggregate: 'mean' } }), chart({ x: 'b', y: { field: 'c', aggregate: 'mean' } })];
    const withString = enumerateCharts(stringChart, types);
    expect(withString.added).toEqual(['money']);
    expect((withString.predictions[2] as { encoding: { x: unknown } }).encoding.x).toEqual({ field: 'money' });

    const aggregated: FieldTypes = { a: 'quantitative', b: 'quantitative', label: 'category' };
    const yVaries = [
      chart({ x: { field: 'label' }, y: { field: 'a', aggregate: 'sum' } }),
      chart({ x: { field: 'label' }, y: { field: 'b', aggregate: 'sum' } }),
    ];
    const result = enumerateCharts(yVaries, aggregated);
    expect(result.freeChannel).toBe('y');
    expect(result.added).toEqual([]);
    expect(result.skipped).toBe('no-eligible-column');
  });

  it('stops at the shipped cap and reports why it added nothing', () => {
    const base = chart({ x: { field: 'a' }, y: { field: 'c' } });
    const vary = [base, chart({ x: { field: 'b' }, y: { field: 'c' } }), chart({ x: { field: 'a' }, y: { field: 'c' } }), chart({ x: { field: 'b' }, y: { field: 'c' } })];
    const result = enumerateCharts(vary, types);
    expect(result.predictions).toHaveLength(SHIPPED_CAP);
    expect(result.added).toEqual(['money']);
    expect(enumerateCharts(vary, types, { cap: 2 }).skipped).toBe('already-at-cap');
    expect(enumerateCharts([chart({ x: { field: 'a' } })], types).skipped).toBe('no-variation');
    const withNulls = enumerateCharts([null, chart({ x: { field: 'a' } }), chart({ x: { field: 'b' } })], types);
    expect(withNulls.added).toEqual(['c', 'money']);
    const capped = enumerateCharts([null, chart({ x: { field: 'a' } }), chart({ x: { field: 'b' } })], { a: 'category', b: 'category', c: 'category', d: 'category', e: 'category' }, { cap: 4 });
    expect(capped.added).toEqual(['c']);
    expect(enumerateCharts([chart({ x: { field: 'a' } }), chart({ x: { field: 'b' } })], { a: 'category', b: 'category' }, { cap: 5 }).skipped).toBe('no-eligible-column');
  });

  it('caps the number of added charts when the precision guard is on', () => {
    const withNulls = [null, chart({ x: { field: 'a' } }), chart({ x: { field: 'b' } })];
    expect(enumerateCharts(withNulls, types, { maxAdded: 1 }).added).toEqual(['c']);
    expect(enumerateCharts(withNulls, types, { maxAdded: 0 }).added).toEqual([]);
    expect(enumerateCharts(withNulls, types, { maxAdded: 2 }).added).toEqual(['c', 'money']);
  });

  it('excludes fields named only in a transform filter from the eligible set', () => {
    const predictions = [
      chart({ x: { field: 'a' }, y: { field: 'c' } }, 'bar', [{ filter: { field: 'money', gt: 1 } }]),
      chart({ x: { field: 'b' }, y: { field: 'c' } }, 'bar', [{ filter: { field: 'money', gt: 1 } }]),
    ];
    const result = enumerateCharts(predictions, types);
    expect(result.added).toEqual([]);
    expect(result.skipped).toBe('no-eligible-column');
  });
});

const sampleArtifact = {
  split: 'dev',
  model: 'test-model',
  rules: ['count'],
  samples: [
    {
      csv: 't.csv',
      predictions: [
        chart({ x: { field: 'a' }, y: { field: 'c' } }),
        chart({ x: { field: 'b' }, y: { field: 'c' } }),
      ],
      golds: [
        chart({ x: { field: 'a' }, y: { field: 'c' } }),
        chart({ x: { field: 'b' }, y: { field: 'c' } }),
        chart({ x: { field: 'money' }, y: { field: 'c' } }),
      ],
    },
    {
      csv: 't.csv',
      predictions: [chart({ x: { field: 'a' }, y: { field: 'c' } })],
      golds: [chart({ x: { field: 'a' }, y: { field: 'c' } })],
    },
  ],
};

describe('replaying the step over frozen samples', () => {
  it('scores both sides with the judge and keeps the invariants countable', () => {
    const outcome = replayEnumerate(sampleArtifact, { 't.csv': types }, { resamples: 200, seed: 1 });
    expect(outcome.questions).toBe(2);
    const capped = replayEnumerate(sampleArtifact, { 't.csv': types }, { resamples: 200, seed: 1, maxAdded: 1 });
    expect(capped.addedCharts).toBe(1);
    expect(outcome.changedQuestions).toBe(1);
    expect(outcome.addedCharts).toBe(1);
    expect(outcome.droppedOriginals).toBe(0);
    expect(outcome.meanCharts.base).toBe(1.5);
    expect(outcome.meanCharts.arm).toBe(2);
    expect(outcome.comparison.k).toBe(3);
    expect(outcome.base.f1[3]).toBeGreaterThan(0);
    expect(outcome.skipped['no-variation']).toBe(1);
    expect(outcome.eligibleConsidered).toBeGreaterThan(0);
  });

  it('rejects malformed artifacts and samples with a message naming the field', () => {
    expect(() => replayEnumerate(null, {})).toThrow('not an object');
    expect(() => replayEnumerate({ split: 'dev' }, {})).toThrow('no samples');
    expect(() => replayEnumerate({ samples: [null] }, {})).toThrow('sample 0 is not an object');
    expect(() => replayEnumerate({ samples: [{}] }, {})).toThrow('sample 0 names no csv');
    expect(() => replayEnumerate({ samples: [{ csv: 't.csv' }] }, {})).toThrow('sample 0 has no predictions');
    expect(() => replayEnumerate({ samples: [{ csv: 't.csv', predictions: [] }] }, {})).toThrow('sample 0 has no golds');
    expect(() => replayEnumerate({ samples: [] }, {})).toThrow('no samples');
    const missingTypes = replayEnumerate(sampleArtifact, {}, { cap: 2, resamples: 200 });
    expect(missingTypes.questions).toBe(2);
    const fallback = replayEnumerate({ split: undefined, model: undefined, rules: 'bad', samples: sampleArtifact.samples }, {});
    expect(fallback.split).toBe('unknown');
    expect(fallback.model).toBe('unknown');
    expect(fallback.rules).toEqual([]);
  });
});

describe('the pre-registered bars', () => {
  const reading = (f1: number): Reading => ({ hit: { 3: 1 }, recall: { 3: f1 }, precision: { 3: f1 }, f1: { 3: f1 }, questions: 1 });
  const outcome = (over: Partial<ReplayOutcome>): ReplayOutcome => ({
    split: 'dev',
    model: 'm',
    rules: [],
    questions: 1,
    base: reading(0.3),
    arm: reading(0.33),
    comparison: { k: 3, base: 0.3, arm: 0.33, delta: 0.03, low: 0.01, high: 0.05, questions: 1, resamples: 10, separated: true },
    meanCharts: { base: 2, arm: 2.5 },
    changedQuestions: 1,
    addedCharts: 1,
    droppedOriginals: 0,
    skipped: {},
    eligibleConsidered: 1,
    ...over,
  });

  it('passes both bars only when the delta and the lower bound clear them', () => {
    const pass = barsOf(outcome({}));
    expect(pass.devDeltaPp).toBeCloseTo(3);
    expect(pass.devPass).toBe(true);
    expect(pass.testPass).toBe(true);
    const fail = barsOf(outcome({ comparison: { k: 3, base: 0.3, arm: 0.31, delta: 0.01, low: -0.01, high: 0.03, questions: 1, resamples: 10, separated: false }, arm: reading(0.31) }));
    expect(fail.devPass).toBe(false);
    expect(fail.testPass).toBe(false);
    expect(barsOf(outcome({ droppedOriginals: 1 })).devPass).toBe(false);
    expect(barsOf(outcome({ meanCharts: { base: 2, arm: 6 } })).cappedAtFive).toBe(false);
    expect(barsOf(outcome({ arm: reading(0.305) })).devPass).toBe(false);
    const missingK = barsOf(outcome({ arm: { ...reading(0.33), f1: {} } }));
    expect(missingK.devDeltaPp).toBeCloseTo(-30);
  });
});

describe('the replay command line', () => {
  const files = (artifact: unknown, metadata: unknown): { artifactPath: string; metadataPath: string; out: string } => {
    const dir = scratch();
    const artifactPath = join(dir, 'artifact.json');
    const metadataPath = join(dir, 'metadata.json');
    writeFileSync(artifactPath, JSON.stringify(artifact));
    writeFileSync(metadataPath, JSON.stringify(metadata));
    return { artifactPath, metadataPath, out: join(dir, 'out.json') };
  };

  it('writes the outcome to --out or to stdout', () => {
    const paths = files(sampleArtifact, { types: { 't.csv': types } });
    expect(main(['--artifact', paths.artifactPath, '--metadata', paths.metadataPath, '--out', paths.out])).toBe(0);
    const written = JSON.parse(readFileSync(paths.out, 'utf8')) as { questions: number; bars: { devPass: boolean } };
    expect(written.questions).toBe(2);
    expect(written.bars.devPass).toBe(false);

    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(main(['--artifact', paths.artifactPath, '--metadata', paths.metadataPath])).toBe(0);
    expect(write).toHaveBeenCalled();

    expect(main(['--artifact', paths.artifactPath, '--metadata', paths.metadataPath, '--out', paths.out, '--max-added', '1'])).toBe(0);
    const capped = JSON.parse(readFileSync(paths.out, 'utf8')) as { addedCharts: number };
    expect(capped.addedCharts).toBe(1);
    expect(() => main(['--artifact', paths.artifactPath, '--metadata', paths.metadataPath, '--max-added', 'x'])).toThrow(/max-added/);
  });

  it('refuses a command line missing either path', () => {
    expect(() => main([])).toThrow('--artifact and --metadata are required');
    expect(() => main(['--artifact', 'a'])).toThrow('--artifact and --metadata are required');
  });
});
