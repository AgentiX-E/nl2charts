import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createHashEmbeddingProvider } from '@agentix-e/nl2charts-ai';
import type { SplitRow } from '../eval/nvbench2/check.js';
import {
  CHANNEL_FEATURES,
  DEFAULT_CHANNEL_WEIGHTS,
  type ChannelPolicy,
  type ChannelWeights,
} from '../eval/nvbench2/core/channel.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';
import {
  bootstrapCi,
  stdoutLogger,
  duplicateFieldCount,
  errorMessage,
  main,
  malformedCount,
  mcnemarExact,
  parseArgs,
  replayGvs,
  samplesFromArtifact,
  schemasOf,
  summaryLine,
  type FrozenSample,
} from '../eval/nvbench2/replay-gvs.js';

const TYPES: Readonly<Record<string, FieldTypes>> = {
  'a.csv': { region: 'category', sales: 'quantitative' },
  'b.csv': { region: 'category' },
};

function row(index: number, csv: string, question: string, columns: string[], golds: unknown[]): SplitRow {
  return { index, csv, question, golds, columns, examples: {}, counts: {} };
}

const ROWS: SplitRow[] = [
  row(0, 'a.csv', 'sales by region', ['region', 'sales'], []),
  row(1, 'a.csv', 'another question over a', ['region', 'sales'], []),
  row(2, 'b.csv', 'count by region', ['region'], []),
];

const GOLD = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
const WRONG = { mark: 'bar', encoding: { x: { field: 'ghost' }, y: { field: 'sales' } } };

const RECOVERABLE: FrozenSample = {
  csv: 'a.csv',
  question: 'sales by region',
  predictions: [WRONG],
  golds: [GOLD],
};

describe('samplesFromArtifact', () => {
  it('reads a well-formed artifact', () => {
    const samples = samplesFromArtifact({ samples: [RECOVERABLE] });
    expect(samples).toEqual([RECOVERABLE]);
  });

  it('refuses an artifact without samples and a malformed sample', () => {
    expect(() => samplesFromArtifact({})).toThrow('the artifact carries no samples list (dispatch the arm with --samples)');
    expect(() => samplesFromArtifact(null)).toThrow('the artifact carries no samples list');
    expect(() => samplesFromArtifact({ samples: ['x'] })).toThrow('sample 0 is not an object');
    expect(() => samplesFromArtifact({ samples: [{ question: 'q', predictions: [], golds: [] }] })).toThrow('sample 0 has no csv');
    expect(() => samplesFromArtifact({ samples: [{ csv: 'a', predictions: [], golds: [] }] })).toThrow('sample 0 has no question');
    expect(() => samplesFromArtifact({ samples: [{ csv: 'a', question: 'q', golds: [] }] })).toThrow('sample 0 has no predictions list');
    expect(() => samplesFromArtifact({ samples: [{ csv: 'a', question: 'q', predictions: [] }] })).toThrow('sample 0 has no golds list');
  });
});

describe('schemasOf', () => {
  it('builds one schema view per table, skipping repeat csv rows', () => {
    const schemas = schemasOf(ROWS, TYPES);
    expect(schemas.size).toBe(2);
    expect(schemas.get('a.csv')).toEqual({
      columns: ['region', 'sales'],
      types: { region: 'category', sales: 'quantitative' },
      examples: {},
      counts: {},
    });
    expect(schemas.get('b.csv')?.columns).toEqual(['region']);
  });

  it('falls back to an empty type map for a table the metadata does not name', () => {
    const schemas = schemasOf([row(0, 'z.csv', 'q', ['x'], [])], {});
    expect(schemas.get('z.csv')?.types).toEqual({});
  });
});

describe('bootstrapCi', () => {
  it('returns zero for an empty vector', () => {
    expect(bootstrapCi([])).toEqual({ lower: 0, upper: 0 });
  });

  it('is deterministic for a seed and brackets the mean', () => {
    const diffs = [0, 1, 0, 0, 1, 1, 0, 0, 0, 1];
    const first = bootstrapCi(diffs, 500, 7);
    const second = bootstrapCi(diffs, 500, 7);
    expect(first).toEqual(second);
    expect(first.lower).toBeLessThanOrEqual(first.upper);
    expect(first.lower).toBeGreaterThanOrEqual(0);
    expect(first.upper).toBeLessThanOrEqual(1);
  });
});

describe('mcnemarExact', () => {
  it('returns 1 when there is no discordant pair', () => {
    expect(mcnemarExact(0, 0)).toBe(1);
  });

  it('matches the two-sided exact binomial tail', () => {
    expect(mcnemarExact(0, 3)).toBeCloseTo(0.25, 12);
    expect(mcnemarExact(3, 0)).toBeCloseTo(0.25, 12);
    expect(mcnemarExact(1, 9)).toBeCloseTo(mcnemarExact(9, 1), 12);
    expect(mcnemarExact(1, 9)).toBeLessThan(0.05);
  });
});

describe('shape helpers', () => {
  it('counts unreadable drafts and duplicate channel fields', () => {
    const duplicate = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'region' } } };
    const badMark = { mark: 'bogus', encoding: { x: { field: 'region' } } };
    const countOnly = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    expect(malformedCount([GOLD, 'x', badMark])).toBe(2);
    expect(duplicateFieldCount([GOLD, duplicate, badMark, countOnly, 'x'])).toBe(1);
  });
});

describe('replayGvs', () => {
  const schemas = schemasOf(ROWS, TYPES);

  it('repairs an unknown field from the pool and reports the paired change', async () => {
    const report = await replayGvs([RECOVERABLE], schemas, { resamples: 200, seed: 1 });
    expect(report.questions).toBe(1);
    expect(report.k).toBe(3);
    expect(report.baseline.f1[3]).toBe(0);
    // The repair is found (replace) and one more valid axis chart (sales on x, region on y) fills
    // the second slot; the third slot stays empty. Two predictions, one gold: P=1/2, R=1 -> F1 2/3.
    expect(report.gvs.f1[3]).toBeCloseTo(2 / 3, 12);
    expect(report.delta.f1['3']).toBeCloseTo(2 / 3, 12);
    expect(report.delta.discordant).toEqual({ baselineOnly: 0, gvsOnly: 1 });
    expect(report.delta.mcnemarP).toBe(1);
    expect(report.pool.oracleHits).toBe(1);
    expect(report.pool.oracleRate).toBe(1);
    expect(report.selection).toEqual({ chosen: 2, fallback: 0 });
    expect(report.sources).toEqual({ replace: 1, axis: 1 });
    expect(report.verification.rejected).toBe(6);
    expect(report.verification.codes).toEqual({ E_UNKNOWN_FIELD: 4, E_DUPLICATE_FIELD: 2 });
    expect(report.shape).toEqual({
      malformedBaseline: 0,
      malformedGvs: 0,
      duplicateBaseline: 0,
      duplicateGvs: 0,
      chartsBaseline: 1,
      chartsGvs: 2,
    });
    expect(report.embedding).toBe(false);
    expect(report.constraints).toEqual(['count-group-color']);
    expect(report.resamples).toBe(200);
    expect(report.seed).toBe(1);
  });

  it('falls back to the model reply when no candidate passes verification', async () => {
    const broken: FrozenSample = {
      csv: 'a.csv',
      question: 'sales by region',
      predictions: [{ mark: 'bogus', encoding: { x: { field: 'region' } } }],
      golds: [GOLD],
    };
    const report = await replayGvs([broken], schemas);
    expect(report.selection).toEqual({ chosen: 0, fallback: 1 });
    expect(report.shape.malformedBaseline).toBe(1);
    expect(report.shape.malformedGvs).toBe(1);
    expect(report.pool.candidates).toBe(0);
    expect(report.delta.f1['3']).toBe(0);
  });

  it('replays a question whose table the cache does not know against the empty schema', async () => {
    const unknown: FrozenSample = {
      csv: 'z.csv',
      question: 'sales by region',
      predictions: [GOLD],
      golds: [GOLD],
    };
    const report = await replayGvs([unknown], schemas);
    expect(report.selection.fallback).toBe(1);
    expect(report.verification.rejected).toBeGreaterThan(0);
    expect(report.baseline.f1[3]).toBe(1);
    expect(report.gvs.f1[3]).toBe(1);
  });

  it('skips a question with no golds from the reading and keeps vectors aligned', async () => {
    const empty: FrozenSample = { csv: 'a.csv', question: 'sales by region', predictions: [GOLD], golds: [] };
    const report = await replayGvs([empty, RECOVERABLE], schemas, { resamples: 50 });
    expect(report.questions).toBe(1);
    expect(report.delta.discordant).toEqual({ baselineOnly: 0, gvsOnly: 1 });
    expect(report.pool.oracleRate).toBe(0.5);
  });

  it('counts duplicate channel fields on the plain model reply', async () => {
    const duplicate = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'region' } } };
    const sample: FrozenSample = {
      csv: 'a.csv',
      question: 'region sales',
      predictions: [duplicate],
      golds: [GOLD],
    };
    const report = await replayGvs([sample], schemas);
    expect(report.shape.duplicateBaseline).toBe(1);
    expect(report.shape.chartsGvs).toBeLessThanOrEqual(3);
  });

  it('runs the semantic tier when a provider is injected', async () => {
    const report = await replayGvs([RECOVERABLE], schemas, { provider: createHashEmbeddingProvider() });
    expect(report.embedding).toBe(true);
    expect(report.gvs.f1[3]).toBeCloseTo(2 / 3, 12);
  });

  it('applies the shipped constraint to the reply before selection and can be switched off', async () => {
    const constrainedTypes: Readonly<Record<string, FieldTypes>> = {
      'c.csv': { region: 'category', segment: 'category' },
    };
    const constrainedSchemas = schemasOf(
      [row(0, 'c.csv', 'count by region for segment', ['region', 'segment'], [])],
      constrainedTypes,
    );
    const plain = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const grouped = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'segment' } } };
    const sample: FrozenSample = {
      csv: 'c.csv',
      question: 'count by region for segment',
      predictions: [plain],
      golds: [grouped],
    };
    const shipped = await replayGvs([sample], constrainedSchemas);
    expect(shipped.constraints).toEqual(['count-group-color']);
    expect(shipped.baseline.f1[3]).toBe(1);
    const bare = await replayGvs([sample], constrainedSchemas, { constraints: [] });
    expect(bare.constraints).toEqual([]);
    expect(bare.baseline.f1[3]).toBe(0);
    // With the constraint off the pool's add-channel edit recovers the grouping on its own.
    expect(bare.gvs.f1[3]).toBeCloseTo(0.5, 12);
    expect(bare.sources['add-channel']).toBe(1);
  });

  it('records a regression when a grounded paraphrase outranks the model\'s own chart', async () => {
    const paraphraseTypes: Readonly<Record<string, FieldTypes>> = {
      'p.csv': { alpha: 'category', beta: 'category', gamma: 'category', delta: 'category' },
    };
    const paraphraseSchemas = schemasOf([row(0, 'p.csv', 'gamma delta', ['alpha', 'beta', 'gamma', 'delta'], [])], paraphraseTypes);
    const gold = { mark: 'bar', encoding: { x: { field: 'alpha' }, y: { field: 'beta' } } };
    const sample: FrozenSample = { csv: 'p.csv', question: 'gamma delta', predictions: [gold], golds: [gold] };
    const report = await replayGvs([sample], paraphraseSchemas);
    expect(report.baseline.f1[3]).toBe(1);
    // The axis family hands the paraphrase two more slots to place gamma/delta, so the gold stays
    // in the set but two wrong charts join it: P=1/3, R=1 -> F1 1/2 (was 0 before round 512).
    expect(report.gvs.f1[3]).toBe(0.5);
    expect(report.delta.f1['3']).toBeLessThan(0);
    // The gold stays in the selected set, so the hit discordance is zero and the loss is precision.
    expect(report.delta.discordant).toEqual({ baselineOnly: 0, gvsOnly: 0 });
    expect(report.selection).toEqual({ chosen: 3, fallback: 0 });
  });

  it('counts a baseline-only hit when a policy drops the model chart', async () => {
    // The third column is a second category the question never names, so the axis family still
    // offers a valid (but wrong) chart after the model's own chart is dropped from selection.
    const zoneTypes: Readonly<Record<string, FieldTypes>> = {
      'q.csv': { region: 'category', sales: 'quantitative', zone: 'category' },
    };
    const zoneSchemas = schemasOf([row(0, 'q.csv', 'sales by region', ['region', 'sales', 'zone'], [])], zoneTypes);
    const sample: FrozenSample = { csv: 'q.csv', question: 'sales by region', predictions: [GOLD], golds: [GOLD] };
    const policy = {
      weights: {
        bias: 0, grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0,
        sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0, sourceAxis: 0,
        questionSupport: 0, schemaRoleCompat: 0,
      },
      calibrator: { kind: 'platt' as const, slope: 0, intercept: 0 },
      preserveModelOrder: false,
      dropSources: ['model'] as const,
      goldCountPrior: 3,
    };
    const report = await replayGvs([sample], zoneSchemas, { policy, resamples: 10, seed: 1 });
    expect(report.baseline.f1[3]).toBe(1);
    expect(report.gvs.f1[3]).toBe(0);
    expect(report.delta.discordant).toEqual({ baselineOnly: 1, gvsOnly: 0 });
    expect(report.selection.fallback).toBe(0);
  });

  it('handles an empty sample list', async () => {
    const report = await replayGvs([], schemas);
    expect(report.questions).toBe(0);
    expect(report.pool.oracleRate).toBe(0);
    expect(report.delta.ci95).toEqual({ lower: 0, upper: 0 });
  });

  it('widens the pool when asked and recovers a heat-map colour count the legacy pool cannot reach', async () => {
    const heatTypes: Readonly<Record<string, FieldTypes>> = {
      'h.csv': { region: 'category', sales: 'quantitative' },
    };
    const heatSchemas = schemasOf([row(0, 'h.csv', 'sales by region', ['region', 'sales'], [])], heatTypes);
    const gold = { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { aggregate: 'count' } } };
    const sample: FrozenSample = {
      csv: 'h.csv',
      question: 'sales by region',
      predictions: [{ mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' } } }],
      golds: [gold],
    };
    const legacy = await replayGvs([sample], heatSchemas, { resamples: 10 });
    expect(legacy.poolMode).toBe('legacy');
    expect(legacy.pool.oracleHits).toBe(0);
    const wide = await replayGvs([sample], heatSchemas, { pool: 'wide', resamples: 10 });
    expect(wide.poolMode).toBe('wide');
    expect(wide.pool.candidates).toBeGreaterThan(legacy.pool.candidates);
    expect(wide.pool.oracleHits).toBe(1);
    const composed = await replayGvs([sample], heatSchemas, { pool: 'composed', resamples: 10 });
    expect(composed.poolMode).toBe('composed');
    expect(composed.pool.oracleHits).toBe(1);
    const complete = await replayGvs([sample], heatSchemas, { pool: 'complete', resamples: 10 });
    expect(complete.poolMode).toBe('complete');
    expect(complete.pool.candidates).toBeGreaterThanOrEqual(composed.pool.candidates);
    const filtered = await replayGvs([sample], heatSchemas, { pool: 'complete-filter', resamples: 10 });
    expect(filtered.poolMode).toBe('complete-filter');
    expect(filtered.pool.candidates).toBeGreaterThanOrEqual(complete.pool.candidates);
  });

  it('selects with a frozen policy and reports its metadata', async () => {
    const policy = {
      weights: {
        bias: 0, grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0,
        sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0, sourceAxis: 0,
        questionSupport: 0, schemaRoleCompat: 0,
      },
      calibrator: { kind: 'platt' as const, slope: 0, intercept: 2 },
      preserveModelOrder: false,
      dropSources: [],
      goldCountPrior: 3,
    };
    const report = await replayGvs([RECOVERABLE], schemas, { policy, resamples: 20, seed: 1 });
    expect(report.policy).toEqual({
      calibrator: 'platt',
      preserveModelOrder: false,
      dropSources: [],
      goldCountPrior: 3,
    });
    // Equal scores select by pool order: the replace repair and one valid axis chart take the slots.
    expect(report.gvs.f1[3]).toBeCloseTo(2 / 3, 12);
    expect(report.selection).toEqual({ chosen: 2, fallback: 0 });
    const resolved = await replayGvs([RECOVERABLE], schemas, {
      policy: () => policy,
      resamples: 20,
      seed: 1,
    });
    expect(resolved.policy).toEqual(report.policy);
  });
});


function channelWeightsOf(overrides: Partial<ChannelWeights> = {}): ChannelWeights {
  return { ...DEFAULT_CHANNEL_WEIGHTS, ...overrides };
}

describe('replayGvs — channel policy', () => {
  const channelTypes: Readonly<Record<string, FieldTypes>> = {
    'q.csv': { zone: 'category', region: 'category', sales: 'quantitative' },
  };
  const channelSchemas = schemasOf([row(0, 'q.csv', 'sales by region', ['zone', 'region', 'sales'], [])], channelTypes);
  const MORECHART = {
    csv: 'q.csv',
    question: 'sales by region',
    predictions: [
      { mark: 'bar', encoding: { x: { field: 'zone' }, y: { field: 'sales' } } },
      { mark: 'bar', encoding: { x: { field: 'sales' }, y: { field: 'zone' } } },
      { mark: 'bar', encoding: { x: { field: 'zone' }, y: { field: 'region' } } },
      GOLD,
    ],
    golds: [GOLD],
  };
  const channelPolicy = (modelOrder: 'origin' | 'score'): ChannelPolicy => ({
    weights: channelWeightsOf({ namedShare: 4 }),
    calibrator: { kind: 'platt', slope: 1, intercept: 0 },
    preserveModelOrder: true,
    modelOrder,
    dropSources: [],
    goldCountPrior: 3,
  });

  it('reranks the model charts by the channel score and reports the policy', async () => {
    const report = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: channelPolicy('score'),
      resamples: 20,
      seed: 1,
    });
    expect(report.baseline.f1[3]).toBe(0);
    expect(report.gvs.f1[3]).toBeCloseTo(0.5, 12);
    expect(report.delta.f1['3']).toBeCloseTo(0.5, 12);
    expect(report.sources).toEqual({ model: 3 });
    expect(report.channelPolicy).toEqual({
      calibrator: 'platt',
      preserveModelOrder: true,
      modelOrder: 'score',
      dropSources: [],
      goldCountPrior: 3,
    });
    expect(report.policy).toBeUndefined();
    const byOrigin = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: channelPolicy('origin'),
      resamples: 20,
      seed: 1,
    });
    expect(byOrigin.gvs.f1[3]).toBe(0);
    const resolved = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: () => channelPolicy('score'),
      resamples: 20,
      seed: 1,
    });
    expect(resolved.channelPolicy).toEqual(report.channelPolicy);
  });

  it('reports the probability floor of the channel policy when one is set', async () => {
    const floored: ChannelPolicy = { ...channelPolicy('score'), probabilityFloor: 0.02 };
    const report = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: floored,
      resamples: 20,
      seed: 1,
    });
    expect(report.channelPolicy).toEqual({
      calibrator: 'platt',
      preserveModelOrder: true,
      modelOrder: 'score',
      dropSources: [],
      goldCountPrior: 3,
      probabilityFloor: 0.02,
    });
  });

  it('reports every calibrator map the channel policy carries', async () => {
    const mapped: ChannelPolicy = {
      ...channelPolicy('score'),
      templateCalibrators: { xy: { kind: 'platt', slope: 1, intercept: 0 } },
      sourceCalibrators: { model: { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.2 } },
      sourceTemplateCalibrators: { model: { xy: { kind: 'platt', slope: 2, intercept: -1 } } },
      rankBandCalibrators: { top1: { kind: 'platt', slope: 1, intercept: 1 } },
      sourceShrinkLambda: 50,
      expectedF1Cutoff: true,
      vetoWarnings: ['W_AGG_UNGROUNDED'],
      vetoAwareCalibration: true,
      vetoPenalties: { W_UNGROUNDED: 0.5 },
      ensembleMargin: 0.01,
      supportFeatures: true,
      queryFeatures: true,
      dedupeFallback: true,
      rescueVerified: true,
      weightObjective: 'pairwise',
    };
    const report = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: mapped,
      resamples: 20,
      seed: 1,
    });
    expect(report.channelPolicy?.templateCalibrators).toEqual(['xy']);
    expect(report.channelPolicy?.sourceCalibrators).toEqual(['model']);
    expect(report.channelPolicy?.sourceTemplateCalibrators).toEqual(['model/xy']);
    expect(report.channelPolicy?.rankBandCalibrators).toEqual(['top1']);
    expect(report.channelPolicy?.sourceShrinkLambda).toBe(50);
    expect(report.channelPolicy?.expectedF1Cutoff).toBe(true);
    expect(report.channelPolicy?.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(report.channelPolicy?.vetoAwareCalibration).toBe(true);
    expect(report.channelPolicy?.vetoPenalties).toEqual({ W_UNGROUNDED: 0.5 });
    expect(report.channelPolicy?.ensembleMargin).toBe(0.01);
    expect(report.channelPolicy?.supportFeatures).toBe(true);
    expect(report.channelPolicy?.queryFeatures).toBe(true);
    expect(report.channelPolicy?.dedupeFallback).toBe(true);
    expect(report.channelPolicy?.rescueVerified).toBe(true);
    expect(report.channelPolicy?.weightObjective).toBe('pairwise');
    // A source key without cells contributes no joint entry instead of failing the report.
    const sparse: ChannelPolicy = { ...mapped, sourceTemplateCalibrators: { model: undefined } };
    const sparseReport = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: sparse,
      resamples: 10,
      seed: 1,
    });
    expect(sparseReport.channelPolicy?.sourceTemplateCalibrators).toEqual([]);
    const plainReport = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: channelPolicy('score'),
      resamples: 10,
      seed: 1,
    });
    expect(plainReport.channelPolicy?.expectedF1Cutoff).toBeUndefined();
    expect(plainReport.channelPolicy?.vetoWarnings).toBeUndefined();
    expect(plainReport.channelPolicy?.vetoAwareCalibration).toBeUndefined();
    expect(plainReport.channelPolicy?.vetoPenalties).toBeUndefined();
    expect(plainReport.channelPolicy?.ensembleMargin).toBeUndefined();
    expect(plainReport.channelPolicy?.supportFeatures).toBeUndefined();
    expect(plainReport.channelPolicy?.queryFeatures).toBeUndefined();
    expect(plainReport.channelPolicy?.dedupeFallback).toBeUndefined();
    expect(plainReport.channelPolicy?.rescueVerified).toBeUndefined();
    expect(plainReport.channelPolicy?.weightObjective).toBeUndefined();
  });

  it('scores the support and query-relative blocks on a replay when the policy asks for them', async () => {
    const supportOnly: ChannelPolicy = {
      ...channelPolicy('score'),
      supportFeatures: true,
    };
    const supportReport = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: supportOnly,
      resamples: 10,
      seed: 1,
    });
    expect(supportReport.channelPolicy?.supportFeatures).toBe(true);
    expect(supportReport.channelPolicy?.queryFeatures).toBeUndefined();
    const queryPolicy: ChannelPolicy = {
      ...channelPolicy('score'),
      supportFeatures: true,
      queryFeatures: true,
    };
    const queryReport = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: queryPolicy,
      resamples: 10,
      seed: 1,
    });
    expect(queryReport.channelPolicy?.queryFeatures).toBe(true);
    // With a single calibrated candidate pool the replay stays deterministic under both blocks.
    expect(queryReport.gvs.f1[3]).toBe(supportReport.gvs.f1[3]);
  });

  it('drops duplicate-field charts from the fallback slice when dedupeFallback is set', async () => {
    const duplicate = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'region' } } };
    const sample: FrozenSample = {
      csv: 'q.csv',
      question: 'sales by region',
      predictions: [duplicate, GOLD],
      golds: [GOLD],
    };
    const floorPolicy = (extra: Partial<ChannelPolicy>): ChannelPolicy => ({
      ...channelPolicy('score'),
      preserveModelOrder: false,
      modelOrder: 'origin',
      calibrator: { kind: 'platt', slope: 0, intercept: -5 },
      probabilityFloor: 0.5,
      ...extra,
    });
    const base = await replayGvs([sample], channelSchemas, {
      channelPolicy: floorPolicy({}),
      resamples: 20,
      seed: 1,
    });
    expect(base.selection).toEqual({ chosen: 0, fallback: 1 });
    expect(base.shape.duplicateGvs).toBe(1);
    expect(base.shape.chartsGvs).toBe(2);
    expect(base.gvs.f1[3]).toBeCloseTo(2 / 3, 12);
    const deduped = await replayGvs([sample], channelSchemas, {
      channelPolicy: floorPolicy({ dedupeFallback: true }),
      resamples: 20,
      seed: 1,
    });
    expect(deduped.channelPolicy?.dedupeFallback).toBe(true);
    expect(deduped.selection).toEqual({ chosen: 0, fallback: 1 });
    expect(deduped.shape.duplicateGvs).toBe(0);
    expect(deduped.shape.chartsGvs).toBe(1);
    expect(deduped.gvs.f1[3]).toBeCloseTo(1, 12);
    const onlyDuplicate = await replayGvs(
      [{ ...sample, predictions: [duplicate] }],
      channelSchemas,
      { channelPolicy: floorPolicy({ dedupeFallback: true }), resamples: 10, seed: 1 },
    );
    expect(onlyDuplicate.selection).toEqual({ chosen: 0, fallback: 1 });
    expect(onlyDuplicate.shape).toMatchObject({ duplicateGvs: 0, chartsGvs: 0, malformedGvs: 0 });
    expect(onlyDuplicate.gvs.f1[3]).toBe(0);
  });

  it('rescues with the exact F1-gain rule over verified candidates when the floor abstains', async () => {
    const wrong = { mark: 'bar', encoding: { x: { field: 'ghost' }, y: { field: 'sales' } } };
    const sample: FrozenSample = {
      csv: 'q.csv',
      question: 'sales by region',
      predictions: [wrong],
      golds: [GOLD],
    };
    const rescued: ChannelPolicy = {
      ...channelPolicy('score'),
      calibrator: { kind: 'platt', slope: 0, intercept: -5 },
      probabilityFloor: 0.5,
      rescueVerified: true,
    };
    const withoutRescue = await replayGvs([sample], channelSchemas, {
      channelPolicy: { ...rescued, rescueVerified: undefined },
      resamples: 20,
      seed: 1,
    });
    expect(withoutRescue.selection).toEqual({ chosen: 0, fallback: 1 });
    expect(withoutRescue.gvs.f1[3]).toBe(0);
    const withRescue = await replayGvs([sample], channelSchemas, {
      channelPolicy: rescued,
      resamples: 20,
      seed: 1,
    });
    expect(withRescue.channelPolicy?.rescueVerified).toBe(true);
    expect(withRescue.selection.fallback).toBe(0);
    expect(withRescue.selection.chosen).toBeGreaterThan(0);
    expect(withRescue.gvs.f1[3]).toBeGreaterThan(0);
    // The rescue carries the overlap exponent, veto list and graded veto factors of the policy.
    const armed = await replayGvs([sample], channelSchemas, {
      channelPolicy: {
        ...rescued,
        overlapExponent: 0,
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoPenalties: { W_UNGROUNDED: 0.5 },
      },
      resamples: 10,
      seed: 1,
    });
    expect(armed.selection.fallback).toBe(0);
    expect(armed.selection.chosen).toBeGreaterThan(0);
    const noFloor = await replayGvs([MORECHART], channelSchemas, {
      channelPolicy: { ...channelPolicy('score'), rescueVerified: true },
      resamples: 10,
      seed: 1,
    });
    expect(noFloor.selection).toEqual({ chosen: 3, fallback: 0 });
    const broken: FrozenSample = {
      csv: 'q.csv',
      question: 'sales by region',
      predictions: [{ mark: 'bar', encoding: { x: { field: 'region', aggregate: 'sum' } } }],
      golds: [GOLD],
    };
    const empty = await replayGvs([broken], channelSchemas, {
      channelPolicy: { ...rescued, dedupeFallback: true },
      resamples: 10,
      seed: 1,
    });
    expect(empty.selection).toEqual({ chosen: 0, fallback: 1 });
  });

  it('falls back to the model reply when every candidate fails verification', async () => {
    const broken: FrozenSample = {
      csv: 'q.csv',
      question: 'sales by region',
      predictions: [{ mark: 'bar', encoding: { x: { field: 'region', aggregate: 'sum' } } }],
      golds: [GOLD],
    };
    const report = await replayGvs([broken], channelSchemas, {
      channelPolicy: channelPolicy('score'),
      resamples: 10,
      seed: 1,
    });
    expect(report.selection).toEqual({ chosen: 0, fallback: 1 });
    expect(report.verification.rejected).toBe(3);
  });
});

describe('replay CLI', () => {
  it('parses every flag and defaults the rest', () => {
    expect(parseArgs(['--artifact', 'a.json'])).toEqual({
      artifact: 'a.json', pool: 'legacy', split: 'dev', embedding: 'off', constraints: ['count-group-color'],
    });
    expect(parseArgs([
      '--artifact', 'a.json', '--split', 'test', '--cache', 'c', '--out', 'o.json', '--label', 'x', '--embedding', 'hash',
      '--constraints', 'count-group-color', '--policy', 'p.json', '--pool', 'wide',
    ])).toEqual({
      artifact: 'a.json', pool: 'wide', split: 'test', cache: 'c', out: 'o.json', label: 'x', embedding: 'hash', constraints: ['count-group-color'], policy: 'p.json',
    });
    expect(parseArgs(['--artifact', 'a.json', '--constraints', 'none']).constraints).toEqual([]);
    expect(parseArgs(['--artifact', 'a.json', '--pool', 'composed']).pool).toBe('composed');
    expect(parseArgs(['--artifact', 'a.json', '--pool', 'complete']).pool).toBe('complete');
    expect(parseArgs(['--artifact', 'a.json', '--pool', 'complete-filter']).pool).toBe('complete-filter');
  });

  it('refuses unknown flags, a missing value, a bad embedding mode and a missing artifact', () => {
    expect(() => parseArgs(['--nope', 'x'])).toThrow("nvbench2-replay-gvs: bad argument '--nope'");
    expect(() => parseArgs(['--artifact'])).toThrow("nvbench2-replay-gvs: bad argument '--artifact'");
    expect(() => parseArgs(['--artifact', 'a.json', '--embedding', 'openai'])).toThrow(
      "nvbench2-replay-gvs: --embedding must be one of off, auto, config, hash, zhipu; got 'openai'",
    );
    expect(() => parseArgs(['--split', 'dev'])).toThrow('nvbench2-replay-gvs: --artifact is required');
    expect(() => parseArgs(['--artifact', 'a.json', '--constraints', 'ghost-rule'])).toThrow(
      "nvbench2-replay-gvs: unknown constraint 'ghost-rule' (shipped: count-group-color)",
    );
    expect(() => parseArgs(['--artifact', 'a.json', '--pool', 'huge'])).toThrow(
      "nvbench2-replay-gvs: --pool must be legacy, wide, composed, complete or complete-filter; got 'huge'",
    );
  });

  it('formats the summary line', async () => {
    const report = await replayGvs([RECOVERABLE], schemasOf(ROWS, TYPES), { resamples: 10 });
    const line = summaryLine(report, 'chat-dev');
    expect(line).toContain('nvbench2 replay-gvs [chat-dev]: questions 1');
    expect(line).toContain('F1@3 0.00% -> 66.67%');
    expect(line).toContain('delta 66.67pp');
    expect(line).toContain('embedding off');
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
  });

  it('runs the CLI end to end over a temporary cache and artifact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvreplay-'));
    const split = [
      {
        csv_file: 'a.csv',
        nl_query: 'sales by region',
        gold_answer: JSON.stringify([GOLD]),
        table_schema: JSON.stringify({
          table_columns: ['region', 'sales'],
          column_examples: {},
          unique_value_counts: {},
        }),
      },
    ];
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(split));
    const artifact = join(dir, 'arm.json');
    writeFileSync(artifact, JSON.stringify({ samples: [RECOVERABLE] }));
    const out = join(dir, 'nested', 'replay.json');
    const policyPath = join(dir, 'policy.json');
    writeFileSync(policyPath, JSON.stringify({
      weights: {
        bias: 0, grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0,
        sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0, sourceAxis: 0,
        questionSupport: 0, schemaRoleCompat: 0,
      },
      calibrator: { kind: 'platt', slope: 0, intercept: 2 },
      preserveModelOrder: false,
      dropSources: [],
      goldCountPrior: 3,
    }));
    const lines: string[] = [];
    const status = await main(
      ['--artifact', artifact, '--split', 'dev', '--cache', dir, '--out', out, '--label', 'chat-dev', '--embedding', 'hash', '--policy', policyPath],
      (line) => lines.push(line),
    );
    expect(status).toBe(0);
    expect(lines[0]).toContain('nvbench2 replay-gvs [chat-dev]');
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      label: string; artifact: string; split: string; embedding: boolean; constraints: string[]; policy: { calibrator: string };
    };
    expect(written.label).toBe('chat-dev');
    expect(written.artifact).toBe(artifact);
    expect(written.split).toBe('dev');
    expect(written.embedding).toBe(true);
    expect(written.constraints).toEqual(['count-group-color']);
    expect(written.policy.calibrator).toBe('platt');
  });

  it('logs through stdoutLogger and defaults the label to the split with embedding off', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stdoutLogger('hello');
    expect(spy).toHaveBeenCalledWith('hello\n');
    spy.mockRestore();

    const dir = mkdtempSync(join(tmpdir(), 'nvreplay-off-'));
    const split = [
      {
        csv_file: 'a.csv',
        nl_query: 'sales by region',
        gold_answer: JSON.stringify([GOLD]),
        table_schema: JSON.stringify({ table_columns: ['region', 'sales'], column_examples: {}, unique_value_counts: {} }),
      },
    ];
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(split));
    const artifact = join(dir, 'arm.json');
    writeFileSync(artifact, JSON.stringify({ samples: [RECOVERABLE] }));
    const lines: string[] = [];
    expect(await main(['--artifact', artifact, '--cache', dir], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('nvbench2 replay-gvs [dev]');
    expect(lines[0]).toContain('embedding off');
  });

  it('reports a cold metadata file, a cold split and bad arguments as exit code 2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvreplay-cold-'));
    const lines: string[] = [];
    const artifact = join(dir, 'arm.json');
    writeFileSync(artifact, JSON.stringify({ samples: [RECOVERABLE] }));
    expect(await main(['--artifact', artifact, '--cache', dir], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('metadata is cold');
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    const missing: string[] = [];
    expect(await main(['--artifact', artifact, '--split', 'test', '--cache', dir], (line) => missing.push(line))).toBe(2);
    expect(missing[0]).toContain('split is cold');
    const bad: string[] = [];
    expect(await main(['--bogus'], (line) => bad.push(line))).toBe(2);
    expect(bad[0]).toContain('nvbench2-replay-gvs: bad argument');
    writeFileSync(join(dir, 'dev.json'), JSON.stringify([]));
    const badPolicy: string[] = [];
    const policyPath = join(dir, 'bad-policy.json');
    writeFileSync(policyPath, JSON.stringify({ weights: 1 }));
    expect(await main(['--artifact', artifact, '--cache', dir, '--policy', policyPath], (line) => badPolicy.push(line))).toBe(2);
    expect(badPolicy[0]).toContain('policy: weights must be an object');
  });
});

describe('replay CLI — channel policy file', () => {
  it('parses the channel policy flag and refuses both policy files at once', () => {
    const parsed = parseArgs(['--artifact', 'a.json', '--channel-policy', 'c.json']);
    expect(parsed.channelPolicy).toBe('c.json');
    expect(parsed.policy).toBeUndefined();
    expect(() => parseArgs(['--artifact', 'a.json', '--policy', 'p.json', '--channel-policy', 'c.json']))
      .toThrow('nvbench2-replay-gvs: --policy and --channel-policy are mutually exclusive');
  });

  it('replays with a channel policy file and reports its metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvreplay-channel-'));
    const split = [
      {
        csv_file: 'q.csv',
        nl_query: 'sales by region',
        gold_answer: JSON.stringify([GOLD]),
        table_schema: JSON.stringify({
          table_columns: ['zone', 'region', 'sales'],
          column_examples: {},
          unique_value_counts: {},
        }),
      },
    ];
    const types: Readonly<Record<string, FieldTypes>> = {
      'q.csv': { zone: 'category', region: 'category', sales: 'quantitative' },
    };
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(split));
    const artifact = join(dir, 'arm.json');
    writeFileSync(artifact, JSON.stringify({
      samples: [{
        csv: 'q.csv',
        question: 'sales by region',
        predictions: [
          { mark: 'bar', encoding: { x: { field: 'zone' }, y: { field: 'sales' } } },
          { mark: 'bar', encoding: { x: { field: 'zone' }, y: { field: 'region' } } },
          { mark: 'bar', encoding: { x: { field: 'sales' }, y: { field: 'zone' } } },
          GOLD,
        ],
        golds: [GOLD],
      }],
    }));
    const channelPath = join(dir, 'channel.json');
    const weights = Object.fromEntries(CHANNEL_FEATURES.map((name) => [name, 0]));
    writeFileSync(channelPath, JSON.stringify({
      weights: { bias: 0, ...weights, namedShare: 4 },
      calibrator: { kind: 'platt', slope: 1, intercept: 0 },
      preserveModelOrder: true,
      modelOrder: 'score',
      dropSources: [],
      goldCountPrior: 3,
    }));
    const out = join(dir, 'replay.json');
    const lines: string[] = [];
    const status = await main(
      ['--artifact', artifact, '--split', 'dev', '--cache', dir, '--out', out, '--channel-policy', channelPath],
      (line) => lines.push(line),
    );
    expect(status).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      gvs: { f1: Record<string, number> };
      channelPolicy: { modelOrder: string };
    };
    expect(written.gvs.f1['3']).toBeCloseTo(0.5, 12);
    expect(written.channelPolicy.modelOrder).toBe('score');
    expect(lines[0]).toContain('F1@3 0.00% -> 50.00%');
  });
});
