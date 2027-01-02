import { describe, expect, it } from 'vitest';
import {
  AGG_UNGROUNDED_VETO,
  CHANNEL_BASIS_FEATURES,
  CHANNEL_FEATURES,
  CHANNEL_INTERACTIONS,
  CHANNEL_SOURCE_INDICATORS,
  DEFAULT_CHANNEL_WEIGHTS,
  ENSEMBLE_LOSS_MARGIN,
  ENSEMBLE_MARGIN_GRID,
  ORIGIN_RANK_FEATURE,
  QUERY_RELATIVE_FEATURES,
  QUERY_SOURCE_NAMES,
  RANK_BAND_CALIBRATION_MIN_ROWS,
  RANK_BAND_NAMES,
  SOURCE_CALIBRATION_MIN_ROWS,
  SOURCE_SHRINK_LAMBDAS,
  SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS,
  SUPPORT_FEATURES,
  TEMPLATE_CALIBRATION_MIN_ROWS,
  UNGROUNDED_VETO,
  VERIFIER_WARN_FEATURES,
  VERIFIER_WARN_INTERACTION_FEATURES,
  applyChannelPolicy,
  channelBasisOf,
  channelDesignOf,
  channelExtrasOf,
  channelFeaturesOf,
  channelPolicyFromJson,
  channelRawScoreOf,
  channelWeightsOf,
  chooseEnsembleMargin,
  chooseShrinkLambda,
  chooseSourceEnsemble,
  fitChannelPolicy,
  rankBandOf,
  scoreChannelCandidates,
  shrinkPlattToward,
  supportFeaturesOf,
  type ChannelBasis,
  type ChannelFeatures,
  type ChannelPolicy,
  type ChannelScored,
  type ChannelTrainingRow,
  type ChannelWeights,
} from '../eval/nvbench2/core/channel.js';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { selectPolicy, sameCalibrator } from '../eval/nvbench2/core/policy.js';
import type {
  CandidateSource,
  ChartCandidate,
  ChartDraft,
  GroundingMap,
  SchemaView,
  Verdict,
} from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['id', 'region', 'sales', 'date', 'segment'],
  types: { id: 'quantitative', region: 'category', sales: 'quantitative', date: 'temporal', segment: 'category' },
};

const SCHEMA_YEAR: SchemaView = {
  columns: ['year', 'sales', 'opt_id', 'user_id'],
  types: { year: 'quantitative', sales: 'quantitative', opt_id: 'quantitative', user_id: 'quantitative' },
};

const SCHEMA_SMALL: SchemaView = {
  columns: ['region', 'sales'],
  types: { region: 'category', sales: 'quantitative' },
};

function candidateOf(chart: ChartDraft, source: CandidateSource = 'model', originRank = 0): ChartCandidate {
  return { id: `c-${originRank}`, source, chart, signature: `${String(chart['mark'])}|${originRank}`, originRank };
}

function featuresOf(overrides: Partial<ChannelFeatures> = {}): ChannelFeatures {
  const base = Object.fromEntries(CHANNEL_FEATURES.map((name) => [name, 0])) as unknown as Record<string, number>;
  return { ...base, ...overrides } as unknown as ChannelFeatures;
}

function weightsOf(overrides: Partial<ChannelWeights> = {}): ChannelWeights {
  return { ...DEFAULT_CHANNEL_WEIGHTS, ...overrides };
}

function basisOf(overrides: Partial<ChannelFeatures> = {}, modelAuthored = 0): ChannelBasis {
  return channelBasisOf(featuresOf(overrides), modelAuthored);
}

function okVerdict(ok = true): Verdict {
  return { ok, codes: [], fixes: [], needsModel: false };
}

describe('channelFeaturesOf — direction, type and cue alignment', () => {
  const grounding = groundingOf('total sales by region', SCHEMA);
  const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } };

  it('reads every channel feature off one bar chart', () => {
    const features = channelFeaturesOf(candidateOf(chart), SCHEMA, grounding, 'total sales by region');
    expect(features).toEqual({
      xBeforeY: 1,
      rectXBeforeY: 0.5,
      questionOrderAgrees: 0,
      xDate: 0,
      yDate: 0,
      xQuant: 0,
      yQuant: 1,
      xCat: 1,
      yCat: 0,
      xId: 0,
      yId: 0,
      bothId: 0,
      namedShare: 1,
      strongShare: 1,
      unmentionedShare: 0,
      maxMentionUsed: 1,
      topQuantPlaced: 1,
      topCatPlaced: 1,
      markCue: 0.5,
      aggMatch: 1,
      binCue: 0.5,
      groupCue: 1,
      filterCue: 0.5,
      literalMismatch: 0,
      typeViolation: 0,
      fieldCountNorm: 2 / 3,
      colorCountOnRect: 0,
    });
  });

  it('scores a rect heat map by column order and the count colour channel', () => {
    const question = 'heatmap of sales by region';
    const heatmap: ChartDraft = {
      mark: 'rect',
      encoding: { x: { field: 'sales' }, y: { field: 'region' }, color: { aggregate: 'count' } },
    };
    const features = channelFeaturesOf(candidateOf(heatmap), SCHEMA, groundingOf(question, SCHEMA), question);
    // sales (index 2) comes after region (index 1), so the candidate reverses the gold's column order.
    expect(features.xBeforeY).toBe(0);
    expect(features.rectXBeforeY).toBe(0);
    // "sales" occurs before "region" in the question, which is the order the chart puts them in.
    expect(features.questionOrderAgrees).toBe(1);
    expect(features.xQuant).toBe(1);
    expect(features.yCat).toBe(1);
    expect(features.markCue).toBe(1);
    expect(features.aggMatch).toBe(0.5);
    expect(features.topQuantPlaced).toBe(0);
    expect(features.topCatPlaced).toBe(0);
    expect(features.colorCountOnRect).toBe(1);
    expect(features.fieldCountNorm).toBe(2 / 3);
  });

  it('reads date evidence from the schema type and from a year-like column name', () => {
    const question = 'average sales by year';
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'year' }, y: { field: 'sales' } } };
    const features = channelFeaturesOf(candidateOf(line), SCHEMA_YEAR, groundingOf(question, SCHEMA_YEAR), question);
    expect(features.xDate).toBe(1);
    expect(features.yDate).toBe(0);
    expect(features.xBeforeY).toBe(1);
    expect(features.questionOrderAgrees).toBe(0);
    expect(features.xQuant).toBe(1);
    expect(features.yQuant).toBe(1);
    // "year" is both a bin cue and a date-like name, and the chart does not bin.
    expect(features.binCue).toBe(0);
    // "average" asks for a mean but the chart carries no aggregate.
    expect(features.aggMatch).toBe(0);
    // "by year" cues a line trend, which the line chart matches.
    expect(features.markCue).toBe(1);
    expect(features.groupCue).toBe(1);
  });

  it('recognises a temporal schema type even when the column name does not say so', () => {
    const schema: SchemaView = {
      columns: ['when', 'sales'],
      types: { when: 'temporal', sales: 'quantitative' },
    };
    const chart: ChartDraft = { mark: 'line', encoding: { x: { field: 'when' }, y: { field: 'sales' } } };
    const features = channelFeaturesOf(candidateOf(chart), schema, groundingOf('sales over time', schema), 'sales over time');
    expect(features.xDate).toBe(1);
    expect(features.xBeforeY).toBe(1);
  });

  it('flags identity fields on both channels and a single identity field on one', () => {
    const question = 'user id and option id';
    const chart: ChartDraft = { mark: 'point', encoding: { x: { field: 'user_id' }, y: { field: 'opt_id' } } };
    const both = channelFeaturesOf(candidateOf(chart), SCHEMA_YEAR, groundingOf(question, SCHEMA_YEAR), question);
    expect(both.xId).toBe(1);
    expect(both.yId).toBe(1);
    expect(both.bothId).toBe(1);
    const single: ChartDraft = { mark: 'point', encoding: { x: { field: 'opt_id' }, y: { field: 'sales' } } };
    const one = channelFeaturesOf(candidateOf(single), SCHEMA_YEAR, groundingOf(question, SCHEMA_YEAR), question);
    expect(one.xId).toBe(1);
    expect(one.yId).toBe(0);
    expect(one.bothId).toBe(0);
  });

  it('matches each cue family separately and flags a numeric-string filter literal', () => {
    const question = 'sales more than 3 by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const stringLiterals: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [{ filter: { field: 'sales', oneOf: ['3', '5'] } }],
    };
    const strings = channelFeaturesOf(candidateOf(stringLiterals), SCHEMA_SMALL, grounding, question);
    expect(strings.filterCue).toBe(1);
    expect(strings.literalMismatch).toBe(1);
    const numberLiterals: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [{ filter: { field: 'sales', oneOf: [3, 5] } }],
    };
    expect(channelFeaturesOf(candidateOf(numberLiterals), SCHEMA_SMALL, grounding, question).literalMismatch).toBe(0);
    const wordLiterals: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [{ filter: { field: 'region', oneOf: ['a', 'b'] } }],
    };
    expect(channelFeaturesOf(candidateOf(wordLiterals), SCHEMA_SMALL, grounding, question).literalMismatch).toBe(0);
    // A filter cue is required: a chart with a filter but no cue scores filterCue 0.
    const noCue = groundingOf('sales by region', SCHEMA_SMALL);
    expect(channelFeaturesOf(candidateOf(stringLiterals), SCHEMA_SMALL, noCue, 'sales by region').filterCue).toBe(0);
    // A transform that is not a filter does not satisfy the filter cue.
    const otherTransform: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [{ calculate: 'sales' }, 'raw', { filter: 'x' }],
    };
    expect(channelFeaturesOf(candidateOf(otherTransform), SCHEMA_SMALL, grounding, question).filterCue).toBe(0);
    // A filter without a oneOf list has no numeric literals to mismatch.
    const noList: ChartDraft = {
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [{ filter: { field: 'sales', gt: 3 } }],
    };
    const noListFeatures = channelFeaturesOf(candidateOf(noList), SCHEMA_SMALL, grounding, question);
    expect(noListFeatures.filterCue).toBe(1);
    expect(noListFeatures.literalMismatch).toBe(0);
  });

  it('treats an unreadable encoding and a single-axis rect as neutral for order', () => {
    const unreadable = channelFeaturesOf(
      candidateOf({ mark: 'bar', encoding: 'bad' } as unknown as ChartDraft),
      SCHEMA_SMALL,
      groundingOf('sales', SCHEMA_SMALL),
      'sales',
    );
    expect(unreadable.xBeforeY).toBe(0.5);
    expect(unreadable.fieldCountNorm).toBe(0);
    const rectOneAxis = channelFeaturesOf(
      candidateOf({ mark: 'rect', encoding: { x: { field: 'region' } } }),
      SCHEMA_SMALL,
      groundingOf('sales by region', SCHEMA_SMALL),
      'sales by region',
    );
    expect(rectOneAxis.xBeforeY).toBe(0.5);
    expect(rectOneAxis.rectXBeforeY).toBe(0.5);
    const rectOrdered = channelFeaturesOf(
      candidateOf({ mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' } } }),
      SCHEMA_SMALL,
      groundingOf('sales by region', SCHEMA_SMALL),
      'sales by region',
    );
    expect(rectOrdered.rectXBeforeY).toBe(1);
  });

  it('rewards a marker cue, a group cue and a bin cue, and penalises a bin without a cue', () => {
    const grounding = groundingOf('bar chart of sales by region', SCHEMA_SMALL);
    const bar: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const line: ChartDraft = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    expect(channelFeaturesOf(candidateOf(bar), SCHEMA_SMALL, grounding, 'bar chart of sales by region').markCue).toBe(1);
    expect(channelFeaturesOf(candidateOf(line), SCHEMA_SMALL, grounding, 'bar chart of sales by region').markCue).toBe(0);
    // A single field chart misses the group cue.
    const single: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' } } };
    expect(channelFeaturesOf(candidateOf(single), SCHEMA_SMALL, grounding, 'bar chart of sales by region').groupCue).toBe(0);
    // A bin cue satisfied and a bin present with no cue penalised.
    const binned: ChartDraft = { mark: 'bar', encoding: { x: { field: 'sales', bin: { maxbins: 10 } }, y: { aggregate: 'count' } } };
    const binGrounding = groundingOf('sales by month', SCHEMA_SMALL);
    expect(channelFeaturesOf(candidateOf(binned), SCHEMA_SMALL, binGrounding, 'sales by month').binCue).toBe(1);
    const plain: ChartDraft = { mark: 'bar', encoding: { x: { field: 'sales' }, y: { aggregate: 'count' } } };
    expect(channelFeaturesOf(candidateOf(plain), SCHEMA_SMALL, binGrounding, 'sales by month').binCue).toBe(0);
    const noBinCue = groundingOf('sales by region', SCHEMA_SMALL);
    expect(channelFeaturesOf(candidateOf(binned), SCHEMA_SMALL, noBinCue, 'sales by region').binCue).toBe(0);
    expect(channelFeaturesOf(candidateOf(plain), SCHEMA_SMALL, noBinCue, 'sales by region').binCue).toBe(0.5);
  });

  it('counts type violations across theta, size, colour and an aggregated x', () => {
    const schema: SchemaView = {
      columns: ['region', 'sales', 'date'],
      types: { region: 'category', sales: 'quantitative', date: 'temporal' },
    };
    const grounding: GroundingMap = groundingOf('sales by region', schema);
    const violated: ChartDraft = {
      mark: 'point',
      encoding: {
        x: { field: 'sales', aggregate: 'sum' },
        theta: { field: 'region' },
        size: { field: 'date' },
        color: { field: 'sales' },
      },
    };
    // Four violations over four present channels: x aggregated, theta category, size temporal, colour quantitative.
    expect(channelFeaturesOf(candidateOf(violated), schema, grounding, 'sales by region').typeViolation).toBe(1);
    const clean: ChartDraft = {
      mark: 'point',
      encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { field: 'region' } },
    };
    expect(channelFeaturesOf(candidateOf(clean), schema, grounding, 'sales by region').typeViolation).toBe(0);
    const unknownType: SchemaView = { columns: ['region', 'sales', 'extra'], types: {} };
    const withUnknown: ChartDraft = { mark: 'point', encoding: { x: { field: 'extra' }, color: { field: 'extra' } } };
    expect(channelFeaturesOf(candidateOf(withUnknown), unknownType, groundingOf('x', unknownType), 'x').typeViolation).toBe(0);
  });

  it('handles an empty encoding and absent mentions with neutral values', () => {
    const empty: ChartDraft = { mark: 'bar', encoding: {} };
    const features = channelFeaturesOf(candidateOf(empty), SCHEMA_SMALL, groundingOf('', SCHEMA_SMALL), '');
    expect(features.xBeforeY).toBe(0.5);
    expect(features.rectXBeforeY).toBe(0.5);
    expect(features.questionOrderAgrees).toBe(0.5);
    expect(features.namedShare).toBe(0);
    expect(features.strongShare).toBe(0);
    expect(features.unmentionedShare).toBe(0);
    expect(features.maxMentionUsed).toBe(0);
    expect(features.topQuantPlaced).toBe(0.5);
    expect(features.topCatPlaced).toBe(0.5);
    expect(features.fieldCountNorm).toBe(0);
    expect(features.typeViolation).toBe(0);
    const bar = channelFeaturesOf(candidateOf(empty), SCHEMA_SMALL, groundingOf('bar chart', SCHEMA_SMALL), 'bar chart');
    expect(bar.markCue).toBe(1);
    expect(bar.groupCue).toBe(0);
    expect(bar.binCue).toBe(0.5);
  });

  it('treats a field missing from the schema as incomparable for column order', () => {
    const ghost: ChartDraft = { mark: 'bar', encoding: { x: { field: 'ghost' }, y: { field: 'sales' } } };
    const features = channelFeaturesOf(candidateOf(ghost), SCHEMA_SMALL, groundingOf('sales', SCHEMA_SMALL), 'sales');
    expect(features.xBeforeY).toBe(0.5);
    expect(features.xId).toBe(0);
    expect(features.questionOrderAgrees).toBe(0.5);
  });

  it('reads a bare string channel spec and a list-valued field', () => {
    const chart: ChartDraft = { mark: 'bar', encoding: { x: 'region', y: { field: ['sales'] } } };
    const features = channelFeaturesOf(candidateOf(chart), SCHEMA_SMALL, groundingOf('sales by region', SCHEMA_SMALL), 'sales by region');
    expect(features.xBeforeY).toBe(1);
    expect(features.xCat).toBe(1);
    expect(features.yQuant).toBe(1);
  });

  it('marks a count y as satisfying the quantitative placement even without a field', () => {
    const question = 'count of sales by region';
    const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const features = channelFeaturesOf(candidateOf(chart), SCHEMA_SMALL, groundingOf(question, SCHEMA_SMALL), question);
    expect(features.topQuantPlaced).toBe(1);
    expect(features.yQuant).toBe(0);
    expect(features.aggMatch).toBe(1);
  });
});

describe('channel basis — model indicator, source indicators and quadratic interactions', () => {
  it('lists 10 source indicators and 128 interaction terms after the 28 channel features', () => {
    expect(CHANNEL_SOURCE_INDICATORS).toHaveLength(10);
    expect(CHANNEL_INTERACTIONS).toHaveLength(128);
    expect(SUPPORT_FEATURES).toHaveLength(21);
    expect(QUERY_SOURCE_NAMES).toHaveLength(CHANNEL_FEATURES.length + SUPPORT_FEATURES.length);
    expect(QUERY_RELATIVE_FEATURES).toHaveLength(48);
    expect(CHANNEL_BASIS_FEATURES).toHaveLength(
      CHANNEL_FEATURES.length + 1 + 10 + 128 + 1 + VERIFIER_WARN_FEATURES.length
        + VERIFIER_WARN_INTERACTION_FEATURES.length + SUPPORT_FEATURES.length + QUERY_RELATIVE_FEATURES.length,
    );
    const tail = VERIFIER_WARN_FEATURES.length + VERIFIER_WARN_INTERACTION_FEATURES.length;
    const round534 = SUPPORT_FEATURES.length + QUERY_RELATIVE_FEATURES.length;
    expect(CHANNEL_BASIS_FEATURES.slice(0, CHANNEL_FEATURES.length + 1)).toEqual([...CHANNEL_FEATURES, 'modelAuthored']);
    const sourceNames = CHANNEL_SOURCE_INDICATORS.map((entry) => entry.name);
    expect(CHANNEL_BASIS_FEATURES.slice(CHANNEL_FEATURES.length + 1, CHANNEL_FEATURES.length + 11)).toEqual(sourceNames);
    expect(CHANNEL_BASIS_FEATURES.slice(CHANNEL_FEATURES.length + 11, -((tail + 1) + round534)))
      .toEqual(CHANNEL_INTERACTIONS.map((term) => term.name));
    const afterInteractions = CHANNEL_BASIS_FEATURES.slice(-(round534 + tail + 1));
    expect(afterInteractions.slice(0, 1)).toEqual([ORIGIN_RANK_FEATURE]);
    expect(afterInteractions.slice(1, 1 + VERIFIER_WARN_FEATURES.length)).toEqual([...VERIFIER_WARN_FEATURES]);
    expect(afterInteractions.slice(1 + VERIFIER_WARN_FEATURES.length, 1 + tail)).toEqual([...VERIFIER_WARN_INTERACTION_FEATURES]);
    expect(CHANNEL_BASIS_FEATURES.slice(-round534, -QUERY_RELATIVE_FEATURES.length)).toEqual([...SUPPORT_FEATURES]);
    expect(CHANNEL_BASIS_FEATURES.slice(-QUERY_RELATIVE_FEATURES.length)).toEqual([...QUERY_RELATIVE_FEATURES]);
    expect(new Set(CHANNEL_BASIS_FEATURES).size).toBe(CHANNEL_BASIS_FEATURES.length);
    expect(CHANNEL_SOURCE_INDICATORS.map((entry) => entry.source)).toEqual([
      'add-channel', 'replace', 'swap', 'mirror', 'aggregate', 'transform', 'filter', 'coerce', 'axis', 'shape',
    ]);
  });

  it('expands a feature record with the model indicator, source indicator and interaction products', () => {
    const basis = channelBasisOf(
      featuresOf({ rectXBeforeY: 1, xDate: 0.5, topQuantPlaced: 0.5, aggMatch: 1, colorCountOnRect: 1, markCue: 0.5, fieldCountNorm: 0.5 }),
      1,
      'axis',
    );
    expect(basis.modelAuthored).toBe(1);
    expect(basis.sourceAxis).toBe(1);
    expect(basis.sourceSwap).toBe(0);
    expect(basis.sourceShape).toBe(0);
    expect(basis.xBeforeY).toBe(0);
    expect(basis.rectXBeforeY_xDate).toBe(0.5);
    expect(basis.rectXBeforeYSq).toBe(1);
    expect(basis.topQuantPlacedSq).toBe(0.25);
    expect(basis.rectXBeforeY_aggMatch).toBe(1);
    expect(basis.colorCountOnRectSq).toBe(1);
    expect(basis.yCat_colorCountOnRect).toBe(0);
    expect(basis.markCue_fieldCountNorm).toBe(0.25);
    expect(basis.modelAuthoredSq).toBe(1);
    expect(Object.keys(basis).sort()).toEqual([...CHANNEL_BASIS_FEATURES].sort());
    const plain = channelBasisOf(featuresOf(), 0);
    expect(plain.modelAuthored).toBe(0);
    expect(plain.originRankNorm).toBe(0);
    for (const indicator of CHANNEL_SOURCE_INDICATORS) expect(plain[indicator.name]).toBe(0);
    expect(channelBasisOf(featuresOf(), 0, 'model', 0).originRankNorm).toBe(1);
    expect(channelBasisOf(featuresOf(), 0, 'model', 3).originRankNorm).toBe(0.25);
  });

  it('encodes the verifier-warning indicators only when warning codes are supplied', () => {
    expect([...VERIFIER_WARN_FEATURES]).toEqual(['warnUngrounded', 'warnAggUngrounded', 'warnFilterUngrounded']);
    expect([...VERIFIER_WARN_INTERACTION_FEATURES]).toEqual([
      'warnUngroundedModel', 'warnAggUngroundedModel', 'warnFilterUngroundedModel',
    ]);
    const plain = channelBasisOf(featuresOf(), 0);
    expect([plain.warnUngrounded, plain.warnAggUngrounded, plain.warnFilterUngrounded]).toEqual([0, 0, 0]);
    expect([plain.warnUngroundedModel, plain.warnAggUngroundedModel, plain.warnFilterUngroundedModel]).toEqual([0, 0, 0]);
    const warned = channelBasisOf(featuresOf(), 1, 'model', undefined, ['W_UNGROUNDED', 'W_AGG_UNGROUNDED']);
    expect(warned.warnUngrounded).toBe(1);
    expect(warned.warnAggUngrounded).toBe(1);
    expect(warned.warnFilterUngrounded).toBe(0);
    // Without the interaction flag the basis keeps the warnings only, so earlier arms fit unchanged.
    expect([warned.warnUngroundedModel, warned.warnAggUngroundedModel, warned.warnFilterUngroundedModel]).toEqual([0, 0, 0]);
    const interacted = channelBasisOf(
      featuresOf(),
      1,
      'model',
      undefined,
      ['W_UNGROUNDED', 'W_AGG_UNGROUNDED', 'W_FILTER_UNGROUNDED'],
      true,
    );
    expect([interacted.warnUngroundedModel, interacted.warnAggUngroundedModel, interacted.warnFilterUngroundedModel])
      .toEqual([1, 1, 1]);
    const edited = channelBasisOf(featuresOf(), 0, 'swap', undefined, ['W_FILTER_UNGROUNDED'], true);
    expect(edited.warnFilterUngrounded).toBe(1);
    expect([edited.warnUngroundedModel, edited.warnAggUngroundedModel, edited.warnFilterUngroundedModel]).toEqual([0, 0, 0]);
    const filtered = channelBasisOf(featuresOf(), 0, 'model', undefined, ['W_FILTER_UNGROUNDED']);
    expect(filtered.warnFilterUngrounded).toBe(1);
    expect(filtered.warnUngrounded).toBe(0);
    expect(filtered.warnAggUngrounded).toBe(0);
    for (const name of VERIFIER_WARN_FEATURES) expect(CHANNEL_BASIS_FEATURES).toContain(name);
    for (const name of VERIFIER_WARN_INTERACTION_FEATURES) expect(CHANNEL_BASIS_FEATURES).toContain(name);
    // A verified candidate whose fields the question never mentions carries W_UNGROUNDED.
    const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const grounding = groundingOf('show the breakdown', SCHEMA);
    const [scored] = scoreChannelCandidates([candidateOf(chart)], SCHEMA, grounding, 'show the breakdown');
    expect(scored?.verdict.ok).toBe(true);
    expect(scored?.verdict.codes).toContain('W_UNGROUNDED');
    expect(scored?.channel.warnUngrounded).toBe(1);
    expect(scored?.channel.warnFilterUngrounded).toBe(0);
    // Scoring always carries the warning-by-model interaction, since the fit may weight it.
    expect(scored?.channel.warnUngroundedModel).toBe(1);
    expect(scored?.channel.warnAggUngroundedModel).toBe(0);
    const [editedChannel] = scoreChannelCandidates(
      [candidateOf(chart, 'swap')],
      SCHEMA,
      grounding,
      'show the breakdown',
    );
    expect(editedChannel?.channel.warnUngrounded).toBe(1);
    expect(editedChannel?.channel.warnUngroundedModel).toBe(0);
  });

  it('sets exactly the matching source indicator when a source is supplied', () => {
    for (const indicator of CHANNEL_SOURCE_INDICATORS) {
      const basis = channelBasisOf(featuresOf(), 0, indicator.source);
      for (const other of CHANNEL_SOURCE_INDICATORS) {
        expect(basis[other.name]).toBe(other.source === indicator.source ? 1 : 0);
      }
    }
    const model = channelBasisOf(featuresOf(), 1, 'model');
    expect(model.modelAuthored).toBe(1);
    for (const indicator of CHANNEL_SOURCE_INDICATORS) expect(model[indicator.name]).toBe(0);
  });
});

describe('channel feature vector and weights', () => {
  it('packs and unpacks the design vector with the bias first', () => {
    const features = basisOf({ xBeforeY: 1, rectXBeforeY: 0.5, typeViolation: 0.25 });
    const design = channelDesignOf(features);
    expect(design).toHaveLength(CHANNEL_BASIS_FEATURES.length + 1);
    expect(design[0]).toBe(1);
    expect(design[1]).toBe(1);
    expect(design[2]).toBe(0.5);
    const weights = channelWeightsOf(design.map((value) => value * 2 + 1));
    expect(weights.bias).toBe(3);
    expect(weights.xBeforeY).toBe(3);
    expect(weights.rectXBeforeY).toBe(2);
    expect(weights.rectXBeforeYSq).toBeCloseTo(0.25 * 2 + 1, 12);
  });

  it('refuses a weight vector of the wrong width', () => {
    expect(() => channelWeightsOf([1, 2, 3])).toThrow(
      `channel: weight vector must have ${String(CHANNEL_BASIS_FEATURES.length + 1)} entries`,
    );
  });

  it('scores a logistic sum of the channel features and their interactions', () => {
    const features = basisOf({ xBeforeY: 1, namedShare: 0.5, rectXBeforeY: 1, xDate: 1 });
    const weights = weightsOf({ bias: -1, xBeforeY: 2, namedShare: 4, rectXBeforeY_xDate: 3 });
    expect(channelRawScoreOf(features, weights)).toBeCloseTo(-1 + 2 + 2 + 3, 12);
  });

  it('scores candidates with verdicts and recalibrates through a channel policy', () => {
    const gold: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const broken: ChartDraft = { mark: 'bar', encoding: { x: { field: 'ghost' }, y: { field: 'sales' } } };
    const scored = scoreChannelCandidates(
      [candidateOf(gold), candidateOf(broken), candidateOf(gold, 'model', 1)],
      SCHEMA_SMALL,
      groundingOf('sales by region', SCHEMA_SMALL),
      'sales by region',
    );
    expect(scored[0]?.verdict.ok).toBe(true);
    expect(scored[1]?.verdict.ok).toBe(false);
    expect(scored[0]?.p).toBeCloseTo(0.5, 12);
    // candidateOf defaults to the model source, so both gold candidates carry the indicator.
    expect(scored[0]?.channel.modelAuthored).toBe(1);
    const edited = scoreChannelCandidates(
      [candidateOf(gold, 'axis')],
      SCHEMA_SMALL,
      groundingOf('sales by region', SCHEMA_SMALL),
      'sales by region',
    );
    expect(edited[0]?.channel.modelAuthored).toBe(0);
    expect(edited[0]?.channel.sourceAxis).toBe(1);
    expect(scored[0]?.channel.sourceAxis).toBe(0);
    const shaped = scoreChannelCandidates(
      [candidateOf(gold, 'shape')],
      SCHEMA_SMALL,
      groundingOf('sales by region', SCHEMA_SMALL),
      'sales by region',
    );
    expect(shaped[0]?.channel.sourceShape).toBe(1);
    expect(shaped[0]?.channel.sourceAxis).toBe(0);
    const weights = weightsOf({ bias: 0, xBeforeY: 2 });
    const policy: ChannelPolicy = {
      weights,
      calibrator: { kind: 'platt', slope: 1, intercept: 0 },
      preserveModelOrder: true,
      modelOrder: 'score',
      dropSources: [],
      goldCountPrior: 3,
    };
    expect(scored[0]?.template).toBe('xy');
    expect(scored[0]?.channel.originRankNorm).toBe(1);
    expect(scored[1]?.template).toBeUndefined();
    const applied = applyChannelPolicy(scored, policy);
    expect(applied[0]?.p).toBeCloseTo(1 / (1 + Math.exp(-2)), 12);
    expect(applied[1]?.p).toBeCloseTo(1 / (1 + Math.exp(-1)), 12);
    // A zero-slope Platt calibrator maps every candidate to its prior probability.
    const flat: ChannelPolicy = { ...policy, calibrator: { kind: 'platt', slope: 0, intercept: -1 } };
    expect(applyChannelPolicy(scored, flat)[0]?.p).toBeCloseTo(1 / (1 + Math.exp(1)), 12);
    // A per-template calibrator replaces the global one only for the template it names.
    const perTemplate: ChannelPolicy = {
      ...policy,
      templateCalibrators: { xy: { kind: 'platt', slope: 0, intercept: -2 } },
    };
    const calibrated = applyChannelPolicy(scored, perTemplate);
    expect(calibrated[0]?.p).toBeCloseTo(1 / (1 + Math.exp(2)), 12);
    expect(calibrated[1]?.p).toBeCloseTo(1 / (1 + Math.exp(-1)), 12);
    const untemplated: ChannelPolicy = {
      ...policy,
      templateCalibrators: { arc: { kind: 'platt', slope: 0, intercept: -2 } },
    };
    expect(applyChannelPolicy(scored, untemplated)[0]?.p).toBeCloseTo(1 / (1 + Math.exp(-2)), 12);
    // A per-source calibrator covers sources no template calibrator names, and a template map
    // still takes precedence when both are present.
    const perSource: ChannelPolicy = {
      ...policy,
      sourceCalibrators: { model: { kind: 'platt', slope: 0, intercept: -3 } },
    };
    expect(applyChannelPolicy(scored, perSource)[0]?.p).toBeCloseTo(1 / (1 + Math.exp(3)), 12);
    const both: ChannelPolicy = {
      ...perSource,
      templateCalibrators: { xy: { kind: 'platt', slope: 0, intercept: -2 } },
    };
    expect(applyChannelPolicy(scored, both)[0]?.p).toBeCloseTo(1 / (1 + Math.exp(2)), 12);
    // A joint source-by-template calibrator is the most specific map: it beats a template and a
    // source calibrator, while an unmatched joint key falls back to the template one.
    const joint: ChannelPolicy = {
      ...both,
      sourceTemplateCalibrators: { model: { xy: { kind: 'platt', slope: 0, intercept: -4 } } },
    };
    expect(applyChannelPolicy(scored, joint)[0]?.p).toBeCloseTo(1 / (1 + Math.exp(4)), 12);
    // The broken candidate has no template, so the joint map does not apply and the source map does.
    expect(applyChannelPolicy(scored, joint)[1]?.p).toBeCloseTo(1 / (1 + Math.exp(3)), 12);
    const jointOtherTemplate: ChannelPolicy = {
      ...both,
      sourceTemplateCalibrators: { model: { arc: { kind: 'platt', slope: 0, intercept: -4 } } },
    };
    expect(applyChannelPolicy(scored, jointOtherTemplate)[0]?.p).toBeCloseTo(1 / (1 + Math.exp(2)), 12);
  });

  it('calibrates by rank band first and falls back to the source chain when a band has no map', () => {
    const gold: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const entry = (id: string, originRank: number, xBeforeY: number, source: CandidateSource = 'model'): ChannelScored => ({
      candidate: { ...candidateOf(gold, source, originRank), id },
      channel: basisOf({ xBeforeY }),
      p: 0,
      verdict: okVerdict(),
      template: 'xy',
    });
    const scored: ChannelScored[] = [
      entry('a', 0, 0),
      entry('b', 1, 0, 'swap'),
      entry('c', 2, 2),
      entry('d', 3, 5),
      entry('e', 4, 3),
      entry('f', 5, 3),
    ];
    const policy: ChannelPolicy = {
      weights: weightsOf({ bias: 0, xBeforeY: 1 }),
      calibrator: { kind: 'platt', slope: 0, intercept: -1 },
      preserveModelOrder: false,
      modelOrder: 'origin',
      dropSources: [],
      goldCountPrior: 3,
      sourceCalibrators: { swap: { kind: 'platt', slope: 0, intercept: -5 } },
      rankBandCalibrators: {
        top1: { kind: 'platt', slope: 0, intercept: -2 },
        top2: { kind: 'platt', slope: 0, intercept: -3 },
        rest: { kind: 'platt', slope: 0, intercept: -4 },
      },
    };
    const applied = applyChannelPolicy(scored, policy);
    // Raw order: d (top1), e then f (equal raw, id tie-break), c (rest), a then b (rest).
    expect(applied[3]?.p).toBeCloseTo(1 / (1 + Math.exp(2)), 12);
    expect(applied[4]?.p).toBeCloseTo(1 / (1 + Math.exp(3)), 12);
    // The smaller id holds rank two; f lands on rank three, where no band map exists, so the
    // model candidate falls back to the global map rather than to a band.
    expect(applied[5]?.p).toBeCloseTo(1 / (1 + Math.exp(1)), 12);
    // The rest band beats the swap source map on b, and the global map on a.
    expect(applied[2]?.p).toBeCloseTo(1 / (1 + Math.exp(4)), 12);
    expect(applied[1]?.p).toBeCloseTo(1 / (1 + Math.exp(4)), 12);
    expect(applied[0]?.p).toBeCloseTo(1 / (1 + Math.exp(4)), 12);
  });
});

describe('fitChannelPolicy', () => {
  function rows(): ChannelTrainingRow[] {
    const out: ChannelTrainingRow[] = [];
    for (let question = 0; question < 8; question += 1) {
      out.push({ question, features: basisOf({ xBeforeY: 1, namedShare: 0.5 }), hit: true });
      out.push({ question, features: basisOf({ xBeforeY: 0, namedShare: 0.5 }), hit: false });
      out.push({ question, features: basisOf({ xBeforeY: 0, namedShare: 0.5 }), hit: false });
    }
    return out;
  }

  it('fits a positive weight to a separable channel feature and freezes the folds', () => {
    // Sign and fold structure are under test, not convergence: a 20-step IRLS cap keeps the
    // 170-weight fit cheap under coverage instrumentation while still separating the labels.
    const fitted = fitChannelPolicy(rows(), { folds: 3, iterations: 3 });
    expect(fitted.rows).toBe(24);
    expect(fitted.positives).toBe(8);
    expect(fitted.folds).toBe(3);
    expect(fitted.foldWeights).toHaveLength(3);
    expect(fitted.foldWeights[0]?.bias).toBeTypeOf('number');
    expect(fitted.weights.xBeforeY).toBeGreaterThan(0);
    expect(Math.abs(fitted.weights.namedShare)).toBeLessThan(0.5);
    expect(fitted.chosenCalibrator).toBe(fitted.oofLogLoss.platt <= fitted.oofLogLoss.isotonic ? 'platt' : 'isotonic');
    expect(fitted.oofLogLoss.platt).toBeGreaterThan(0);
    expect(fitted.oofLogLoss.isotonic).toBeGreaterThan(0);
    expect(fitChannelPolicy(rows(), { iterations: 1 }).folds).toBe(5);
    const tuned = fitChannelPolicy(rows(), { folds: 2, ridge: 0.01, iterations: 3, tolerance: 1e-3 });
    expect(tuned.folds).toBe(2);
    expect(tuned.weights.xBeforeY).toBeGreaterThan(0);
  }, 180_000);

  it('fits a positive weight to an interaction that no single feature separates', () => {
    const rowsOut: ChannelTrainingRow[] = [];
    for (let question = 0; question < 8; question += 1) {
      const hit = question % 2 === 0;
      // Hit only when both rectXBeforeY and aggMatch are 1: neither feature separates the labels.
      rowsOut.push({ question, features: basisOf({ rectXBeforeY: 1, aggMatch: 1 }), hit });
      rowsOut.push({ question, features: basisOf({ rectXBeforeY: 1, aggMatch: 0 }), hit: false });
      rowsOut.push({ question, features: basisOf({ rectXBeforeY: 0, aggMatch: 1 }), hit: false });
      rowsOut.push({ question, features: basisOf({ rectXBeforeY: 0, aggMatch: 0 }), hit: false });
    }
    const fitted = fitChannelPolicy(rowsOut, { folds: 4, iterations: 4 });
    expect(fitted.weights.rectXBeforeY_aggMatch).toBeGreaterThan(0.5);
  }, 180_000);

  it('refuses empty rows, a bad fold count and single-class rows', () => {
    expect(() => fitChannelPolicy([])).toThrow('channel: no training rows');
    expect(() => fitChannelPolicy(rows(), { folds: 1 })).toThrow('channel: folds must be an integer of at least two');
    expect(() => fitChannelPolicy(rows(), { folds: 2.5 })).toThrow('channel: folds must be an integer of at least two');
    expect(() => fitChannelPolicy([{ question: 0, features: basisOf(), hit: true }]))
      .toThrow('policy: training rows need both classes');
  });
});

describe('fitChannelPolicy — source calibration (round 527 arm)', () => {
  function sourceRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      const features = basisOf({ xBeforeY: hit ? 1 : 0 });
      rows.push({ question: Math.floor(index / 2), features, hit, source: 'swap' });
      // Every axis row hits, so the source is skipped as single-class despite enough rows.
      rows.push({ question: 500 + Math.floor(index / 2), features, hit: true, source: 'axis' });
    }
    rows.push({ question: 999, features: basisOf(), hit: true, source: 'model' });
    return rows;
  }

  it('fits one Platt map per source with enough rows and two classes, skipping rare or single-class sources', () => {
    // Grouping is under test, not convergence; 10 IRLS steps keep the 400-row fixture cheap under coverage.
    const fitted = fitChannelPolicy(sourceRows(), { folds: 2, sourceCalibration: true, iterations: 2 });
    expect(Object.keys(fitted.sourceCalibrators ?? {})).toEqual(['swap']);
    expect(fitted.sourceCalibrators?.['swap']?.kind).toBe('platt');
    expect(fitted.templateCalibrators).toBeUndefined();
    expect(fitChannelPolicy(sourceRows(), { folds: 2, templateCalibration: true, iterations: 2 }).sourceCalibrators)
      .toBeUndefined();
  }, 240_000);
});

describe('fitChannelPolicy — template calibration (round 526 arm)', () => {
  function templateRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < TEMPLATE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      rows.push({
        question: Math.floor(index / 2),
        features: basisOf({ xBeforeY: hit ? 1 : 0 }),
        hit,
        template: 'xy',
      });
    }
    rows.push({ question: 999, features: basisOf(), hit: true, template: 'arc' });
    return rows;
  }

  it('fits one Platt map per template with enough rows and skips rare or single-class templates', () => {
    // The test exercises the grouping of rows per template, not weight convergence, so it caps the
    // IRLS iterations: the default 50-step fit over 170 weights is slow under coverage.
    const fitted = fitChannelPolicy(templateRows(), { folds: 2, templateCalibration: true, iterations: 2 });
    expect(Object.keys(fitted.templateCalibrators ?? {})).toEqual(['xy']);
    expect(fitted.templateCalibrators?.['xy']?.kind).toBe('platt');
    const singleClass = [
      ...templateRows().map((row) => ({ ...row, hit: row.template === 'xy' ? true : row.hit })),
      ...Array.from({ length: TEMPLATE_CALIBRATION_MIN_ROWS }, (_, index) => ({
        question: 1000 + Math.floor(index / 2),
        features: basisOf({ xBeforeY: index % 2 === 0 ? 1 : 0 }),
        hit: index % 2 === 0,
        template: 'arc' as const,
      })),
    ];
    const skipped = fitChannelPolicy(singleClass, { folds: 2, templateCalibration: true, iterations: 2 });
    expect(Object.keys(skipped.templateCalibrators ?? {})).toEqual(['arc']);
    const off = fitChannelPolicy(templateRows(), { folds: 2, iterations: 2 });
    expect(off.templateCalibrators).toBeUndefined();
  }, 180_000);
});

describe('fitChannelPolicy — source-template calibration (round 528 arm)', () => {
  function jointRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      const features = basisOf({ xBeforeY: hit ? 1 : 0 });
      rows.push({ question: Math.floor(index / 2), features, hit, source: 'swap', template: 'xy' });
      // A second cell of the same source with only one hit cannot fit a two-class calibrator.
      rows.push({
        question: 200 + Math.floor(index / 2),
        features,
        hit: true,
        source: 'swap',
        template: 'arc',
      });
    }
    // A cell of another source below the row floor is skipped as well.
    rows.push({ question: 999, features: basisOf(), hit: true, source: 'axis', template: 'xy' });
    return rows;
  }

  it('fits one Platt map per source-by-template cell with enough rows and two classes', () => {
    // Grouping and fallback are under test, not convergence: one IRLS step over the 174-weight
    // vector keeps these two fixtures cheap under coverage instrumentation.
    const fitted = fitChannelPolicy(jointRows(), {
      folds: 2,
      sourceCalibration: true,
      sourceTemplateCalibration: true,
      iterations: 1,
    });
    expect(Object.keys(fitted.sourceTemplateCalibrators ?? {})).toEqual(['swap']);
    expect(Object.keys(fitted.sourceTemplateCalibrators?.['swap'] ?? {})).toEqual(['xy']);
    expect(fitted.sourceTemplateCalibrators?.['swap']?.['xy']?.kind).toBe('platt');
    expect(Object.keys(fitted.sourceCalibrators ?? {})).toEqual(['swap']);
    expect(fitChannelPolicy(jointRows(), { folds: 2, sourceCalibration: true, iterations: 1 }).sourceTemplateCalibrators)
      .toBeUndefined();
  }, 240_000);

  it('chooses per source between Platt and isotonic on the source out-of-fold log-loss', () => {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      const features = basisOf({ xBeforeY: hit ? 1 : 0 });
      rows.push({ question: Math.floor(index / 2), features, hit, source: 'swap' });
    }
    const fitted = fitChannelPolicy(rows, { folds: 2, sourceCalibration: 'best', iterations: 1 });
    expect(Object.keys(fitted.sourceCalibrators ?? {})).toEqual(['swap']);
    expect(['platt', 'isotonic']).toContain(fitted.sourceCalibrators?.['swap']?.kind);
    const plattOnly = fitChannelPolicy(rows, { folds: 2, sourceCalibration: true, iterations: 1 });
    expect(plattOnly.sourceCalibrators?.['swap']?.kind).toBe('platt');
  }, 240_000);
});

describe('rank bands and shrinkage helpers (round 529 arms)', () => {
  it('maps raw-score ranks onto the four bands', () => {
    expect([...RANK_BAND_NAMES]).toEqual(['top1', 'top2', 'top3', 'rest']);
    expect([1, 2, 3, 4, 17].map(rankBandOf)).toEqual(['top1', 'top2', 'top3', 'rest', 'rest']);
  });

  it('shrinks a Platt map toward the global map by rows over rows plus lambda', () => {
    const source = { kind: 'platt', slope: 2, intercept: -1 } as const;
    const global = { kind: 'platt', slope: 1, intercept: 0.5 } as const;
    expect(shrinkPlattToward(source, global, 200, 0)).toEqual(source);
    expect(shrinkPlattToward(source, global, 200, 200)).toEqual({ kind: 'platt', slope: 1.5, intercept: -0.25 });
    expect(shrinkPlattToward(source, global, 600, 200)).toEqual({ kind: 'platt', slope: 1.75, intercept: -0.625 });
  });

  it('chooses the lambda with the lowest log-loss and breaks ties toward the larger lambda', () => {
    expect(chooseShrinkLambda([
      { lambda: 0, logLoss: 0.5 },
      { lambda: 50, logLoss: 0.4 },
      { lambda: 200, logLoss: 0.4 },
    ])).toBe(200);
    expect(chooseShrinkLambda([
      { lambda: 0, logLoss: 0.6 },
      { lambda: 50, logLoss: 0.3 },
      { lambda: 200, logLoss: 0.35 },
    ])).toBe(50);
    expect(chooseShrinkLambda([{ lambda: 800, logLoss: 0 }])).toBe(800);
  });
});

describe('fitChannelPolicy — calibration-to-selection arms (round 529)', () => {
  function sourceRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      const features = basisOf({ xBeforeY: hit ? 1 : 0 });
      rows.push({ question: Math.floor(index / 2), features, hit, source: 'swap' });
      // Every axis row hits, so the source is skipped as single-class.
      rows.push({ question: 300 + Math.floor(index / 2), features, hit: true, source: 'axis' });
    }
    rows.push({ question: 900, features: basisOf(), hit: true, source: 'model' });
    return rows;
  }

  it('offers beta calibration as a third candidate in the per-source choice', () => {
    const rows = sourceRows();
    const three = fitChannelPolicy(rows, { folds: 2, sourceCalibration: 'best-beta', iterations: 1 });
    expect(Object.keys(three.sourceCalibrators ?? {})).toEqual(['swap']);
    expect(['platt', 'isotonic', 'beta']).toContain(three.sourceCalibrators?.['swap']?.kind);
    expect(three.sourceShrinkLambda).toBeUndefined();
    expect(three.rankBandCalibrators).toBeUndefined();
    const two = fitChannelPolicy(rows, { folds: 2, sourceCalibration: 'best', iterations: 1 });
    expect(['platt', 'isotonic']).toContain(two.sourceCalibrators?.['swap']?.kind);
  }, 120_000);

  it('shrinks per-source Platt maps on the pre-registered lambda grid', () => {
    const rows = sourceRows();
    const shrunk = fitChannelPolicy(rows, { folds: 2, sourceCalibration: 'shrunk', iterations: 1 });
    expect([...SOURCE_SHRINK_LAMBDAS]).toEqual([0, 50, 200, 800]);
    expect(Object.keys(shrunk.sourceCalibrators ?? {})).toEqual(['swap']);
    expect(shrunk.sourceCalibrators?.['swap']?.kind).toBe('platt');
    expect(SOURCE_SHRINK_LAMBDAS).toContain(shrunk.sourceShrinkLambda);
    expect(shrunk.rankBandCalibrators).toBeUndefined();
    // No source clears the row floor: the grid still resolves deterministically and no map exists.
    const tiny = fitChannelPolicy(
      [
        { question: 0, features: basisOf({ xBeforeY: 1 }), hit: true, source: 'swap' },
        { question: 1, features: basisOf({ xBeforeY: 0 }), hit: false, source: 'swap' },
        { question: 2, features: basisOf({ xBeforeY: 0 }), hit: false, source: 'swap' },
        { question: 3, features: basisOf({ xBeforeY: 1 }), hit: true, source: 'swap' },
      ],
      { folds: 2, sourceCalibration: 'shrunk', iterations: 1 },
    );
    expect(tiny.sourceCalibrators).toEqual({});
    expect(tiny.sourceShrinkLambda).toBe(800);
  }, 120_000);

  it('fits top-N rank-band Platt maps on the per-question raw-score ranking', () => {
    const rows: ChannelTrainingRow[] = [];
    for (let question = 0; question < RANK_BAND_CALIBRATION_MIN_ROWS; question += 1) {
      for (let position = 1; position <= 4; position += 1) {
        rows.push({ question, features: basisOf(), hit: (question + position) % 2 === 0, source: 'swap' });
      }
    }
    const fitted = fitChannelPolicy(rows, {
      folds: 2,
      sourceCalibration: 'best',
      rankBandCalibration: true,
      iterations: 1,
    });
    expect(Object.keys(fitted.rankBandCalibrators ?? {})).toEqual(['top1', 'top2', 'top3', 'rest']);
    expect(fitted.rankBandCalibrators?.['rest']?.kind).toBe('platt');
    expect(Object.keys(fitted.sourceCalibrators ?? {})).toEqual(['swap']);
    const off = fitChannelPolicy(rows, { folds: 2, sourceCalibration: 'best', iterations: 1 });
    expect(off.rankBandCalibrators).toBeUndefined();
  }, 240_000);

  it('skips a rank band below the row floor or with one class', () => {
    const rows: ChannelTrainingRow[] = [];
    for (let question = 0; question < RANK_BAND_CALIBRATION_MIN_ROWS; question += 1) {
      for (let position = 1; position <= 3; position += 1) {
        rows.push({
          question,
          features: basisOf(),
          // The top band never misses and no fourth candidate exists: top1 is skipped as
          // single-class and rest never reaches the row floor.
          hit: position === 1 || (question + position) % 2 === 0,
          source: 'swap',
        });
      }
    }
    const fitted = fitChannelPolicy(rows, { folds: 2, rankBandCalibration: true, iterations: 1 });
    expect(Object.keys(fitted.rankBandCalibrators ?? {})).toEqual(['top2', 'top3']);
    expect(fitted.sourceCalibrators).toBeUndefined();
  }, 240_000);
});

describe('calibrated ensemble helpers (round 530 arms)', () => {
  const platt = { kind: 'platt' as const, slope: 1, intercept: 0 };
  const isotonic = { kind: 'isotonic' as const, xs: [0, 1], ys: [0, 1] };
  const beta = { kind: 'beta' as const, scoreSlope: 1, complementSlope: 1, intercept: 0 };

  it('keeps a clear winner unwrapped and averages every tied calibrator within the margin', () => {
    expect(ENSEMBLE_LOSS_MARGIN).toBe(0.005);
    expect(AGG_UNGROUNDED_VETO).toEqual(['W_AGG_UNGROUNDED']);
    expect(chooseSourceEnsemble([
      { calibrator: platt, loss: 0.10 },
      { calibrator: isotonic, loss: 0.20 },
      { calibrator: beta, loss: 0.15 },
    ])).toEqual(platt);
    expect(chooseSourceEnsemble([
      { calibrator: platt, loss: 0.10 },
      { calibrator: isotonic, loss: 0.103 },
      { calibrator: beta, loss: 0.104 },
    ])).toEqual({ kind: 'ensemble', members: [platt, isotonic, beta] });
    expect(chooseSourceEnsemble([
      { calibrator: platt, loss: 0.10 },
      { calibrator: isotonic, loss: 0.102 },
      { calibrator: beta, loss: 0.12 },
    ])).toEqual({ kind: 'ensemble', members: [platt, isotonic] });
    // A later candidate setting the best loss still keeps every member in input order.
    expect(chooseSourceEnsemble([
      { calibrator: platt, loss: 0.20 },
      { calibrator: isotonic, loss: 0.104 },
      { calibrator: beta, loss: 0.10 },
    ])).toEqual({ kind: 'ensemble', members: [isotonic, beta] });
    expect(() => chooseSourceEnsemble([])).toThrow('channel: ensemble needs at least one calibrator');
  });
});

describe('fitChannelPolicy — decision-rule, ensemble and veto arms (round 530)', () => {
  function sourceRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      const features = basisOf({ xBeforeY: hit ? 1 : 0 });
      rows.push({ question: Math.floor(index / 2), features, hit, source: 'swap' });
      rows.push({ question: 300 + Math.floor(index / 2), features, hit: true, source: 'axis' });
    }
    rows.push({ question: 900, features: basisOf(), hit: true, source: 'model' });
    return rows;
  }

  it('hedges tied per-source calibrators into an ensemble and records the cutoff and veto options', () => {
    const rows = sourceRows();
    const fitted = fitChannelPolicy(rows, {
      folds: 2,
      sourceCalibration: 'best-ensemble',
      expectedF1Cutoff: true,
      vetoWarnings: AGG_UNGROUNDED_VETO,
      iterations: 1,
    });
    expect(Object.keys(fitted.sourceCalibrators ?? {})).toEqual(['swap']);
    const kind = fitted.sourceCalibrators?.['swap']?.kind;
    expect(['platt', 'isotonic', 'beta', 'ensemble']).toContain(kind);
    if (kind === 'ensemble') {
      expect((fitted.sourceCalibrators?.['swap'] as { members: readonly unknown[] }).members.length).toBeGreaterThan(1);
    }
    expect(fitted.expectedF1Cutoff).toBe(true);
    expect(fitted.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(fitted.sourceShrinkLambda).toBeUndefined();
    expect(fitted.rankBandCalibrators).toBeUndefined();
    const plain = fitChannelPolicy(rows, { folds: 2, iterations: 1 });
    expect(plain.expectedF1Cutoff).toBeUndefined();
    expect(plain.vetoWarnings).toBeUndefined();
  }, 120_000);
});

describe('round 531 — ungrounded veto scope, ensemble dedupe and veto-aware calibration', () => {
  const platt = { kind: 'platt' as const, slope: 1, intercept: 0 };
  const isotonic = { kind: 'isotonic' as const, xs: [0, 1], ys: [0, 1] };
  const beta = { kind: 'beta' as const, scoreSlope: 1, complementSlope: 1, intercept: 0 };

  it('vets every ungrounded warning code and never double-counts identical ensemble members', () => {
    expect(UNGROUNDED_VETO).toEqual(['W_UNGROUNDED', 'W_AGG_UNGROUNDED', 'W_FILTER_UNGROUNDED']);
    const deduped = chooseSourceEnsemble([
      { calibrator: platt, loss: 0.10 },
      { calibrator: isotonic, loss: 0.104 },
      { calibrator: { kind: 'platt', slope: 1, intercept: 0 }, loss: 0.102 },
    ]);
    expect(deduped).toEqual({ kind: 'ensemble', members: [platt, isotonic] });
    // A fallback beta that reproduces Platt exactly leaves a single distinct member, unwrapped.
    const single = chooseSourceEnsemble([
      { calibrator: platt, loss: 0.10 },
      { calibrator: { kind: 'platt', slope: 1, intercept: 0 }, loss: 0.101 },
    ]);
    expect(sameCalibrator(single, platt)).toBe(true);
    expect(single.kind).toBe('platt');
    // Distinct candidates still keep their input order.
    expect(chooseSourceEnsemble([
      { calibrator: beta, loss: 0.10 },
      { calibrator: platt, loss: 0.101 },
    ])).toEqual({ kind: 'ensemble', members: [beta, platt] });
  });

  function vetoAwareRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      const features = basisOf({ xBeforeY: hit ? 1 : 0 });
      rows.push({ question: Math.floor(index / 2), features, hit, source: 'swap' });
      // Axis rows invert the feature-hit relation (three quarters positive at xBeforeY = 0):
      // including them shifts the global map, the veto gate drops them and with them the source map.
      rows.push({
        question: 300 + Math.floor(index / 2),
        features: basisOf({ xBeforeY: hit ? 0 : 1 }),
        hit: index % 4 !== 0,
        source: 'axis',
        codes: ['W_AGG_UNGROUNDED'],
      });
    }
    return rows;
  }

  it('fits every calibrator on the surviving rows only when veto-aware calibration is on', () => {
    const rows = vetoAwareRows();
    const plain = fitChannelPolicy(rows, {
      folds: 2,
      sourceCalibration: true,
      vetoWarnings: AGG_UNGROUNDED_VETO,
      iterations: 1,
    });
    expect(plain.vetoAwareCalibration).toBeUndefined();
    expect(plain.vetoCalibrationRows).toBeUndefined();
    expect(Object.keys(plain.sourceCalibrators ?? {}).sort()).toEqual(['axis', 'swap']);
    const aware = fitChannelPolicy(rows, {
      folds: 2,
      sourceCalibration: true,
      vetoWarnings: AGG_UNGROUNDED_VETO,
      vetoAwareCalibration: true,
      iterations: 1,
    });
    expect(aware.vetoAwareCalibration).toBe(true);
    expect(aware.rows).toBe(400);
    expect(aware.positives).toBe(250);
    expect(aware.vetoCalibrationRows).toBe(200);
    expect(Object.keys(aware.sourceCalibrators ?? {})).toEqual(['swap']);
    expect(aware.calibrator).not.toEqual(plain.calibrator);
    expect(aware.oofLogLoss).not.toEqual(plain.oofLogLoss);
    // A vetoed row set still leaves the unlisted warning rows in the calibration fit.
    const onlyAgg = fitChannelPolicy(rows, {
      folds: 2,
      vetoWarnings: ['W_FILTER_UNGROUNDED'],
      vetoAwareCalibration: true,
      iterations: 1,
    });
    expect(onlyAgg.vetoCalibrationRows).toBe(400);
  }, 120_000);

  it('refuses veto-aware calibration without warnings or with an empty surviving set', () => {
    const rows = vetoAwareRows();
    expect(() => fitChannelPolicy(rows, { folds: 2, vetoAwareCalibration: true, iterations: 1 }))
      .toThrow('channel: vetoAwareCalibration requires vetoWarnings');
    expect(() => fitChannelPolicy(rows, { folds: 2, vetoWarnings: [], vetoAwareCalibration: true, iterations: 1 }))
      .toThrow('channel: vetoAwareCalibration requires vetoWarnings');
    const allVetoed = rows.map((row) => ({ ...row, codes: ['W_AGG_UNGROUNDED'] as const }));
    expect(() => fitChannelPolicy(allVetoed, {
      folds: 2,
      vetoWarnings: AGG_UNGROUNDED_VETO,
      vetoAwareCalibration: true,
      iterations: 1,
    })).toThrow('channel: vetoAwareCalibration left no rows');
  }, 120_000);
});

describe('round 532 — graded veto penalties and a fitted ensemble margin', () => {
  function marginRows(): ChannelTrainingRow[] {
    const rows: ChannelTrainingRow[] = [];
    for (let index = 0; index < SOURCE_CALIBRATION_MIN_ROWS; index += 1) {
      const hit = index % 2 === 0;
      rows.push({ question: Math.floor(index / 2), features: basisOf({ xBeforeY: hit ? 1 : 0 }), hit, source: 'swap' });
    }
    // A few extra rows so the out-of-fold split keeps both classes on each side.
    for (let index = 0; index < 40; index += 1) {
      rows.push({
        question: 200 + Math.floor(index / 2),
        features: basisOf({ xBeforeY: index % 2 }),
        hit: index % 2 === 0,
        source: 'axis',
      });
    }
    return rows;
  }

  it('carries validated graded veto penalties into the fitted policy', () => {
    const rows = marginRows();
    const penalties = { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 } as const;
    const fitted = fitChannelPolicy(rows, {
      folds: 2,
      vetoWarnings: AGG_UNGROUNDED_VETO,
      vetoPenalties: penalties,
      iterations: 1,
    });
    expect(fitted.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(fitted.vetoPenalties).toEqual(penalties);
    expect(() => fitChannelPolicy(rows, { folds: 2, vetoPenalties: { W_AGG_UNGROUNDED: 1 }, iterations: 1 }))
      .toThrow('channel: vetoPenalties factors must lie strictly between 0 and 1');
    expect(() => fitChannelPolicy(rows, {
      folds: 2,
      vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0 } as never,
      iterations: 1,
    })).toThrow('channel: vetoPenalties factors must lie strictly between 0 and 1');
    expect(() => fitChannelPolicy(rows, { folds: 2, vetoPenalties: { W_OTHER: 0.5 } as never, iterations: 1 }))
      .toThrow("channel: vetoPenalties has unknown warning code 'W_OTHER'");
    expect(() => fitChannelPolicy(rows, { folds: 2, vetoPenalties: [] as never, iterations: 1 }))
      .toThrow('channel: vetoPenalties must be an object');
  }, 60_000);

  it('fits the ensemble margin on the pre-registered grid and records it', () => {
    const rows = marginRows();
    const fitted = fitChannelPolicy(rows, {
      folds: 2,
      sourceCalibration: 'best-ensemble',
      ensembleMargin: 'fit',
      iterations: 1,
    });
    expect(ENSEMBLE_MARGIN_GRID).toContain(fitted.ensembleMargin);
    expect(fitted.sourceCalibrators?.['swap']).toBeDefined();
    const same = fitChannelPolicy(rows, {
      folds: 2,
      sourceCalibration: 'best-ensemble',
      ensembleMargin: fitted.ensembleMargin,
      iterations: 1,
    });
    expect(same.ensembleMargin).toBe(fitted.ensembleMargin);
    expect(same.sourceCalibrators).toEqual(fitted.sourceCalibrators);
    const legacy = fitChannelPolicy(rows, { folds: 2, sourceCalibration: 'best-ensemble', iterations: 1 });
    expect(legacy.ensembleMargin).toBe(0.005);
    expect(fitChannelPolicy(rows, { folds: 2, vetoWarnings: AGG_UNGROUNDED_VETO, iterations: 1 }).ensembleMargin)
      .toBeUndefined();
    for (const bad of [0, -0.01, Number.NaN]) {
      expect(() => fitChannelPolicy(rows, {
        folds: 2,
        sourceCalibration: 'best-ensemble',
        ensembleMargin: bad,
        iterations: 1,
      })).toThrow('channel: ensembleMargin must be a positive finite number');
    }
  }, 60_000);

  it('breaks ensemble margin ties toward the smaller margin and survives an empty source set', () => {
    expect(chooseEnsembleMargin([{ margin: 0.02, logLoss: 0.5 }, { margin: 0.002, logLoss: 0.5 }])).toBe(0.002);
    expect(chooseEnsembleMargin([{ margin: 0.02, logLoss: 0.4 }, { margin: 0.002, logLoss: 0.5 }])).toBe(0.02);
    expect([...ENSEMBLE_MARGIN_GRID]).toEqual([0.002, 0.005, 0.01, 0.02]);
    const tiny: ChannelTrainingRow[] = Array.from({ length: 20 }, (_, index) => ({
      question: Math.floor(index / 2),
      features: basisOf({ xBeforeY: index % 2 }),
      hit: index % 2 === 0,
      source: 'swap' as const,
    }));
    const empty = fitChannelPolicy(tiny, {
      folds: 2,
      sourceCalibration: 'best-ensemble',
      ensembleMargin: 'fit',
      iterations: 1,
    });
    expect(empty.sourceCalibrators).toEqual({});
    expect(empty.ensembleMargin).toBe(ENSEMBLE_MARGIN_GRID[0]);
  }, 60_000);
});

describe('channelPolicyFromJson', () => {
  const policy: ChannelPolicy = {
    weights: weightsOf({ bias: -0.2, xBeforeY: 1.4 }),
    calibrator: { kind: 'platt', slope: 0.9, intercept: -0.1 },
    preserveModelOrder: true,
    modelOrder: 'score',
    dropSources: ['swap'],
    goldCountPrior: 3,
  };

  it('round-trips a channel policy through JSON', () => {
    expect(channelPolicyFromJson(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
    const isotonic = channelPolicyFromJson({
      ...policy,
      calibrator: { kind: 'isotonic', xs: [0.1, 0.9], ys: [0.2, 0.8] },
    });
    expect(isotonic.calibrator).toEqual({ kind: 'isotonic', xs: [0.1, 0.9], ys: [0.2, 0.8] });
  });

  it('carries the optional overlap exponent and per-template calibrators and refuses malformed ones', () => {
    const raw = JSON.parse(JSON.stringify({
      weights: DEFAULT_CHANNEL_WEIGHTS,
      calibrator: { kind: 'platt', slope: 1, intercept: 0 },
      preserveModelOrder: false,
      modelOrder: 'origin',
      dropSources: [],
      goldCountPrior: 3,
      overlapExponent: 0.5,
      templateCalibrators: { xy: { kind: 'platt', slope: 2, intercept: -1 } },
    })) as Record<string, unknown>;
    const parsed = channelPolicyFromJson(raw);
    expect(parsed.overlapExponent).toBe(0.5);
    expect(parsed.templateCalibrators?.['xy']?.kind).toBe('platt');
    expect(channelPolicyFromJson({ ...raw, overlapExponent: undefined }).overlapExponent).toBeUndefined();
    expect(channelPolicyFromJson({ ...raw, templateCalibrators: undefined }).templateCalibrators).toBeUndefined();
    for (const bad of [-1, 'fast', null]) {
      expect(() => channelPolicyFromJson({ ...raw, overlapExponent: bad })).toThrow(
        'channel: overlapExponent must be a non-negative finite number',
      );
    }
    expect(() => channelPolicyFromJson({ ...raw, templateCalibrators: [] })).toThrow(
      'channel: templateCalibrators must be an object',
    );
    expect(() => channelPolicyFromJson({ ...raw, templateCalibrators: { pie: { kind: 'platt', slope: 1, intercept: 0 } } })).toThrow(
      "channel: templateCalibrators has unknown template 'pie'",
    );
    expect(() => channelPolicyFromJson({ ...raw, templateCalibrators: { xy: { kind: 'other' } } })).toThrow(
      'channel: calibrator.kind must be platt, isotonic, beta or ensemble',
    );
    const sourcedRaw = { ...raw, sourceCalibrators: { swap: { kind: 'platt', slope: 2, intercept: -1 } } };
    expect(channelPolicyFromJson(sourcedRaw).sourceCalibrators?.['swap']?.kind).toBe('platt');
    expect(channelPolicyFromJson({ ...raw, sourceCalibrators: undefined }).sourceCalibrators).toBeUndefined();
    expect(() => channelPolicyFromJson({ ...raw, sourceCalibrators: [] })).toThrow(
      'channel: sourceCalibrators must be an object',
    );
    expect(() => channelPolicyFromJson({ ...raw, sourceCalibrators: { bogus: { kind: 'platt', slope: 1, intercept: 0 } } })).toThrow(
      "channel: sourceCalibrators has unknown source 'bogus'",
    );
    expect(() => channelPolicyFromJson({ ...raw, sourceCalibrators: { swap: { kind: 'other' } } })).toThrow(
      'channel: calibrator.kind must be platt, isotonic, beta or ensemble',
    );
    const jointRaw = {
      ...raw,
      sourceTemplateCalibrators: { swap: { xy: { kind: 'platt', slope: 2, intercept: -1 } } },
    };
    const jointParsed = channelPolicyFromJson(jointRaw);
    expect(jointParsed.sourceTemplateCalibrators?.['swap']?.['xy']?.kind).toBe('platt');
    expect(channelPolicyFromJson({ ...raw, sourceTemplateCalibrators: undefined }).sourceTemplateCalibrators).toBeUndefined();
    expect(() => channelPolicyFromJson({ ...raw, sourceTemplateCalibrators: [] })).toThrow(
      'channel: sourceTemplateCalibrators must be an object',
    );
    expect(() => channelPolicyFromJson({ ...raw, sourceTemplateCalibrators: { bogus: {} } })).toThrow(
      "channel: sourceTemplateCalibrators has unknown source 'bogus'",
    );
    expect(() => channelPolicyFromJson({ ...raw, sourceTemplateCalibrators: { swap: [] } })).toThrow(
      'channel: sourceTemplateCalibrators.swap must be an object',
    );
    expect(() => channelPolicyFromJson({
      ...raw,
      sourceTemplateCalibrators: { swap: { pie: { kind: 'platt', slope: 1, intercept: 0 } } },
    })).toThrow("channel: sourceTemplateCalibrators.swap has unknown template 'pie'");
    expect(() => channelPolicyFromJson({
      ...raw,
      sourceTemplateCalibrators: { swap: { xy: { kind: 'other' } } },
    })).toThrow('channel: calibrator.kind must be platt, isotonic, beta or ensemble');
    // Round-527 warning weights and round-528 interactions default to zero on a policy frozen before them.
    const legacyWeights = channelPolicyFromJson(JSON.parse(JSON.stringify({ ...raw, weights: DEFAULT_CHANNEL_WEIGHTS }))).weights;
    expect(legacyWeights.warnUngrounded).toBe(0);
    expect([legacyWeights.warnUngroundedModel, legacyWeights.warnAggUngroundedModel, legacyWeights.warnFilterUngroundedModel])
      .toEqual([0, 0, 0]);
  });

  it('carries the expected-F1 cutoff, veto warnings and ensemble calibrators with strict validation', () => {
    const ensemble = {
      kind: 'ensemble',
      members: [
        { kind: 'platt', slope: 1, intercept: 0 },
        { kind: 'beta', scoreSlope: 1, complementSlope: 2, intercept: 0.5 },
      ],
    };
    const raw = JSON.parse(JSON.stringify({
      weights: DEFAULT_CHANNEL_WEIGHTS,
      calibrator: ensemble,
      preserveModelOrder: false,
      modelOrder: 'origin',
      dropSources: [],
      goldCountPrior: 3,
    })) as Record<string, unknown>;
    expect(channelPolicyFromJson(raw).calibrator).toEqual(ensemble);
    expect(channelPolicyFromJson(raw).expectedF1Cutoff).toBeUndefined();
    expect(channelPolicyFromJson(raw).vetoWarnings).toBeUndefined();
    const options = channelPolicyFromJson({ ...raw, expectedF1Cutoff: true, vetoWarnings: ['W_AGG_UNGROUNDED'] });
    expect(options.expectedF1Cutoff).toBe(true);
    expect(options.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(channelPolicyFromJson({ ...raw, expectedF1Cutoff: false }).expectedF1Cutoff).toBe(false);
    expect(channelPolicyFromJson({ ...raw, vetoWarnings: [] }).vetoWarnings).toEqual([]);
    for (const bad of ['yes', 1, null]) {
      expect(() => channelPolicyFromJson({ ...raw, expectedF1Cutoff: bad })).toThrow(
        'channel: expectedF1Cutoff must be a boolean',
      );
    }
    expect(() => channelPolicyFromJson({ ...raw, probabilityFloor: 0.02, expectedF1Cutoff: true })).toThrow(
      'channel: expectedF1Cutoff cannot be combined with probabilityFloor',
    );
    for (const bad of [['W_OTHER'], 'W_AGG_UNGROUNDED', [1]]) {
      expect(() => channelPolicyFromJson({ ...raw, vetoWarnings: bad })).toThrow(
        'channel: vetoWarnings must list verifier warning codes',
      );
    }
    expect(() => channelPolicyFromJson({ ...raw, calibrator: { kind: 'ensemble' } })).toThrow(
      'channel: calibrator.members must be a non-empty array',
    );
    expect(() => channelPolicyFromJson({ ...raw, calibrator: { kind: 'ensemble', members: [] } })).toThrow(
      'channel: calibrator.members must be a non-empty array',
    );
    expect(() => channelPolicyFromJson({ ...raw, calibrator: { kind: 'ensemble', members: [{ kind: 'other' }] } }))
      .toThrow('channel: calibrator.kind must be platt, isotonic, beta or ensemble');
  });

  it('carries graded veto penalties and the ensemble margin with strict validation', () => {
    const raw = JSON.parse(JSON.stringify(policy)) as Record<string, unknown>;
    expect(channelPolicyFromJson(raw).vetoPenalties).toBeUndefined();
    expect(channelPolicyFromJson(raw).ensembleMargin).toBeUndefined();
    const parsed = channelPolicyFromJson({
      ...raw,
      vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 },
      ensembleMargin: 0.01,
    });
    expect(parsed.vetoPenalties).toEqual({ W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 });
    expect(parsed.ensembleMargin).toBe(0.01);
    for (const bad of [['W_UNGROUNDED'], 'W_UNGROUNDED', null, 1]) {
      expect(() => channelPolicyFromJson({ ...raw, vetoPenalties: bad })).toThrow(
        'channel: vetoPenalties must be an object',
      );
    }
    expect(() => channelPolicyFromJson({ ...raw, vetoPenalties: { W_OTHER: 0.5 } })).toThrow(
      "channel: vetoPenalties has unknown warning code 'W_OTHER'",
    );
    for (const bad of [0, 1, -0.5, 2, Number.NaN, '0.5']) {
      expect(() => channelPolicyFromJson({ ...raw, vetoPenalties: { W_UNGROUNDED: bad } })).toThrow(
        'channel: vetoPenalties factors must lie strictly between 0 and 1',
      );
    }
    for (const bad of [0, -0.01, Number.NaN, '0.01']) {
      expect(() => channelPolicyFromJson({ ...raw, ensembleMargin: bad })).toThrow(
        'channel: ensembleMargin must be a positive finite number',
      );
    }
  });

  it('carries vetoAwareCalibration and requires veto warnings when it is on', () => {
    const raw = {
      ...JSON.parse(JSON.stringify(policy)),
      vetoWarnings: ['W_AGG_UNGROUNDED'],
      vetoAwareCalibration: true,
    } as Record<string, unknown>;
    const parsed = channelPolicyFromJson(raw);
    expect(parsed.vetoAwareCalibration).toBe(true);
    expect(parsed.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(channelPolicyFromJson({ ...raw, vetoAwareCalibration: false }).vetoAwareCalibration).toBe(false);
    expect(channelPolicyFromJson({ ...raw, vetoAwareCalibration: undefined }).vetoAwareCalibration).toBeUndefined();
    for (const bad of ['on', 1, null]) {
      expect(() => channelPolicyFromJson({ ...raw, vetoAwareCalibration: bad })).toThrow(
        'channel: vetoAwareCalibration must be a boolean',
      );
    }
    expect(() => channelPolicyFromJson({ ...raw, vetoWarnings: undefined })).toThrow(
      'channel: vetoAwareCalibration requires vetoWarnings',
    );
    expect(() => channelPolicyFromJson({ ...raw, vetoWarnings: [] })).toThrow(
      'channel: vetoAwareCalibration requires vetoWarnings',
    );
    // Without the flag, missing warnings stay allowed (existing policies keep loading).
    expect(channelPolicyFromJson({ ...raw, vetoAwareCalibration: undefined, vetoWarnings: undefined }).vetoWarnings)
      .toBeUndefined();
  });

  it('carries the optional shrinkage lambda and refuses a malformed one', () => {
    expect(channelPolicyFromJson(JSON.parse(JSON.stringify({ ...policy, sourceShrinkLambda: 50 }))).sourceShrinkLambda).toBe(50);
    expect(channelPolicyFromJson({ ...policy, sourceShrinkLambda: 0 }).sourceShrinkLambda).toBe(0);
    expect(channelPolicyFromJson(JSON.parse(JSON.stringify(policy))).sourceShrinkLambda).toBeUndefined();
    for (const bad of [-1, 'slow', null]) {
      expect(() => channelPolicyFromJson({ ...policy, sourceShrinkLambda: bad })).toThrow(
        'channel: sourceShrinkLambda must be a non-negative finite number',
      );
    }
  });

  it('carries the optional probability floor and refuses a malformed one', () => {
    expect(channelPolicyFromJson(JSON.parse(JSON.stringify(policy))).probabilityFloor).toBeUndefined();
    const floored = channelPolicyFromJson(JSON.parse(JSON.stringify({ ...policy, probabilityFloor: 0.02 })));
    expect(floored.probabilityFloor).toBe(0.02);
    expect(floored.goldCountPrior).toBe(3);
    expect(channelPolicyFromJson({ ...policy, probabilityFloor: 0 }).probabilityFloor).toBe(0);
    expect(() => channelPolicyFromJson({ ...policy, probabilityFloor: -0.01 }))
      .toThrow('channel: probabilityFloor must be a non-negative finite number');
    expect(() => channelPolicyFromJson({ ...policy, probabilityFloor: 'tiny' }))
      .toThrow('channel: probabilityFloor must be a non-negative finite number');
    expect(() => channelPolicyFromJson({ ...policy, probabilityFloor: null }))
      .toThrow('channel: probabilityFloor must be a non-negative finite number');
  });

  it('reads a round-521 policy that omits the new basis keys with those weights at zero', () => {
    const legacyWeights: Record<string, unknown> = { bias: -0.2 };
    for (const name of CHANNEL_FEATURES) legacyWeights[name] = name === 'xBeforeY' ? 1.4 : 0;
    const legacy = channelPolicyFromJson({
      weights: legacyWeights,
      calibrator: { kind: 'platt', slope: 0.9, intercept: -0.1 },
      preserveModelOrder: true,
      modelOrder: 'score',
      dropSources: ['swap'],
      goldCountPrior: 3,
    });
    expect(legacy.weights.modelAuthored).toBe(0);
    for (const indicator of CHANNEL_SOURCE_INDICATORS) expect(legacy.weights[indicator.name]).toBe(0);
    for (const term of CHANNEL_INTERACTIONS) expect(legacy.weights[term.name]).toBe(0);
    expect(legacy.weights.xBeforeY).toBe(1.4);
    expect(channelRawScoreOf(basisOf({ xBeforeY: 1 }, 1), legacy.weights)).toBeCloseTo(-0.2 + 1.4, 12);
  });

  it('refuses malformed channel policies', () => {
    expect(() => channelPolicyFromJson(null)).toThrow('channel: not an object');
    expect(() => channelPolicyFromJson([])).toThrow('channel: not an object');
    expect(() => channelPolicyFromJson({ ...policy, weights: 'x' })).toThrow('channel: weights must be an object');
    expect(() => channelPolicyFromJson({ ...policy, weights: { ...policy.weights, bias: 'x' } }))
      .toThrow('channel: weights.bias must be a finite number');
    expect(() => channelPolicyFromJson({ ...policy, weights: { ...policy.weights, sourceAxis: 'x' } }))
      .toThrow('channel: weights.sourceAxis must be a finite number');
    expect(() => channelPolicyFromJson({ ...policy, weights: { ...policy.weights, modelAuthoredSq: 'x' } }))
      .toThrow('channel: weights.modelAuthoredSq must be a finite number');
    const withoutFeature: Record<string, unknown> = { ...policy.weights };
    delete withoutFeature['xBeforeY'];
    expect(() => channelPolicyFromJson({ ...policy, weights: withoutFeature }))
      .toThrow('channel: weights.xBeforeY must be a finite number');
    expect(() => channelPolicyFromJson({ ...policy, calibrator: 'x' })).toThrow('channel: calibrator must be an object');
    expect(() => channelPolicyFromJson({ ...policy, calibrator: { kind: 'other' } }))
      .toThrow('channel: calibrator.kind must be platt, isotonic, beta or ensemble');
    expect(() => channelPolicyFromJson({ ...policy, preserveModelOrder: 'yes' }))
      .toThrow('channel: preserveModelOrder must be a boolean');
    expect(() => channelPolicyFromJson({ ...policy, modelOrder: 'later' }))
      .toThrow('channel: modelOrder must be origin or score');
    expect(() => channelPolicyFromJson({ ...policy, dropSources: ['bogus'] }))
      .toThrow('channel: dropSources must list candidate sources');
    expect(() => channelPolicyFromJson({ ...policy, dropSources: 'swap' }))
      .toThrow('channel: dropSources must list candidate sources');
    expect(() => channelPolicyFromJson({ ...policy, goldCountPrior: 0 }))
      .toThrow('channel: goldCountPrior must be a positive number');
    expect(() => channelPolicyFromJson({ ...policy, goldCountPrior: '3' }))
      .toThrow('channel: goldCountPrior must be a positive number');
    expect(() => channelPolicyFromJson({ ...policy, weights: { ...policy.weights, modelAuthored: 'x' } }))
      .toThrow('channel: weights.modelAuthored must be a finite number');
    expect(() => channelPolicyFromJson({ ...policy, weights: { ...policy.weights, topQuantPlacedSq: null } }))
      .toThrow('channel: weights.topQuantPlacedSq must be a finite number');
  });

  it('carries rank-band calibrators and beta maps and refuses malformed ones', () => {
    const rankBanded = channelPolicyFromJson({
      ...policy,
      rankBandCalibrators: {
        top1: { kind: 'platt', slope: 1, intercept: 0 },
        rest: { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.2 },
      },
      sourceCalibrators: { swap: { kind: 'beta', scoreSlope: 2, complementSlope: 1, intercept: 0.1 } },
    });
    expect(rankBanded.rankBandCalibrators).toEqual({
      top1: { kind: 'platt', slope: 1, intercept: 0 },
      rest: { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.2 },
    });
    expect(rankBanded.sourceCalibrators?.['swap']).toEqual({
      kind: 'beta', scoreSlope: 2, complementSlope: 1, intercept: 0.1,
    });
    expect(channelPolicyFromJson(JSON.parse(JSON.stringify(rankBanded)))).toEqual(rankBanded);
    expect(() => channelPolicyFromJson({ ...policy, rankBandCalibrators: [] }))
      .toThrow('channel: rankBandCalibrators must be an object');
    expect(() => channelPolicyFromJson({ ...policy, rankBandCalibrators: { top4: { kind: 'platt', slope: 1, intercept: 0 } } }))
      .toThrow("channel: rankBandCalibrators has unknown band 'top4'");
    expect(() => channelPolicyFromJson({ ...policy, rankBandCalibrators: { top1: { kind: 'beta', scoreSlope: 'x' } } }))
      .toThrow('channel: calibrator.scoreSlope must be a finite number');
  });
});

describe('channel policy selection', () => {
  it('reranks model charts by score when modelOrder is score and preserves reply order otherwise', () => {
    const chart = (id: string): ChartCandidate => ({
      id,
      source: 'model',
      chart: { mark: 'bar', encoding: { x: { field: id }, y: { aggregate: 'count' } } },
      signature: id,
      originRank: Number(id.slice(1)),
    });
    const scored = [0.1, 0.9, 0.2, 0.8, 0.3].map((p, index) => ({
      candidate: chart(`c${String(index)}`),
      channel: basisOf(),
      p,
      verdict: okVerdict(true),
    }));
    const byScore = selectPolicy(scored, 3, {
      preserveModelOrder: true,
      modelOrder: 'score',
      goldCountPrior: 3,
    });
    expect(byScore.chosen.map((entry) => entry.candidate.id)).toEqual(['c1', 'c3', 'c4']);
    const byReply = selectPolicy(scored, 3, {
      preserveModelOrder: true,
      goldCountPrior: 3,
    });
    expect(byReply.chosen.map((entry) => entry.candidate.id)).toEqual(['c0', 'c1', 'c2']);
    // A tie on p falls back to the reply rank.
    const tied = scored.map((entry, index) => ({ ...entry, p: index === 0 || index === 1 ? 0.5 : 0.1 }));
    const tie = selectPolicy(tied, 3, { preserveModelOrder: true, modelOrder: 'score', goldCountPrior: 3 });
    expect(tie.chosen.map((entry) => entry.candidate.id).slice(0, 2)).toEqual(['c0', 'c1']);
  });
});

describe('round 534 — support and query-relative feature blocks', () => {
  it('reads the 21 support features from a raw bar candidate', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    const support = supportFeaturesOf(candidate, grounding, question);
    expect(Object.keys(support).sort()).toEqual([...SUPPORT_FEATURES].sort());
    expect(support).toEqual({
      yRaw: 1,
      yCount: 0,
      ySum: 0,
      yMean: 0,
      thetaRaw: 0,
      thetaCount: 0,
      thetaSum: 0,
      thetaMean: 0,
      sizePresent: 0,
      sizeMention: 0,
      xMention: 1,
      yMention: 1,
      thetaMention: 0,
      colorMention: 0,
      hasFilter: 0,
      filterLiteralSupport: 0.5,
      filterFieldMention: 0,
      markPhrase: 0,
      rawWhenNoAggCue: 1,
      coveredMass: 1,
      missesStrongest: 0,
    });
  });

  it('counts each used field once toward the covered mention mass', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({
      mark: 'bar',
      encoding: {
        x: { field: 'region' },
        y: { field: 'sales' },
        size: { field: 'sales' },
        theta: { field: 'sales' },
        color: { field: 'region' },
      },
    });
    const support = supportFeaturesOf(candidate, grounding, question);
    expect(support.sizePresent).toBe(1);
    expect(support.sizeMention).toBe(1);
    expect(support.thetaMention).toBe(1);
    expect(support.colorMention).toBe(1);
    expect(support.coveredMass).toBe(1);
  });

  it('reads aggregate, theta, size and mark-phrase support on an aggregate chart', () => {
    const question = 'average line of sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({
      mark: 'line',
      encoding: {
        x: { field: 'region' },
        y: { aggregate: 'mean' },
        theta: { field: 'sales', aggregate: 'sum' },
        size: { field: 'sales' },
        color: { field: 'region' },
      },
    });
    const support = supportFeaturesOf(candidate, grounding, question);
    expect(support.yRaw).toBe(0);
    expect(support.yMean).toBe(1);
    expect(support.thetaRaw).toBe(0);
    expect(support.thetaSum).toBe(1);
    expect(support.yMention).toBe(0);
    expect(support.markPhrase).toBe(1);
    expect(support.rawWhenNoAggCue).toBe(0);
  });

  it('distinguishes count, sum and mean aggregates and the theta states', () => {
    const question = 'total sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const countChart = candidateOf({ mark: 'bar', encoding: { y: { aggregate: 'count' } } });
    const count = supportFeaturesOf(countChart, grounding, question);
    expect(count.yCount).toBe(1);
    expect(count.yRaw).toBe(0);
    expect(count.thetaRaw).toBe(0);
    const sumChart = candidateOf({ mark: 'bar', encoding: { y: { aggregate: 'sum' } } });
    expect(supportFeaturesOf(sumChart, grounding, question).ySum).toBe(1);
    const meanChart = candidateOf({ mark: 'bar', encoding: { theta: { aggregate: 'count' } } });
    expect(supportFeaturesOf(meanChart, grounding, question).thetaCount).toBe(1);
    const thetaSumChart = candidateOf({ mark: 'bar', encoding: { theta: { aggregate: 'sum' } } });
    expect(supportFeaturesOf(thetaSumChart, grounding, question).thetaSum).toBe(1);
    const thetaMeanChart = candidateOf({ mark: 'bar', encoding: { theta: { aggregate: 'mean' } } });
    expect(supportFeaturesOf(thetaMeanChart, grounding, question).thetaMean).toBe(1);
    const rawChart = candidateOf({ mark: 'bar', encoding: { y: { field: 'sales' } } });
    const raw = supportFeaturesOf(rawChart, grounding, question);
    expect(raw.yRaw).toBe(1);
    expect(raw.rawWhenNoAggCue).toBe(0);
  });

  it('scores filter literals and filter field mentions across filter records', () => {
    const question = 'bar chart of sales by region for east region with 10 sales';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [
        { filter: { field: 'region', oneOf: ['east', 'west'] } },
        { filter: { field: 7, gte: 10, eq: 'east' } },
        'raw',
        { calculate: 'sales' },
      ],
    });
    const support = supportFeaturesOf(candidate, grounding, question);
    expect(support.hasFilter).toBe(1);
    expect(support.filterLiteralSupport).toBe(0.75);
    expect(support.filterFieldMention).toBe(0.5);
    expect(support.markPhrase).toBe(1);
    expect(support.rawWhenNoAggCue).toBe(1);
  });

  it('flattens array literals and refuses booleans and empty strings', () => {
    const question = 'sales above 5 by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({
      mark: 'rect',
      encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'count' } },
      transform: [
        { filter: { field: 'sales', range: [5, 6], eq: 5 } },
        { filter: { field: 'region', lt: 'east', gt: true, lte: '' } },
        { filter: { field: 3, oneOf: [5] } },
      ],
    });
    const support = supportFeaturesOf(candidate, grounding, question);
    expect(support.hasFilter).toBe(1);
    expect(support.filterLiteralSupport).toBeCloseTo(3 / 7);
    expect(support.filterFieldMention).toBeCloseTo(2 / 3);
    expect(support.markPhrase).toBe(0);
  });

  it('treats a filter field with no grounding mention as zero support', () => {
    const candidate = candidateOf({
      mark: 'bar',
      encoding: { x: { field: 'region' }, y: { field: 'sales' } },
      transform: [{ filter: { field: 'ghost', oneOf: ['east'] } }],
    });
    const support = supportFeaturesOf(candidate, groundingOf('sales by region', SCHEMA_SMALL), 'sales by region');
    expect(support.hasFilter).toBe(1);
    expect(support.filterFieldMention).toBe(0);
    expect(support.filterLiteralSupport).toBe(0);
  });

  it('flags an unused strongest mention and ignores a weak one', () => {
    const weakSchema: SchemaView = {
      columns: ['author_order'],
      types: { author_order: 'category' },
    };
    const question = 'sales';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const regionOnly = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' } } });
    const support = supportFeaturesOf(regionOnly, grounding, question);
    expect(support.xMention).toBe(0);
    expect(support.coveredMass).toBe(0);
    expect(support.missesStrongest).toBe(1);
    const weakGrounding = groundingOf('author', weakSchema);
    expect(weakGrounding.mentions[0]?.score).toBeLessThan(0.8);
    const weakCandidate = candidateOf({ mark: 'bar', encoding: { y: { field: 'author_order' } } });
    const weak = supportFeaturesOf(weakCandidate, weakGrounding, 'author');
    expect(weak.missesStrongest).toBe(0);
    expect(weak.coveredMass).toBe(1);
  });

  it('handles an unreadable encoding, an unknown mark and a question that grounds nothing', () => {
    const grounding = groundingOf('hello world', SCHEMA_SMALL);
    expect(grounding.mentions).toEqual([]);
    const bare = candidateOf({ mark: 'sunburst', encoding: 'bad' } as unknown as ChartDraft);
    const support = supportFeaturesOf(bare, grounding, 'hello world');
    expect(support).toEqual({
      yRaw: 0,
      yCount: 0,
      ySum: 0,
      yMean: 0,
      thetaRaw: 0,
      thetaCount: 0,
      thetaSum: 0,
      thetaMean: 0,
      sizePresent: 0,
      sizeMention: 0,
      xMention: 0,
      yMention: 0,
      thetaMention: 0,
      colorMention: 0,
      hasFilter: 0,
      filterLiteralSupport: 0.5,
      filterFieldMention: 0,
      markPhrase: 0,
      rawWhenNoAggCue: 0,
      coveredMass: 0,
      missesStrongest: 0,
    });
    const nonStringMark = candidateOf({ mark: 5, encoding: { y: 'sales' } } as unknown as ChartDraft);
    const flat = supportFeaturesOf(nonStringMark, grounding, 'hello world');
    expect(flat.yRaw).toBe(1);
    expect(flat.markPhrase).toBe(0);
    expect(flat.yMention).toBe(0);
  });

  it('returns zero blocks when channelExtrasOf is asked for neither block', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    const blocks = channelExtrasOf([{ candidate, verdict: okVerdict(true), features: featuresOf() }], grounding, question);
    expect(blocks).toHaveLength(1);
    expect(Object.values(blocks[0]?.support ?? {})).toEqual(SUPPORT_FEATURES.map(() => 0));
    expect(Object.values(blocks[0]?.query ?? {})).toEqual(QUERY_RELATIVE_FEATURES.map(() => 0));
  });

  it('fills the support block alone when only support is requested', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    const blocks = channelExtrasOf(
      [{ candidate, verdict: okVerdict(true), features: featuresOf() }],
      grounding,
      question,
      { support: true },
    );
    expect(blocks[0]?.support.yRaw).toBe(1);
    expect(Object.values(blocks[0]?.query ?? {})).toEqual(QUERY_RELATIVE_FEATURES.map(() => 0));
  });

  it('standardizes the verified cohort and leaves an unverified entry out of its moments', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const raw = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    const swapped = candidateOf({ mark: 'bar', encoding: { x: { field: 'sales' }, y: { field: 'region' } } });
    const blocks = channelExtrasOf(
      [
        { candidate: raw, verdict: okVerdict(true), features: featuresOf({ xBeforeY: 0 }) },
        { candidate: swapped, verdict: okVerdict(true), features: featuresOf({ xBeforeY: 1 }) },
        { candidate: raw, verdict: okVerdict(false), features: featuresOf({ xBeforeY: 10 }) },
      ],
      grounding,
      question,
      { query: true },
    );
    expect(blocks[0]?.support.yRaw).toBe(1);
    expect(blocks[0]?.query.query_xBeforeY).toBeCloseTo(-1);
    expect(blocks[1]?.query.query_xBeforeY).toBeCloseTo(1);
    expect(blocks[2]?.query.query_xBeforeY).toBeCloseTo(19);
    expect(blocks[0]?.query.query_yRaw).toBe(0);
  });

  it('zeros the query block when the cohort is empty', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    expect(channelExtrasOf([], grounding, question, { query: true })).toEqual([]);
    const blocks = channelExtrasOf(
      [{ candidate, verdict: okVerdict(false), features: featuresOf({ xBeforeY: 1 }) }],
      grounding,
      question,
      { query: true },
    );
    expect(blocks[0]?.query.query_xBeforeY).toBe(0);
    expect(blocks[0]?.support.yRaw).toBe(1);
  });

  it('carries the support and query blocks into the channel basis and design vector', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidate = candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    const [block] = channelExtrasOf(
      [{ candidate, verdict: okVerdict(true), features: featuresOf() }],
      grounding,
      question,
      { query: true },
    );
    const basis = channelBasisOf(
      featuresOf(),
      0,
      undefined,
      undefined,
      undefined,
      false,
      block?.support,
      block?.query,
    );
    expect(basis.yRaw).toBe(1);
    expect(basis.coveredMass).toBe(1);
    expect(basis.query_xBeforeY).toBe(0);
    expect(basis.query_yRaw).toBe(0);
    expect(channelDesignOf(basis)).toHaveLength(CHANNEL_BASIS_FEATURES.length + 1);
  });

  it('fills the basis tail through scoreChannelCandidates and leaves it zero by default', () => {
    const question = 'sales by region';
    const grounding = groundingOf(question, SCHEMA_SMALL);
    const candidates = [candidateOf({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } })];
    const plain = scoreChannelCandidates(candidates, SCHEMA_SMALL, grounding, question, weightsOf({ yRaw: 1 }));
    expect(plain[0]?.channel.yRaw).toBe(0);
    expect(plain[0]?.channel.query_yRaw).toBe(0);
    expect(plain[0]?.p).toBeCloseTo(0.5);
    const filled = scoreChannelCandidates(
      candidates,
      SCHEMA_SMALL,
      grounding,
      question,
      weightsOf({ yRaw: 1, query_yRaw: 1 }),
      { query: true },
    );
    expect(filled[0]?.channel.yRaw).toBe(1);
    expect(filled[0]?.channel.query_yRaw).toBe(0);
    expect(filled[0]?.p).toBeCloseTo(1 / (1 + Math.exp(-1)));
  });

  it('carries the two round-534 flags through channelPolicyFromJson and rejects non-booleans', () => {
    const raw = {
      weights: DEFAULT_CHANNEL_WEIGHTS,
      calibrator: { kind: 'platt', slope: 1, intercept: 0 },
      preserveModelOrder: false,
      modelOrder: 'origin',
      dropSources: [],
      goldCountPrior: 3,
    };
    const both = channelPolicyFromJson({ ...raw, supportFeatures: true, queryFeatures: true });
    expect(both.supportFeatures).toBe(true);
    expect(both.queryFeatures).toBe(true);
    const absent = channelPolicyFromJson(raw);
    expect(absent.supportFeatures).toBeUndefined();
    expect(absent.queryFeatures).toBeUndefined();
    expect(() => channelPolicyFromJson({ ...raw, supportFeatures: 'yes' })).toThrow(
      'channel: supportFeatures must be a boolean',
    );
    expect(() => channelPolicyFromJson({ ...raw, queryFeatures: 1 })).toThrow(
      'channel: queryFeatures must be a boolean',
    );
  });
});


describe('round 535 — valid fallback policy flags', () => {
  const raw = {
    weights: DEFAULT_CHANNEL_WEIGHTS,
    calibrator: { kind: 'platt', slope: 1, intercept: 0 },
    preserveModelOrder: false,
    modelOrder: 'origin',
    dropSources: [],
    goldCountPrior: 3,
  };

  it('carries dedupeFallback and rescueVerified through channelPolicyFromJson and rejects non-booleans', () => {
    const both = channelPolicyFromJson({ ...raw, dedupeFallback: true, rescueVerified: true });
    expect(both.dedupeFallback).toBe(true);
    expect(both.rescueVerified).toBe(true);
    const absent = channelPolicyFromJson(raw);
    expect(absent.dedupeFallback).toBeUndefined();
    expect(absent.rescueVerified).toBeUndefined();
    expect(() => channelPolicyFromJson({ ...raw, dedupeFallback: 'yes' })).toThrow(
      'channel: dedupeFallback must be a boolean',
    );
    expect(() => channelPolicyFromJson({ ...raw, rescueVerified: 1 })).toThrow(
      'channel: rescueVerified must be a boolean',
    );
  });

  it('records the two round-535 flags on the fitted policy only when asked', () => {
    const rows: ChannelTrainingRow[] = [];
    for (let question = 0; question < 8; question += 1) {
      rows.push({ question, features: basisOf({ xBeforeY: 1 }), hit: true });
      rows.push({ question, features: basisOf({ xBeforeY: 0 }), hit: false });
      rows.push({ question, features: basisOf({ xBeforeY: 0 }), hit: false });
    }
    const plain = fitChannelPolicy(rows, { folds: 2, iterations: 2 });
    expect(plain.dedupeFallback).toBeUndefined();
    expect(plain.rescueVerified).toBeUndefined();
    const flagged = fitChannelPolicy(rows, {
      folds: 2,
      iterations: 2,
      dedupeFallback: true,
      rescueVerified: true,
    });
    expect(flagged.dedupeFallback).toBe(true);
    expect(flagged.rescueVerified).toBe(true);
  });
});

describe('round 536 — weight objective selector', () => {
  const raw = {
    weights: DEFAULT_CHANNEL_WEIGHTS,
    calibrator: { kind: 'platt', slope: 1, intercept: 0 },
    preserveModelOrder: false,
    modelOrder: 'origin',
    dropSources: [],
    goldCountPrior: 3,
  };

  it('carries weightObjective through channelPolicyFromJson and rejects unknown values', () => {
    expect(channelPolicyFromJson(raw).weightObjective).toBeUndefined();
    for (const objective of ['pointwise', 'pairwise', 'hybrid'] as const) {
      expect(channelPolicyFromJson({ ...raw, weightObjective: objective }).weightObjective).toBe(objective);
    }
    expect(() => channelPolicyFromJson({ ...raw, weightObjective: 'listwise' })).toThrow(
      'channel: weightObjective must be one of pointwise, pairwise or hybrid',
    );
    expect(() => channelPolicyFromJson({ ...raw, weightObjective: 1 })).toThrow(
      'channel: weightObjective must be one of pointwise, pairwise or hybrid',
    );
  });

  it('fits the folds and the full model with the requested objective and records it only when not pointwise', () => {
    const rows: ChannelTrainingRow[] = [];
    for (let question = 0; question < 8; question += 1) {
      rows.push({ question, features: basisOf({ xBeforeY: 1, topQuantPlaced: 0.5 }), hit: true });
      rows.push({ question, features: basisOf({ xBeforeY: 0, topQuantPlaced: 0 }), hit: false });
      rows.push({ question, features: basisOf({ xBeforeY: 0, topQuantPlaced: 0.2 }), hit: false });
    }
    const plain = fitChannelPolicy(rows, { folds: 2, iterations: 2 });
    expect(plain.weightObjective).toBeUndefined();
    const pairwise = fitChannelPolicy(rows, { folds: 2, iterations: 2, weightObjective: 'pairwise' });
    expect(pairwise.weightObjective).toBe('pairwise');
    const hybrid = fitChannelPolicy(rows, { folds: 2, iterations: 2, weightObjective: 'hybrid' });
    expect(hybrid.weightObjective).toBe('hybrid');
    expect(pairwise.weights).not.toEqual(plain.weights);
    expect(hybrid.weights).not.toEqual(plain.weights);
  });
});
