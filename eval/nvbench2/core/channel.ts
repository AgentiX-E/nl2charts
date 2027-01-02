/**
 * Channel-level selection signal for the Generate-Verify-Select core (round 521).
 *
 * Round 520 closed `wide-pool-refit` and located the bottleneck: every candidate-side feature was
 * a source prior (`sourceAxis -1.26`, `sourceAggregate -0.71`, `sourceTransform -2.08`), so the
 * linear scorer priced a whole edit family instead of deciding whether a candidate's channels
 * agree with what the question asks. The corpus's golds are near-variant families (one channel
 * differs inside a family), the schema column order carries channel direction evidence (78.0% of
 * the dev golds with both x and y put the earlier column on x; the judge normalizes bar, line and
 * boxplot axes but not rect heat maps), and the model's own reply leaves fourth-and-later charts
 * unread while the `preserve` roster fills the three slots in reply order.
 *
 * This module computes 27 channel-level features per candidate from `(chart, schema, grounding,
 * question)` — never from a gold — and a logistic policy over them. Round 523 widens the basis
 * with nine source indicators and 128 fixed quadratic interactions (round 522 added the model
 * indicator and 24 terms); round 524 adds the `shape` source indicator for the composed pool's
 * structural edits. It is the zero-call half: `fit-gvs.ts` fits the weights inside dev
 * (out-of-fold by question) and `replay-gvs.ts` replays them on a frozen artifact. Every function
 * is pure and deterministic.
 */
import {
  CANDIDATE_SOURCES,
  CHANNELS,
  type CandidateSource,
  type ChartCandidate,
  type ChartDraft,
  type GroundingMap,
  type SchemaView,
  type Verdict,
  type VerifyCode,
} from './types.js';
import { aggregateOfSpec, encodingOf, fieldOfSpec, isRecordLike } from './signature.js';
import { normalizeText, tokensOf } from './intent.js';
import { CHART_TEMPLATE_NAMES, chartTemplateOf, type ChartTemplateName } from './template.js';
import { verifyChart } from './verify.js';
import {
  POLICY_FOLDS,
  calibrate,
  calibratorFromJson,
  chooseCalibrator,
  chooseSourceCalibrator,
  dropSourcesFromJson,
  finiteNumber,
  fitBeta,
  fitIsotonic,
  fitPlatt,
  fitWeightVectorFor,
  goldCountPriorFromJson,
  logLoss,
  sameCalibrator,
  type Calibrator,
  type FitOptions,
  type PlattCalibrator,
  type WeightObjective,
} from './policy.js';

/** The channel-level feature vocabulary, in the order the design vector packs them. */
export const CHANNEL_FEATURES = [
  'xBeforeY',
  'rectXBeforeY',
  'questionOrderAgrees',
  'xDate',
  'yDate',
  'xQuant',
  'yQuant',
  'xCat',
  'yCat',
  'xId',
  'yId',
  'bothId',
  'namedShare',
  'strongShare',
  'unmentionedShare',
  'maxMentionUsed',
  'topQuantPlaced',
  'topCatPlaced',
  'markCue',
  'aggMatch',
  'binCue',
  'groupCue',
  'filterCue',
  'literalMismatch',
  'typeViolation',
  'fieldCountNorm',
  'colorCountOnRect',
] as const;

export type ChannelFeatureName = (typeof CHANNEL_FEATURES)[number];

/** The 27 channel features of one candidate, each in [0, 1]. */
export type ChannelFeatures = Readonly<Record<ChannelFeatureName, number>>;

/** The model-authored indicator that round 522 adds after the 27 channel features. */
export const MODEL_AUTHORED_FEATURE = 'modelAuthored' as const;

/**
 * Position of the model reply the candidate descends from: `1 / (1 + originRank)`. Round 526's
 * origin-rank arm fits this single feature; every other arm leaves its weight at zero, and an old
 * policy without the key loads it at zero, so earlier policies score byte for byte.
 */
export const ORIGIN_RANK_FEATURE = 'originRankNorm' as const;

/**
 * The three verifier-warning indicators of the round-527 warn-features arm: one per soft
 * (`W_*`) verification code that a verified candidate can still carry. They are appended after
 * the origin-rank feature, default to zero so every earlier policy scores byte for byte, and are
 * only fed real values by the warn-features arm's fitting rows.
 */
export const WARN_UNGROUNDED_FEATURE = 'warnUngrounded' as const;
export const WARN_AGG_UNGROUNDED_FEATURE = 'warnAggUngrounded' as const;
export const WARN_FILTER_UNGROUNDED_FEATURE = 'warnFilterUngrounded' as const;

/** The three verifier-warning features, in design-vector order. */
export const VERIFIER_WARN_FEATURES = [
  WARN_UNGROUNDED_FEATURE,
  WARN_AGG_UNGROUNDED_FEATURE,
  WARN_FILTER_UNGROUNDED_FEATURE,
] as const;

/** One of the three verifier-warning feature names. */
export type VerifierWarnFeatureName = (typeof VERIFIER_WARN_FEATURES)[number];

/**
 * Round-528 verifier-warning interactions: each warning indicator multiplied by `modelAuthored`,
 * so the fit can weight a warning differently on an untouched model chart and on a synthesized
 * edit. They sit after the warning indicators and stay zero unless the fit row asks for them.
 */
export const WARN_UNGROUNDED_MODEL_FEATURE = 'warnUngroundedModel' as const;
export const WARN_AGG_UNGROUNDED_MODEL_FEATURE = 'warnAggUngroundedModel' as const;
export const WARN_FILTER_UNGROUNDED_MODEL_FEATURE = 'warnFilterUngroundedModel' as const;

/** The three verifier-warning interaction features, in design-vector order. */
export const VERIFIER_WARN_INTERACTION_FEATURES = [
  WARN_UNGROUNDED_MODEL_FEATURE,
  WARN_AGG_UNGROUNDED_MODEL_FEATURE,
  WARN_FILTER_UNGROUNDED_MODEL_FEATURE,
] as const;

/** One of the three verifier-warning interaction feature names. */
export type VerifierWarnInteractionFeatureName = (typeof VERIFIER_WARN_INTERACTION_FEATURES)[number];

/**
 * The 128 fixed quadratic interaction terms of the channel basis, in design-vector order: the
 * product `left * right` over the 27 channel features and `modelAuthored` (a square when
 * `left === right`). The first 24 terms are the round-522 list (same names and order, so a
 * round-522 policy loads unchanged); the remaining 104 were appended in round 523 from the
 * |standardized coefficient| ranking of the full 406-term quadratic basis on chat-dev, before
 * any test read, and are frozen here.
 */
export const CHANNEL_INTERACTIONS = [
  { name: 'topQuantPlacedSq', left: 'topQuantPlaced', right: 'topQuantPlaced' },
  { name: 'rectXBeforeY_xDate', left: 'rectXBeforeY', right: 'xDate' },
  { name: 'fieldCountNormSq', left: 'fieldCountNorm', right: 'fieldCountNorm' },
  { name: 'xQuant_yCat', left: 'xQuant', right: 'yCat' },
  { name: 'yCat_colorCountOnRect', left: 'yCat', right: 'colorCountOnRect' },
  { name: 'xCat_aggMatch', left: 'xCat', right: 'aggMatch' },
  { name: 'aggMatchSq', left: 'aggMatch', right: 'aggMatch' },
  { name: 'rectXBeforeY_aggMatch', left: 'rectXBeforeY', right: 'aggMatch' },
  { name: 'topCatPlacedSq', left: 'topCatPlaced', right: 'topCatPlaced' },
  { name: 'yCat_fieldCountNorm', left: 'yCat', right: 'fieldCountNorm' },
  { name: 'yCat_markCue', left: 'yCat', right: 'markCue' },
  { name: 'filterCueSq', left: 'filterCue', right: 'filterCue' },
  { name: 'rectXBeforeYSq', left: 'rectXBeforeY', right: 'rectXBeforeY' },
  { name: 'binCueSq', left: 'binCue', right: 'binCue' },
  { name: 'rectXBeforeY_yCat', left: 'rectXBeforeY', right: 'yCat' },
  { name: 'markCueSq', left: 'markCue', right: 'markCue' },
  { name: 'yDate_binCue', left: 'yDate', right: 'binCue' },
  { name: 'binCue_fieldCountNorm', left: 'binCue', right: 'fieldCountNorm' },
  { name: 'binCue_colorCountOnRect', left: 'binCue', right: 'colorCountOnRect' },
  { name: 'topCatPlaced_fieldCountNorm', left: 'topCatPlaced', right: 'fieldCountNorm' },
  { name: 'yCat_aggMatch', left: 'yCat', right: 'aggMatch' },
  { name: 'unmentionedShare_fieldCountNorm', left: 'unmentionedShare', right: 'fieldCountNorm' },
  { name: 'colorCountOnRectSq', left: 'colorCountOnRect', right: 'colorCountOnRect' },
  { name: 'rectXBeforeY_xQuant', left: 'rectXBeforeY', right: 'xQuant' },
  { name: 'modelAuthoredSq', left: 'modelAuthored', right: 'modelAuthored' },
  { name: 'xCat_colorCountOnRect', left: 'xCat', right: 'colorCountOnRect' },
  { name: 'markCue_fieldCountNorm', left: 'markCue', right: 'fieldCountNorm' },
  { name: 'markCue_literalMismatch', left: 'markCue', right: 'literalMismatch' },
  { name: 'questionOrderAgrees_colorCountOnRect', left: 'questionOrderAgrees', right: 'colorCountOnRect' },
  { name: 'rectXBeforeY_yQuant', left: 'rectXBeforeY', right: 'yQuant' },
  { name: 'xDate_binCue', left: 'xDate', right: 'binCue' },
  { name: 'xQuant_aggMatch', left: 'xQuant', right: 'aggMatch' },
  { name: 'xBeforeY_rectXBeforeY', left: 'xBeforeY', right: 'rectXBeforeY' },
  { name: 'yId_fieldCountNorm', left: 'yId', right: 'fieldCountNorm' },
  { name: 'rectXBeforeY_topQuantPlaced', left: 'rectXBeforeY', right: 'topQuantPlaced' },
  { name: 'markCue_aggMatch', left: 'markCue', right: 'aggMatch' },
  { name: 'yQuant_colorCountOnRect', left: 'yQuant', right: 'colorCountOnRect' },
  { name: 'yQuant_topCatPlaced', left: 'yQuant', right: 'topCatPlaced' },
  { name: 'xCat_topCatPlaced', left: 'xCat', right: 'topCatPlaced' },
  { name: 'xDate_filterCue', left: 'xDate', right: 'filterCue' },
  { name: 'xCat_yCat', left: 'xCat', right: 'yCat' },
  { name: 'fieldCountNorm_modelAuthored', left: 'fieldCountNorm', right: 'modelAuthored' },
  { name: 'bothId_colorCountOnRect', left: 'bothId', right: 'colorCountOnRect' },
  { name: 'yQuant_aggMatch', left: 'yQuant', right: 'aggMatch' },
  { name: 'xDate_colorCountOnRect', left: 'xDate', right: 'colorCountOnRect' },
  { name: 'xId_colorCountOnRect', left: 'xId', right: 'colorCountOnRect' },
  { name: 'questionOrderAgrees_filterCue', left: 'questionOrderAgrees', right: 'filterCue' },
  { name: 'rectXBeforeY_colorCountOnRect', left: 'rectXBeforeY', right: 'colorCountOnRect' },
  { name: 'xBeforeY_colorCountOnRect', left: 'xBeforeY', right: 'colorCountOnRect' },
  { name: 'xDate_yCat', left: 'xDate', right: 'yCat' },
  { name: 'rectXBeforeY_xCat', left: 'rectXBeforeY', right: 'xCat' },
  { name: 'xDate_aggMatch', left: 'xDate', right: 'aggMatch' },
  { name: 'markCue_filterCue', left: 'markCue', right: 'filterCue' },
  { name: 'groupCue_fieldCountNorm', left: 'groupCue', right: 'fieldCountNorm' },
  { name: 'xQuant_unmentionedShare', left: 'xQuant', right: 'unmentionedShare' },
  { name: 'yQuant_topQuantPlaced', left: 'yQuant', right: 'topQuantPlaced' },
  { name: 'yCat_topCatPlaced', left: 'yCat', right: 'topCatPlaced' },
  { name: 'yDate_yId', left: 'yDate', right: 'yId' },
  { name: 'maxMentionUsed_literalMismatch', left: 'maxMentionUsed', right: 'literalMismatch' },
  { name: 'xCat_binCue', left: 'xCat', right: 'binCue' },
  { name: 'rectXBeforeY_groupCue', left: 'rectXBeforeY', right: 'groupCue' },
  { name: 'xId_literalMismatch', left: 'xId', right: 'literalMismatch' },
  { name: 'yDate_xId', left: 'yDate', right: 'xId' },
  { name: 'unmentionedShare_aggMatch', left: 'unmentionedShare', right: 'aggMatch' },
  { name: 'xQuant_markCue', left: 'xQuant', right: 'markCue' },
  { name: 'bothId_aggMatch', left: 'bothId', right: 'aggMatch' },
  { name: 'rectXBeforeY_topCatPlaced', left: 'rectXBeforeY', right: 'topCatPlaced' },
  { name: 'yCat_topQuantPlaced', left: 'yCat', right: 'topQuantPlaced' },
  { name: 'literalMismatch_colorCountOnRect', left: 'literalMismatch', right: 'colorCountOnRect' },
  { name: 'rectXBeforeY_filterCue', left: 'rectXBeforeY', right: 'filterCue' },
  { name: 'maxMentionUsed_topQuantPlaced', left: 'maxMentionUsed', right: 'topQuantPlaced' },
  { name: 'xCat_groupCue', left: 'xCat', right: 'groupCue' },
  { name: 'topQuantPlaced_literalMismatch', left: 'topQuantPlaced', right: 'literalMismatch' },
  { name: 'yCat_literalMismatch', left: 'yCat', right: 'literalMismatch' },
  { name: 'rectXBeforeY_xId', left: 'rectXBeforeY', right: 'xId' },
  { name: 'yQuant_unmentionedShare', left: 'yQuant', right: 'unmentionedShare' },
  { name: 'xBeforeY_markCue', left: 'xBeforeY', right: 'markCue' },
  { name: 'xId_aggMatch', left: 'xId', right: 'aggMatch' },
  { name: 'yCat_unmentionedShare', left: 'yCat', right: 'unmentionedShare' },
  { name: 'questionOrderAgrees_aggMatch', left: 'questionOrderAgrees', right: 'aggMatch' },
  { name: 'questionOrderAgrees_bothId', left: 'questionOrderAgrees', right: 'bothId' },
  { name: 'xCat_filterCue', left: 'xCat', right: 'filterCue' },
  { name: 'xQuant_topCatPlaced', left: 'xQuant', right: 'topCatPlaced' },
  { name: 'markCue_groupCue', left: 'markCue', right: 'groupCue' },
  { name: 'topCatPlaced_aggMatch', left: 'topCatPlaced', right: 'aggMatch' },
  { name: 'questionOrderAgrees_topCatPlaced', left: 'questionOrderAgrees', right: 'topCatPlaced' },
  { name: 'yId_topQuantPlaced', left: 'yId', right: 'topQuantPlaced' },
  { name: 'questionOrderAgrees_xQuant', left: 'questionOrderAgrees', right: 'xQuant' },
  { name: 'colorCountOnRect_modelAuthored', left: 'colorCountOnRect', right: 'modelAuthored' },
  { name: 'unmentionedShare_colorCountOnRect', left: 'unmentionedShare', right: 'colorCountOnRect' },
  { name: 'binCue_modelAuthored', left: 'binCue', right: 'modelAuthored' },
  { name: 'unmentionedShare_binCue', left: 'unmentionedShare', right: 'binCue' },
  { name: 'yQuant_modelAuthored', left: 'yQuant', right: 'modelAuthored' },
  { name: 'xCat_literalMismatch', left: 'xCat', right: 'literalMismatch' },
  { name: 'unmentionedShare_maxMentionUsed', left: 'unmentionedShare', right: 'maxMentionUsed' },
  { name: 'aggMatch_groupCue', left: 'aggMatch', right: 'groupCue' },
  { name: 'yQuant_filterCue', left: 'yQuant', right: 'filterCue' },
  { name: 'yQuant_fieldCountNorm', left: 'yQuant', right: 'fieldCountNorm' },
  { name: 'rectXBeforeY_literalMismatch', left: 'rectXBeforeY', right: 'literalMismatch' },
  { name: 'rectXBeforeY_maxMentionUsed', left: 'rectXBeforeY', right: 'maxMentionUsed' },
  { name: 'topQuantPlaced_aggMatch', left: 'topQuantPlaced', right: 'aggMatch' },
  { name: 'topQuantPlaced_topCatPlaced', left: 'topQuantPlaced', right: 'topCatPlaced' },
  { name: 'xId_binCue', left: 'xId', right: 'binCue' },
  { name: 'strongShare_literalMismatch', left: 'strongShare', right: 'literalMismatch' },
  { name: 'namedShare_literalMismatch', left: 'namedShare', right: 'literalMismatch' },
  { name: 'xQuant_colorCountOnRect', left: 'xQuant', right: 'colorCountOnRect' },
  { name: 'groupCue_filterCue', left: 'groupCue', right: 'filterCue' },
  { name: 'maxMentionUsed_fieldCountNorm', left: 'maxMentionUsed', right: 'fieldCountNorm' },
  { name: 'xBeforeYSq', left: 'xBeforeY', right: 'xBeforeY' },
  { name: 'xDate_yId', left: 'xDate', right: 'yId' },
  { name: 'questionOrderAgrees_topQuantPlaced', left: 'questionOrderAgrees', right: 'topQuantPlaced' },
  { name: 'unmentionedShare_markCue', left: 'unmentionedShare', right: 'markCue' },
  { name: 'bothId_filterCue', left: 'bothId', right: 'filterCue' },
  { name: 'topQuantPlaced_markCue', left: 'topQuantPlaced', right: 'markCue' },
  { name: 'topCatPlaced_markCue', left: 'topCatPlaced', right: 'markCue' },
  { name: 'questionOrderAgrees_unmentionedShare', left: 'questionOrderAgrees', right: 'unmentionedShare' },
  { name: 'bothId_groupCue', left: 'bothId', right: 'groupCue' },
  { name: 'xBeforeY_yId', left: 'xBeforeY', right: 'yId' },
  { name: 'xDate_fieldCountNorm', left: 'xDate', right: 'fieldCountNorm' },
  { name: 'markCue_modelAuthored', left: 'markCue', right: 'modelAuthored' },
  { name: 'bothId_binCue', left: 'bothId', right: 'binCue' },
  { name: 'literalMismatchSq', left: 'literalMismatch', right: 'literalMismatch' },
  { name: 'questionOrderAgrees_literalMismatch', left: 'questionOrderAgrees', right: 'literalMismatch' },
  { name: 'xBeforeY_yCat', left: 'xBeforeY', right: 'yCat' },
  { name: 'groupCue_colorCountOnRect', left: 'groupCue', right: 'colorCountOnRect' },
  { name: 'bothId_markCue', left: 'bothId', right: 'markCue' },
  { name: 'yId_groupCue', left: 'yId', right: 'groupCue' },
  { name: 'rectXBeforeY_yDate', left: 'rectXBeforeY', right: 'yDate' },
] as const satisfies readonly {
  readonly name: string;
  readonly left: ChannelFeatureName | typeof MODEL_AUTHORED_FEATURE;
  readonly right: ChannelFeatureName | typeof MODEL_AUTHORED_FEATURE;
}[];

/** One of the 24 round-522 channel interaction names. */
export type ChannelInteractionName = (typeof CHANNEL_INTERACTIONS)[number]['name'];


/**
 * The 10 source indicators of rounds 523-524, one per non-model candidate source. The model source
 * is carried by `modelAuthored`, so a model candidate has all ten indicators at 0.
 */
export const CHANNEL_SOURCE_INDICATORS = [
  { name: 'sourceAddChannel', source: 'add-channel' },
  { name: 'sourceReplace', source: 'replace' },
  { name: 'sourceSwap', source: 'swap' },
  { name: 'sourceMirror', source: 'mirror' },
  { name: 'sourceAggregate', source: 'aggregate' },
  { name: 'sourceTransform', source: 'transform' },
  { name: 'sourceFilter', source: 'filter' },
  { name: 'sourceCoerce', source: 'coerce' },
  { name: 'sourceAxis', source: 'axis' },
  { name: 'sourceShape', source: 'shape' },
] as const satisfies readonly {
  readonly name: string;
  readonly source: CandidateSource;
}[];

/** One of the 10 channel source indicator names. */
export type ChannelSourceFeatureName = (typeof CHANNEL_SOURCE_INDICATORS)[number]['name'];

/**
 * The 21 round-534 support features: the evidence the 27 round-521 channel features have no
 * column for. Round-533 readback left 143 oracle-hit questions whose best gold ranked below the
 * top three while the pool held it: the target's aggregate state (a raw `y` against a count or a
 * sum), its size channel, the mention score of each channel's own field, the filter's literals
 * against the question's words, the mark named by a phrase such as "heat map", and the share of
 * the question's mention mass a candidate covers were all invisible to the linear basis. Each
 * feature lies in [0, 1] and is computed from the candidate, its schema view, the grounding map
 * and the question — never from a gold.
 */
export const SUPPORT_FEATURES = [
  'yRaw',
  'yCount',
  'ySum',
  'yMean',
  'thetaRaw',
  'thetaCount',
  'thetaSum',
  'thetaMean',
  'sizePresent',
  'sizeMention',
  'xMention',
  'yMention',
  'thetaMention',
  'colorMention',
  'hasFilter',
  'filterLiteralSupport',
  'filterFieldMention',
  'markPhrase',
  'rawWhenNoAggCue',
  'coveredMass',
  'missesStrongest',
] as const;

export type SupportFeatureName = (typeof SUPPORT_FEATURES)[number];

/** The 21 support features of one candidate, each in [0, 1]. */
export type SupportFeatures = Readonly<Record<SupportFeatureName, number>>;

/** The basis features the query-relative block standardizes inside one question's cohort. */
export const QUERY_SOURCE_NAMES = [...CHANNEL_FEATURES, ...SUPPORT_FEATURES] as const;

export type QuerySourceName = (typeof QUERY_SOURCE_NAMES)[number];

/**
 * The 48 round-534 query-relative features: one per channel feature and one per support feature,
 * standardized within the question's verified cohort (`(value - mean) / sd`). A pointwise linear
 * score sees every candidate in absolute terms only; standardizing inside the question lets the
 * same weight express "this candidate is above its pool" rather than "this value is high", which
 * is the query-level normalization learning-to-rank uses for candidate reranking.
 */
export type QueryFeatureName = `query_${QuerySourceName}`;

export type QueryFeatures = Readonly<Record<QueryFeatureName, number>>;

/** The query-relative feature names in basis order. */
export const QUERY_RELATIVE_FEATURES: readonly QueryFeatureName[] = QUERY_SOURCE_NAMES.map(
  (name) => `query_${name}` as QueryFeatureName,
);

/** The round-534 feature options a fit row or a replay can ask for; absent leaves both blocks zero. */
export interface CandidateFeatureOptions {
  readonly support?: boolean;
  readonly query?: boolean;
}

/** The per-candidate extras of the round-534 blocks. */
export interface CandidateFeatureBlocks {
  readonly support: SupportFeatures;
  readonly query: QueryFeatures;
}

/** The 242-feature linear basis: 27 channel features, the model indicator, 10 source indicators, 128 interactions, the origin-rank feature, the three verifier-warning indicators and their three model interactions, the 21 support features and the 48 query-relative features. */
export const CHANNEL_BASIS_FEATURES = [
  ...CHANNEL_FEATURES,
  MODEL_AUTHORED_FEATURE,
  ...CHANNEL_SOURCE_INDICATORS.map((entry) => entry.name),
  ...CHANNEL_INTERACTIONS.map((term) => term.name),
  ORIGIN_RANK_FEATURE,
  ...VERIFIER_WARN_FEATURES,
  ...VERIFIER_WARN_INTERACTION_FEATURES,
  ...SUPPORT_FEATURES,
  ...QUERY_RELATIVE_FEATURES,
] as const;

export type ChannelBasisFeatureName = (typeof CHANNEL_BASIS_FEATURES)[number];

/** The full feature basis of one candidate: 27 channel features, the model indicator, 10 source indicators, 128 products, the origin-rank feature, the three verifier-warning indicators and their three model interactions, the 21 support features and the 48 query-relative features. */
export type ChannelBasis = Readonly<Record<ChannelBasisFeatureName, number>>;

/** Logistic weights over `ChannelBasis`; fitted inside dev, frozen before any test read. */
export interface ChannelWeights extends ChannelBasis {
  readonly bias: number;
}

/** Starting weights: zero, so an unfitted channel score is the neutral 0.5 logit. */
export const DEFAULT_CHANNEL_WEIGHTS: ChannelWeights = {
  bias: 0,
  xBeforeY: 0,
  rectXBeforeY: 0,
  questionOrderAgrees: 0,
  xDate: 0,
  yDate: 0,
  xQuant: 0,
  yQuant: 0,
  xCat: 0,
  yCat: 0,
  xId: 0,
  yId: 0,
  bothId: 0,
  namedShare: 0,
  strongShare: 0,
  unmentionedShare: 0,
  maxMentionUsed: 0,
  topQuantPlaced: 0,
  topCatPlaced: 0,
  markCue: 0,
  aggMatch: 0,
  binCue: 0,
  groupCue: 0,
  filterCue: 0,
  literalMismatch: 0,
  typeViolation: 0,
  fieldCountNorm: 0,
  colorCountOnRect: 0,
  modelAuthored: 0,
  sourceAddChannel: 0,
  sourceReplace: 0,
  sourceSwap: 0,
  sourceMirror: 0,
  sourceAggregate: 0,
  sourceTransform: 0,
  sourceFilter: 0,
  sourceCoerce: 0,
  sourceAxis: 0,
  sourceShape: 0,
  topQuantPlacedSq: 0,
  rectXBeforeY_xDate: 0,
  fieldCountNormSq: 0,
  xQuant_yCat: 0,
  yCat_colorCountOnRect: 0,
  xCat_aggMatch: 0,
  aggMatchSq: 0,
  rectXBeforeY_aggMatch: 0,
  topCatPlacedSq: 0,
  yCat_fieldCountNorm: 0,
  yCat_markCue: 0,
  filterCueSq: 0,
  rectXBeforeYSq: 0,
  binCueSq: 0,
  rectXBeforeY_yCat: 0,
  markCueSq: 0,
  yDate_binCue: 0,
  binCue_fieldCountNorm: 0,
  binCue_colorCountOnRect: 0,
  topCatPlaced_fieldCountNorm: 0,
  yCat_aggMatch: 0,
  unmentionedShare_fieldCountNorm: 0,
  colorCountOnRectSq: 0,
  rectXBeforeY_xQuant: 0,
  modelAuthoredSq: 0,
  xCat_colorCountOnRect: 0,
  markCue_fieldCountNorm: 0,
  markCue_literalMismatch: 0,
  questionOrderAgrees_colorCountOnRect: 0,
  rectXBeforeY_yQuant: 0,
  xDate_binCue: 0,
  xQuant_aggMatch: 0,
  xBeforeY_rectXBeforeY: 0,
  yId_fieldCountNorm: 0,
  rectXBeforeY_topQuantPlaced: 0,
  markCue_aggMatch: 0,
  yQuant_colorCountOnRect: 0,
  yQuant_topCatPlaced: 0,
  xCat_topCatPlaced: 0,
  xDate_filterCue: 0,
  xCat_yCat: 0,
  fieldCountNorm_modelAuthored: 0,
  bothId_colorCountOnRect: 0,
  yQuant_aggMatch: 0,
  xDate_colorCountOnRect: 0,
  xId_colorCountOnRect: 0,
  questionOrderAgrees_filterCue: 0,
  rectXBeforeY_colorCountOnRect: 0,
  xBeforeY_colorCountOnRect: 0,
  xDate_yCat: 0,
  rectXBeforeY_xCat: 0,
  xDate_aggMatch: 0,
  markCue_filterCue: 0,
  groupCue_fieldCountNorm: 0,
  xQuant_unmentionedShare: 0,
  yQuant_topQuantPlaced: 0,
  yCat_topCatPlaced: 0,
  yDate_yId: 0,
  maxMentionUsed_literalMismatch: 0,
  xCat_binCue: 0,
  rectXBeforeY_groupCue: 0,
  xId_literalMismatch: 0,
  yDate_xId: 0,
  unmentionedShare_aggMatch: 0,
  xQuant_markCue: 0,
  bothId_aggMatch: 0,
  rectXBeforeY_topCatPlaced: 0,
  yCat_topQuantPlaced: 0,
  literalMismatch_colorCountOnRect: 0,
  rectXBeforeY_filterCue: 0,
  maxMentionUsed_topQuantPlaced: 0,
  xCat_groupCue: 0,
  topQuantPlaced_literalMismatch: 0,
  yCat_literalMismatch: 0,
  rectXBeforeY_xId: 0,
  yQuant_unmentionedShare: 0,
  xBeforeY_markCue: 0,
  xId_aggMatch: 0,
  yCat_unmentionedShare: 0,
  questionOrderAgrees_aggMatch: 0,
  questionOrderAgrees_bothId: 0,
  xCat_filterCue: 0,
  xQuant_topCatPlaced: 0,
  markCue_groupCue: 0,
  topCatPlaced_aggMatch: 0,
  questionOrderAgrees_topCatPlaced: 0,
  yId_topQuantPlaced: 0,
  questionOrderAgrees_xQuant: 0,
  colorCountOnRect_modelAuthored: 0,
  unmentionedShare_colorCountOnRect: 0,
  binCue_modelAuthored: 0,
  unmentionedShare_binCue: 0,
  yQuant_modelAuthored: 0,
  xCat_literalMismatch: 0,
  unmentionedShare_maxMentionUsed: 0,
  aggMatch_groupCue: 0,
  yQuant_filterCue: 0,
  yQuant_fieldCountNorm: 0,
  rectXBeforeY_literalMismatch: 0,
  rectXBeforeY_maxMentionUsed: 0,
  topQuantPlaced_aggMatch: 0,
  topQuantPlaced_topCatPlaced: 0,
  xId_binCue: 0,
  strongShare_literalMismatch: 0,
  namedShare_literalMismatch: 0,
  xQuant_colorCountOnRect: 0,
  groupCue_filterCue: 0,
  maxMentionUsed_fieldCountNorm: 0,
  xBeforeYSq: 0,
  xDate_yId: 0,
  questionOrderAgrees_topQuantPlaced: 0,
  unmentionedShare_markCue: 0,
  bothId_filterCue: 0,
  topQuantPlaced_markCue: 0,
  topCatPlaced_markCue: 0,
  questionOrderAgrees_unmentionedShare: 0,
  bothId_groupCue: 0,
  xBeforeY_yId: 0,
  xDate_fieldCountNorm: 0,
  markCue_modelAuthored: 0,
  bothId_binCue: 0,
  literalMismatchSq: 0,
  questionOrderAgrees_literalMismatch: 0,
  xBeforeY_yCat: 0,
  groupCue_colorCountOnRect: 0,
  bothId_markCue: 0,
  yId_groupCue: 0,
  rectXBeforeY_yDate: 0,
  originRankNorm: 0,
  warnUngrounded: 0,
  warnAggUngrounded: 0,
  warnFilterUngrounded: 0,
  warnUngroundedModel: 0,
  warnAggUngroundedModel: 0,
  warnFilterUngroundedModel: 0,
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
  filterLiteralSupport: 0,
  filterFieldMention: 0,
  markPhrase: 0,
  rawWhenNoAggCue: 0,
  coveredMass: 0,
  missesStrongest: 0,
  query_xBeforeY: 0,
  query_rectXBeforeY: 0,
  query_questionOrderAgrees: 0,
  query_xDate: 0,
  query_yDate: 0,
  query_xQuant: 0,
  query_yQuant: 0,
  query_xCat: 0,
  query_yCat: 0,
  query_xId: 0,
  query_yId: 0,
  query_bothId: 0,
  query_namedShare: 0,
  query_strongShare: 0,
  query_unmentionedShare: 0,
  query_maxMentionUsed: 0,
  query_topQuantPlaced: 0,
  query_topCatPlaced: 0,
  query_markCue: 0,
  query_aggMatch: 0,
  query_binCue: 0,
  query_groupCue: 0,
  query_filterCue: 0,
  query_literalMismatch: 0,
  query_typeViolation: 0,
  query_fieldCountNorm: 0,
  query_colorCountOnRect: 0,
  query_yRaw: 0,
  query_yCount: 0,
  query_ySum: 0,
  query_yMean: 0,
  query_thetaRaw: 0,
  query_thetaCount: 0,
  query_thetaSum: 0,
  query_thetaMean: 0,
  query_sizePresent: 0,
  query_sizeMention: 0,
  query_xMention: 0,
  query_yMention: 0,
  query_thetaMention: 0,
  query_colorMention: 0,
  query_hasFilter: 0,
  query_filterLiteralSupport: 0,
  query_filterFieldMention: 0,
  query_markPhrase: 0,
  query_rawWhenNoAggCue: 0,
  query_coveredMass: 0,
  query_missesStrongest: 0,
};

/** One encoded channel of a draft, flattened for feature extraction. */
interface EncodedChannel {
  readonly channel: (typeof CHANNELS)[number];
  readonly spec: Record<string, unknown> | undefined;
  readonly field: string | undefined;
  readonly aggregate: string | undefined;
}

/** The encoded channels of a draft, in `CHANNELS` order; a bare string spec is kept. */
function encodedChannelsOf(chart: ChartDraft): EncodedChannel[] {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return [];
  const out: EncodedChannel[] = [];
  for (const channel of CHANNELS) {
    const raw = encoding[channel];
    if (typeof raw !== 'string' && !isRecordLike(raw)) continue;
    out.push({
      channel,
      spec: isRecordLike(raw) ? raw : undefined,
      field: fieldOfSpec(raw),
      aggregate: aggregateOfSpec(raw),
    });
  }
  return out;
}

/** The filter objects of a draft's transform list, ignoring non-record entries. */
function filterObjectsOf(chart: ChartDraft): Record<string, unknown>[] {
  const transform = chart['transform'];
  if (!Array.isArray(transform)) return [];
  const out: Record<string, unknown>[] = [];
  for (const entry of transform) {
    if (!isRecordLike(entry)) continue;
    const filter = entry['filter'];
    if (isRecordLike(filter)) out.push(filter);
  }
  return out;
}

/** The mark phrases of the round-534 support block: each mark named in the question's words. */
const MARK_PHRASES: Readonly<Record<string, RegExp>> = {
  bar: /\bbars?\b/,
  line: /\blines?\b|\btrends?\b/,
  point: /\bscatter\b|\bbubbles?\b|\bpoints?\b/,
  rect: /\bheat\s?maps?\b/,
  arc: /\bpie\b|\barc\b|\bdonuts?\b|\bdoughnuts?\b/,
  boxplot: /\bbox\s?plots?\b/,
};

/** The keys of a filter object whose values are literals the question can support. */
const FILTER_LITERAL_KEYS = ['oneOf', 'range', 'gte', 'gt', 'lte', 'lt', 'eq'] as const;

/** Every literal of one filter object, flattened. */
function filterLiteralsOf(filter: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  for (const key of FILTER_LITERAL_KEYS) {
    const value = filter[key];
    if (Array.isArray(value)) out.push(...value);
    else if (value !== undefined) out.push(value);
  }
  return out;
}

/** Whether one filter literal appears in the question: a number as a token, a string as a phrase. */
function literalSupported(literal: unknown, normalizedQuestion: string, tokens: ReadonlySet<string>): boolean {
  if (typeof literal === 'number') return tokens.has(String(literal));
  if (typeof literal !== 'string') return false;
  const normalized = normalizeText(literal);
  return normalized.length > 0 && normalizedQuestion.includes(` ${normalized} `);
}

/** The zero support block, so an arm without the round-534 blocks fills the basis with zeros. */
const ZERO_SUPPORT: SupportFeatures = Object.fromEntries(
  SUPPORT_FEATURES.map((name) => [name, 0]),
) as unknown as SupportFeatures;

/** The zero query-relative block. */
const ZERO_QUERY: QueryFeatures = Object.fromEntries(
  QUERY_RELATIVE_FEATURES.map((name) => [name, 0]),
) as unknown as QueryFeatures;

/**
 * The 21 support features of one candidate (round 534): the aggregate state of `y` and `theta`
 * (raw, count, sum, mean), whether a size channel is present and how strongly its field is
 * mentioned, the mention score of each channel's own field, the filter count and the share of
 * its literals the question states, the mean mention score of the filter fields, whether the
 * question names the candidate's mark by phrase, whether a raw target appears where the question
 * names no aggregate, the share of the question's mention mass the candidate covers, and whether
 * it leaves the strongest mentioned field unused.
 */
export function supportFeaturesOf(
  candidate: ChartCandidate,
  grounding: GroundingMap,
  question: string,
): SupportFeatures {
  const encoding = encodingOf(candidate.chart) ?? {};
  const normalized = ` ${normalizeText(question)} `;
  const tokens = new Set(tokensOf(question));
  const mentionOf = (channel: string): number => {
    const field = fieldOfSpec(encoding[channel]);
    return field === undefined ? 0 : (grounding.byField.get(field)?.[0]?.score ?? 0);
  };
  const ySpec = encoding['y'];
  const thetaSpec = encoding['theta'];
  const yAggregate = aggregateOfSpec(ySpec);
  const thetaAggregate = aggregateOfSpec(thetaSpec);
  const yRaw = ySpec !== undefined && yAggregate === undefined ? 1 : 0;
  const thetaRaw = thetaSpec !== undefined && thetaAggregate === undefined ? 1 : 0;
  const filters = filterObjectsOf(candidate.chart);
  let literals = 0;
  let supported = 0;
  let filterFieldMention = 0;
  for (const filter of filters) {
    for (const literal of filterLiteralsOf(filter)) {
      literals += 1;
      if (literalSupported(literal, normalized, tokens)) supported += 1;
    }
    const field = filter['field'];
    if (typeof field === 'string') filterFieldMention += grounding.byField.get(field)?.[0]?.score ?? 0;
  }
  if (filters.length > 0) filterFieldMention /= filters.length;
  const used = new Set<string>();
  for (const channel of CHANNELS) {
    const field = fieldOfSpec(encoding[channel]);
    if (field !== undefined) used.add(field);
  }
  let usedMass = 0;
  for (const field of used) usedMass += grounding.byField.get(field)?.[0]?.score ?? 0;
  let totalMass = 0;
  for (const mention of grounding.mentions) totalMass += mention.score;
  const strongest = grounding.mentions[0];
  const mark = candidate.chart['mark'];
  const markPattern = typeof mark === 'string' ? MARK_PHRASES[mark] : undefined;
  return {
    yRaw,
    yCount: yAggregate === 'count' ? 1 : 0,
    ySum: yAggregate === 'sum' ? 1 : 0,
    yMean: yAggregate === 'mean' ? 1 : 0,
    thetaRaw,
    thetaCount: thetaAggregate === 'count' ? 1 : 0,
    thetaSum: thetaAggregate === 'sum' ? 1 : 0,
    thetaMean: thetaAggregate === 'mean' ? 1 : 0,
    sizePresent: encoding['size'] !== undefined ? 1 : 0,
    sizeMention: mentionOf('size'),
    xMention: mentionOf('x'),
    yMention: mentionOf('y'),
    thetaMention: mentionOf('theta'),
    colorMention: mentionOf('color'),
    hasFilter: filters.length > 0 ? 1 : 0,
    filterLiteralSupport: literals === 0 ? 0.5 : supported / literals,
    filterFieldMention,
    markPhrase: markPattern !== undefined && markPattern.test(normalized) ? 1 : 0,
    rawWhenNoAggCue: grounding.cues.aggregates.length === 0 && (yRaw === 1 || thetaRaw === 1) ? 1 : 0,
    coveredMass: totalMass === 0 ? 0 : usedMass / totalMass,
    missesStrongest: strongest !== undefined && strongest.score >= 0.8 && !used.has(strongest.field) ? 1 : 0,
  };
}

/** One candidate with the channel features and verdict the query-relative block standardizes over. */
export interface ChannelExtraEntry {
  readonly candidate: ChartCandidate;
  readonly verdict: Verdict;
  readonly features: ChannelFeatures;
}

/** The raw value of one query source name on one candidate. */
function queryValueOf(entry: ChannelExtraEntry, support: SupportFeatures, name: QuerySourceName): number {
  if ((SUPPORT_FEATURES as readonly string[]).includes(name)) return support[name as SupportFeatureName];
  return entry.features[name as ChannelFeatureName];
}

/**
 * The per-candidate support and query-relative blocks (round 534).
 *
 * `support` fills the 21 support features when asked. `query` standardizes the 27 channel and 21
 * support values inside the question's verified cohort (`(value - mean) / sd`, zero when the
 * cohort does not vary), so the same weight can express a within-question ranking rather than an
 * absolute level. Both flags absent yields zero blocks so every earlier policy scores unchanged.
 */
export function channelExtrasOf(
  entries: readonly ChannelExtraEntry[],
  grounding: GroundingMap,
  question: string,
  options: CandidateFeatureOptions = {},
): CandidateFeatureBlocks[] {
  const needSupport = options.support === true || options.query === true;
  const supports = entries.map((entry) =>
    (needSupport ? supportFeaturesOf(entry.candidate, grounding, question) : ZERO_SUPPORT));
  if (options.query !== true) return supports.map((support) => ({ support, query: ZERO_QUERY }));
  const cohort = entries
    .map((entry, index) => (entry.verdict.ok ? index : -1))
    .filter((index) => index >= 0);
  const mean = new Map<string, number>();
  const deviation = new Map<string, number>();
  for (const name of QUERY_SOURCE_NAMES) {
    let total = 0;
    for (const index of cohort) {
      total += queryValueOf(entries[index] as ChannelExtraEntry, supports[index] as SupportFeatures, name);
    }
    const average = cohort.length === 0 ? 0 : total / cohort.length;
    let squares = 0;
    for (const index of cohort) {
      const value = queryValueOf(entries[index] as ChannelExtraEntry, supports[index] as SupportFeatures, name);
      squares += (value - average) * (value - average);
    }
    mean.set(name, average);
    deviation.set(name, cohort.length === 0 ? 0 : Math.sqrt(squares / cohort.length));
  }
  return entries.map((entry, index) => {
    const support = supports[index] as SupportFeatures;
    const query = {} as Record<QueryFeatureName, number>;
    for (const name of QUERY_SOURCE_NAMES) {
      const value = queryValueOf(entry, support, name);
      const spread = deviation.get(name) as number;
      query[`query_${name}`] = spread > 0 ? (value - (mean.get(name) as number)) / spread : 0;
    }
    return { support, query };
  });
}

/** Column names that name a date/time dimension even when the schema type is not temporal. */
const DATE_LIKE = /date|time|year|month|day/i;

/** Column names that read as an identifier: snake_case `_id` or camelCase `Id`. */
const ID_LIKE = /(?:^|_)id$|Id$/;

/** A numeric string literal inside a filter: the coerce family's target. */
const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?$/;

/** The channel-level features of one candidate, from its chart, schema, grounding and question. */
export function channelFeaturesOf(
  candidate: ChartCandidate,
  schema: SchemaView,
  grounding: GroundingMap,
  question: string,
): ChannelFeatures {
  const chart = candidate.chart;
  const entries = encodedChannelsOf(chart);
  const fielded = entries.filter((entry) => entry.field !== undefined);
  const used = new Set<string>();
  for (const entry of fielded) used.add(entry.field as string);

  const mentionScoreOf = (field: string): number => grounding.byField.get(field)?.[0]?.score ?? 0;
  const shareOf = (predicate: (score: number) => boolean): number => {
    if (fielded.length === 0) return 0;
    let count = 0;
    for (const entry of fielded) {
      if (predicate(mentionScoreOf(entry.field as string))) count += 1;
    }
    return count / fielded.length;
  };
  const namedShare = shareOf((score) => score >= 0.5);
  const strongShare = shareOf((score) => score >= 0.8);
  const unmentionedShare = shareOf((score) => score === 0);

  const mentions = grounding.mentions;
  const top = mentions[0];
  const maxMentionUsed = top !== undefined && used.has(top.field) ? 1 : 0;

  const types = schema.types;
  const typeOf = (field: string | undefined): string | undefined => (field === undefined ? undefined : types[field]);
  const xEntry = entries.find((entry) => entry.channel === 'x');
  const yEntry = entries.find((entry) => entry.channel === 'y');
  const xField = xEntry?.field;
  const yField = yEntry?.field;
  const columns = schema.columns;
  const xIndex = xField === undefined ? -1 : columns.indexOf(xField);
  const yIndex = yField === undefined ? -1 : columns.indexOf(yField);
  const comparable = xIndex >= 0 && yIndex >= 0;
  const xBeforeY = comparable ? (xIndex < yIndex ? 1 : 0) : 0.5;
  const rectXBeforeY = chart['mark'] === 'rect' && comparable ? (xIndex < yIndex ? 1 : 0) : 0.5;

  const normalizedQuestion = normalizeText(question);
  const questionPosition = (field: string | undefined): number =>
    field === undefined ? -1 : normalizedQuestion.indexOf(normalizeText(field));
  const xPosition = questionPosition(xField);
  const yPosition = questionPosition(yField);
  const questionOrderAgrees = xPosition >= 0 && yPosition >= 0 ? (xPosition < yPosition ? 1 : 0) : 0.5;

  const dateOf = (field: string | undefined): number =>
    field !== undefined && (typeOf(field) === 'temporal' || DATE_LIKE.test(field)) ? 1 : 0;
  const xDate = dateOf(xField);
  const yDate = dateOf(yField);
  const idOf = (field: string | undefined): number => (field !== undefined && ID_LIKE.test(field) ? 1 : 0);
  const xId = idOf(xField);
  const yId = idOf(yField);
  const bothId = xId === 1 && yId === 1 ? 1 : 0;
  const xType = typeOf(xField);
  const yType = typeOf(yField);
  const xQuant = xType === 'quantitative' ? 1 : 0;
  const yQuant = yType === 'quantitative' ? 1 : 0;
  const xCat = xType === 'category' ? 1 : 0;
  const yCat = yType === 'category' ? 1 : 0;

  const topQuant = mentions.find((mention) => typeOf(mention.field) === 'quantitative');
  const topCat = mentions.find((mention) => typeOf(mention.field) === 'category');
  const topQuantPlaced = topQuant === undefined
    ? 0.5
    : (yEntry !== undefined && (yEntry.field === topQuant.field || yEntry.aggregate === 'count') ? 1 : 0);
  const topCatPlaced = topCat === undefined
    ? 0.5
    : (entries.some((entry) => (entry.channel === 'x' || entry.channel === 'color')
      && entry.field === topCat.field) ? 1 : 0);

  const cues = grounding.cues;
  const mark = chart['mark'];
  const markCue = cues.marks.length === 0
    ? 0.5
    : (typeof mark === 'string' && (cues.marks as readonly string[]).includes(mark) ? 1 : 0);
  const aggregates: string[] = [];
  for (const entry of entries) {
    if (entry.aggregate !== undefined) aggregates.push(entry.aggregate);
  }
  const aggMatch = cues.aggregates.length === 0
    ? 0.5
    : (aggregates.some((aggregate) => (cues.aggregates as readonly string[]).includes(aggregate)) ? 1 : 0);
  const xBinned = xEntry?.spec !== undefined && xEntry.spec['bin'] !== undefined;
  const binCue = cues.bin ? (xBinned ? 1 : 0) : (xBinned ? 0 : 0.5);
  const groupCue = cues.groupBy && used.size >= 2 ? 1 : 0;

  const filters = filterObjectsOf(chart);
  const filterCue = cues.filters.length === 0 ? (filters.length > 0 ? 0 : 0.5) : (filters.length > 0 ? 1 : 0);
  let stringNumbers = 0;
  let numbers = 0;
  for (const filter of filters) {
    const oneOf = filter['oneOf'];
    if (!Array.isArray(oneOf)) continue;
    for (const literal of oneOf) {
      if (typeof literal === 'number') numbers += 1;
      else if (typeof literal === 'string' && NUMERIC_TEXT.test(literal)) stringNumbers += 1;
    }
  }
  const literalMismatch = stringNumbers > 0 && numbers === 0 ? 1 : 0;

  let violations = 0;
  for (const entry of entries) {
    if (entry.field === undefined) continue;
    const type = typeOf(entry.field);
    if (type === undefined) continue;
    if ((entry.channel === 'theta' || entry.channel === 'size') && type !== 'quantitative') violations += 1;
    else if (entry.channel === 'color' && type !== 'category') violations += 1;
  }
  for (const entry of entries) {
    if (entry.channel === 'x' && entry.aggregate !== undefined) violations += 1;
  }
  const typeViolation = entries.length === 0 ? 0 : violations / entries.length;

  const fieldCountNorm = Math.min(1, fielded.length / 3);
  const colorEntry = entries.find((entry) => entry.channel === 'color');
  const colorCountOnRect = mark === 'rect' && colorEntry !== undefined && colorEntry.aggregate === 'count' ? 1 : 0;

  return {
    xBeforeY,
    rectXBeforeY,
    questionOrderAgrees,
    xDate,
    yDate,
    xQuant,
    yQuant,
    xCat,
    yCat,
    xId,
    yId,
    bothId,
    namedShare,
    strongShare,
    unmentionedShare,
    maxMentionUsed,
    topQuantPlaced,
    topCatPlaced,
    markCue,
    aggMatch,
    binCue,
    groupCue,
    filterCue,
    literalMismatch,
    typeViolation,
    fieldCountNorm,
    colorCountOnRect,
  };
}

/**
 * Expand the 27 channel features into the 242-feature basis: the supplied `modelAuthored`
 * indicator, the ten source indicators (only the supplied `source` indicator is 1), the
 * 128 fixed interaction products, the origin-rank position, the three verifier-warning
 * indicators (`warnCodes` absent leaves them zero), the three warning-by-model interactions
 * (`warnInteractions` false leaves them zero, so a fit row can carry warnings without them),
 * the 21 support features (`support` absent leaves them zero) and the 48 query-relative
 * features (`query` absent leaves them zero).
 */
export function channelBasisOf(
  features: ChannelFeatures,
  modelAuthored: number,
  source?: CandidateSource,
  originRank?: number,
  warnCodes?: readonly VerifyCode[],
  warnInteractions = false,
  support?: SupportFeatures,
  query?: QueryFeatures,
): ChannelBasis {
  const out: Record<string, number> = { ...features, modelAuthored };
  for (const indicator of CHANNEL_SOURCE_INDICATORS) out[indicator.name] = source === indicator.source ? 1 : 0;
  for (const term of CHANNEL_INTERACTIONS) out[term.name] = (out[term.left] as number) * (out[term.right] as number);
  out[ORIGIN_RANK_FEATURE] = originRank === undefined ? 0 : 1 / (1 + originRank);
  const ungrounded = warnCodes?.includes('W_UNGROUNDED') === true ? 1 : 0;
  const aggUngrounded = warnCodes?.includes('W_AGG_UNGROUNDED') === true ? 1 : 0;
  const filterUngrounded = warnCodes?.includes('W_FILTER_UNGROUNDED') === true ? 1 : 0;
  out[WARN_UNGROUNDED_FEATURE] = ungrounded;
  out[WARN_AGG_UNGROUNDED_FEATURE] = aggUngrounded;
  out[WARN_FILTER_UNGROUNDED_FEATURE] = filterUngrounded;
  const model = modelAuthored === 1 ? 1 : 0;
  out[WARN_UNGROUNDED_MODEL_FEATURE] = warnInteractions ? ungrounded * model : 0;
  out[WARN_AGG_UNGROUNDED_MODEL_FEATURE] = warnInteractions ? aggUngrounded * model : 0;
  out[WARN_FILTER_UNGROUNDED_MODEL_FEATURE] = warnInteractions ? filterUngrounded * model : 0;
  for (const name of SUPPORT_FEATURES) out[name] = support === undefined ? 0 : (support[name] as number);
  for (const name of QUERY_RELATIVE_FEATURES) out[name] = query === undefined ? 0 : (query[name] as number);
  return out as unknown as ChannelBasis;
}
/** The design vector of a basis record: bias first, then the 241 basis features in `CHANNEL_BASIS_FEATURES` order. */
export function channelDesignOf(features: ChannelBasis): number[] {
  return [1, ...CHANNEL_BASIS_FEATURES.map((name) => features[name])];
}

/** Unpack a fitted parameter vector into named channel weights. */
export function channelWeightsOf(vector: readonly number[]): ChannelWeights {
  if (vector.length !== CHANNEL_BASIS_FEATURES.length + 1) {
    throw new Error(`channel: weight vector must have ${String(CHANNEL_BASIS_FEATURES.length + 1)} entries`);
  }
  const weights: Record<string, number> = { bias: vector[0] as number };
  CHANNEL_BASIS_FEATURES.forEach((name, index) => {
    weights[name] = vector[index + 1] as number;
  });
  return weights as unknown as ChannelWeights;
}

/** The raw channel logit `w . x` of a basis record. */
export function channelRawScoreOf(features: ChannelBasis, weights: ChannelWeights): number {
  let z = weights.bias;
  for (const name of CHANNEL_BASIS_FEATURES) z += weights[name] * features[name];
  return z;
}

/** A candidate with its channel features, hit probability and verification verdict. */
export interface ChannelScored {
  readonly candidate: ChartCandidate;
  readonly channel: ChannelBasis;
  readonly p: number;
  readonly verdict: Verdict;
  readonly template?: ChartTemplateName;
}

/** The sigmoid, so an unfitted zero-weight model scores the neutral 0.5. */
function logistic(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

/** Score every candidate with the channel feature layer and attach its verification verdict. */
export function scoreChannelCandidates(
  candidates: readonly ChartCandidate[],
  schema: SchemaView,
  grounding: GroundingMap,
  question: string,
  weights: ChannelWeights = DEFAULT_CHANNEL_WEIGHTS,
  options: CandidateFeatureOptions = {},
): ChannelScored[] {
  const verdicts = candidates.map((candidate) => verifyChart({ chart: candidate.chart, schema, grounding }));
  const features = candidates.map((candidate) => channelFeaturesOf(candidate, schema, grounding, question));
  const blocks = channelExtrasOf(
    candidates.map((candidate, index) => ({
      candidate,
      verdict: verdicts[index] as Verdict,
      features: features[index] as ChannelFeatures,
    })),
    grounding,
    question,
    options,
  );
  return candidates.map((candidate, index) => {
    const verdict = verdicts[index] as Verdict;
    const extras = blocks[index] as CandidateFeatureBlocks;
    const channel = channelBasisOf(
      features[index] as ChannelFeatures,
      candidate.source === 'model' ? 1 : 0,
      candidate.source,
      candidate.originRank,
      verdict.codes,
      true,
      extras.support,
      extras.query,
    );
    const template = chartTemplateOf(candidate.chart, schema);
    return {
      candidate,
      channel,
      p: logistic(channelRawScoreOf(channel, weights)),
      verdict,
      ...(template === undefined ? {} : { template }),
    };
  });
}

/** What a channel policy needs to score and select without fitting. */
export interface ChannelPolicy {
  readonly weights: ChannelWeights;
  readonly calibrator: Calibrator;
  readonly preserveModelOrder: boolean;
  readonly modelOrder: 'origin' | 'score';
  readonly dropSources: readonly CandidateSource[];
  readonly goldCountPrior: number;
  /**
   * Optional calibrated probability floor (round 525): when present, selection admits candidates
   * down to this probability instead of the round-504 F1 stopping threshold. Absent means the
   * frozen policy keeps the earlier rule byte for byte.
   */
  readonly probabilityFloor?: number;
  /**
   * Expected-F1 plug-in truncation (round 530 expected-f1-cutoff arm): when true the selector
   * ranks by calibrated `p` and admits the next candidate only while `p * (chosen + S_total) > S`,
   * without consulting `probabilityFloor`; the two fields are mutually exclusive. Absent keeps the
   * floor rule byte for byte.
   */
  readonly expectedF1Cutoff?: boolean;
  /**
   * Verifier warning codes vetoed before selection (round 530 veto arm): a candidate whose verdict
   * carries any listed code is dropped, exactly like a `dropSources` entry. Absent drops nothing.
   */
  readonly vetoWarnings?: readonly VerifyCode[];
  /**
   * Graded veto (round 532 veto-graded arm): verifier warning code -> factor in (0, 1) applied to
   * the selection probability of its carriers; a candidate carrying several penalized codes takes
   * the smallest factor. Absent leaves every probability unchanged.
   */
  readonly vetoPenalties?: Partial<Record<VerifyCode, number>>;
  /**
   * Veto-aware calibration (round 531 veto-aware-calibration arm): when true every calibrator was
   * fitted on the out-of-fold scores of rows whose verdict carries no vetoed warning, so the
   * calibrated probability matches the post-gate candidate distribution. Requires `vetoWarnings`;
   * provenance for replay, the fitted maps are already carried by this policy.
   */
  readonly vetoAwareCalibration?: boolean;
  /**
   * Optional per-template calibrators (round 526 template-calibration arm): a candidate whose
   * template has a fitted calibrator uses it, every other candidate keeps `calibrator`. Absent
   * produces the single-calibrator reading byte for byte.
   */
  readonly templateCalibrators?: Partial<Record<ChartTemplateName, Calibrator>>;
  /**
   * Optional per-source calibrators (round 527 source-calibration arm): consulted when the
   * candidate's template has no fitted calibrator, before falling back to `calibrator`.
   */
  readonly sourceCalibrators?: Partial<Record<CandidateSource, Calibrator>>;
  /**
   * Optional joint source-by-template calibrators (round 528 source-template arm): consulted
   * first, before a template calibrator, a source calibrator and the global `calibrator`.
   */
  readonly sourceTemplateCalibrators?: Partial<Record<CandidateSource, Partial<Record<ChartTemplateName, Calibrator>>>>;
  /**
   * Optional rank-band calibrators (round 529 rank-band arm): a candidate's raw-score rank inside
   * the scored cohort it is applied to selects the band, and the band map is consulted before the
   * joint source-by-template, template and source maps. Absent keeps the earlier chain byte for byte.
   */
  readonly rankBandCalibrators?: Partial<Record<RankBandName, Calibrator>>;
  /** Optional overlap-discount exponent of the selection gain (round 526 overlap-exponent arm). */
  readonly overlapExponent?: number;
  /**
   * Optional shrinkage lambda recorded by the round-529 source-shrink arm: provenance only, the
   * calibrated maps it produced are already carried by `sourceCalibrators`.
   */
  readonly sourceShrinkLambda?: number;
  /**
   * Ensemble loss margin fitted by the round-532 ensemble-margin arm: provenance only, the
   * per-source maps it produced are already carried by `sourceCalibrators`.
   */
  readonly ensembleMargin?: number;
  /**
   * Whether the 21 round-534 support features were filled when the policy was fitted; absent or
   * false leaves their weights at zero and the basis as the round-533 one.
   */
  readonly supportFeatures?: boolean;
  /** Whether the 48 round-534 query-relative features were filled when the policy was fitted. */
  readonly queryFeatures?: boolean;
  /**
   * Valid fallback (round 535): when the selector returns no candidate, the fallback slice built
   * from the model reply drops charts whose encoding repeats a field on two channels (the exact
   * predicate of `verifyChart`'s `E_DUPLICATE_FIELD`). No gold repeats a field, so the filter is
   * monotone non-decreasing in per-question F1@3 and drives the duplicate-field count to zero.
   * Absent keeps the fallback slice byte for byte.
   */
  readonly dedupeFallback?: boolean;
  /**
   * Verified rescue (round 535): when a policy with `probabilityFloor` admits no candidate,
   * selection is re-run once with the exact F1-gain stopping rule over the verified candidates
   * (no floor), so an abstaining floor returns the best verified candidate instead of the
   * unverified reply. Absent keeps the earlier fallback byte for byte.
   */
  readonly rescueVerified?: boolean;
  /**
   * The weight-fitting objective the weights were fitted under (round 536): `pairwise` (RankNet
   * over within-question positive-negative pairs) or `hybrid` (pointwise rows plus pair rows).
   * Recording only: selection reads the fitted weights and calibrators, so absent and
   * `pointwise` score byte for byte.
   */
  readonly weightObjective?: WeightObjective;
}

/** Map a one-based raw-score rank inside a question onto its top-N band (round 529). */
export function rankBandOf(rank: number): RankBandName {
  if (rank <= 1) return 'top1';
  if (rank === 2) return 'top2';
  if (rank === 3) return 'top3';
  return 'rest';
}

/**
 * Rank bands of one question's scored cohort: the highest raw channel score holds rank one,
 * equal scores are ordered by candidate id so the band of every candidate is deterministic.
 */
function rankBandsOfScored(scored: readonly ChannelScored[], rawScores: readonly number[]): RankBandName[] {
  const order = scored.map((_, index) => index).sort(
    (left, right) => (rawScores[right] as number) - (rawScores[left] as number)
      || (scored[left] as ChannelScored).candidate.id.localeCompare((scored[right] as ChannelScored).candidate.id),
  );
  const bands = new Array<RankBandName>(scored.length);
  order.forEach((index, position) => { bands[index] = rankBandOf(position + 1); });
  return bands;
}

/** Replace every channel-scored candidate's probability with its calibrated hit probability. */
export function applyChannelPolicy(scored: readonly ChannelScored[], policy: ChannelPolicy): ChannelScored[] {
  const rawScores = scored.map((entry) => channelRawScoreOf(entry.channel, policy.weights));
  const bands = policy.rankBandCalibrators === undefined ? undefined : rankBandsOfScored(scored, rawScores);
  return scored.map((entry, index) => {
    const source = entry.candidate.source;
    const template = entry.template === undefined
      ? undefined
      : policy.templateCalibrators?.[entry.template];
    const joint = entry.template === undefined
      ? undefined
      : policy.sourceTemplateCalibrators?.[source]?.[entry.template];
    const band = bands === undefined ? undefined : policy.rankBandCalibrators?.[bands[index] as RankBandName];
    const calibrator = band ?? joint ?? template ?? policy.sourceCalibrators?.[source];
    return {
      ...entry,
      p: calibrate(calibrator ?? policy.calibrator, rawScores[index] as number),
    };
  });
}

/** One verified candidate's channel features and its judge-defined hit label. */
export interface ChannelTrainingRow {
  readonly question: number;
  readonly features: ChannelBasis;
  readonly hit: boolean;
  readonly template?: ChartTemplateName;
  readonly source?: CandidateSource;
  /** The verifier codes of this candidate (round 531: lets veto-aware calibration gate rows). */
  readonly codes?: readonly VerifyCode[];
}

/** Minimum rows in one template before the template-calibration arm fits its own Platt map. */
export const TEMPLATE_CALIBRATION_MIN_ROWS = 100;

/** Minimum rows in one candidate source before the source-calibration arm fits its own Platt map. */
export const SOURCE_CALIBRATION_MIN_ROWS = 200;

/**
 * Minimum rows in one source-by-template cell before the source-template arm fits its own Platt
 * map; matches the template-calibration floor, since a joint cell is a subset of both parents.
 */
export const SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS = 100;

/**
 * Pre-registered shrinkage strengths of the round-529 shrinkage arm: a source's Platt map is
 * blended toward the global map with weight `n / (n + lambda)`, so `0` keeps the independent
 * per-source fit and larger values borrow more strength from the pooled map.
 */
export const SOURCE_SHRINK_LAMBDAS = [0, 50, 200, 800] as const;

/** Minimum rows in one rank band before the round-529 rank-band arm fits its Platt map. */
export const RANK_BAND_CALIBRATION_MIN_ROWS = 200;

/** The four top-N rank bands of the round-529 rank-band arm, in band order. */
export const RANK_BAND_NAMES = ['top1', 'top2', 'top3', 'rest'] as const;

export type RankBandName = (typeof RANK_BAND_NAMES)[number];

/** Optional overrides of the fixed fitting constants, for deterministic unit probes. */
export interface ChannelFitOptions extends FitOptions {
  readonly folds?: number;
  /** Fit a Platt calibrator per chart template (round 526 template-calibration arm). */
  readonly templateCalibration?: boolean;
  /**
   * Fit a calibrator per candidate source: `true` fits Platt (round 527 arm), `'best'` fits both
   * Platt and isotonic on the source's out-of-fold scores and keeps the lower log-loss (round 528
   * source-best-calibration arm; a tie keeps Platt, as for the global calibrator), `'best-beta'`
   * offers beta calibration as a third candidate (round 529) and `'shrunk'` shrinks each source's
   * Platt map toward the global Platt map on the `SOURCE_SHRINK_LAMBDAS` grid (round 529).
   */
  readonly sourceCalibration?: boolean | 'best' | 'best-beta' | 'shrunk' | 'best-ensemble';
  /** Fit a Platt calibrator per source-by-template cell (round 528 source-template arm). */
  readonly sourceTemplateCalibration?: boolean;
  /** Fit a Platt calibrator per raw-score rank band (round 529 rank-band arm). */
  readonly rankBandCalibration?: boolean;
  /** Freeze the expected-F1 truncation rule into the policy (round 530 expected-f1-cutoff arm). */
  readonly expectedF1Cutoff?: boolean;
  /** Freeze selection-time warning vetoes into the policy (round 530 veto arm). */
  readonly vetoWarnings?: readonly VerifyCode[];
  /**
   * Fit every calibrator on the rows whose verdict does not carry a vetoed warning (round 531
   * veto-aware-calibration arm); the channel weights keep every row. Requires `vetoWarnings`.
   */
  readonly vetoAwareCalibration?: boolean;
  /** Freeze graded veto factors into the policy (round 532 veto-graded arm). */
  readonly vetoPenalties?: Partial<Record<VerifyCode, number>>;
  /**
   * Hedge width of the per-source ensemble (round 532 ensemble-margin arm): a positive number in
   * nats, or `'fit'` to price `ENSEMBLE_MARGIN_GRID` on the out-of-fold log-loss. Defaults to
   * `ENSEMBLE_LOSS_MARGIN` for `sourceCalibration: 'best-ensemble'`.
   */
  readonly ensembleMargin?: number | 'fit';
  /** Record the round-534 support-feature block as fitted (provenance for a frozen policy). */
  readonly supportFeatures?: boolean;
  /** Record the round-534 query-relative block as fitted (provenance for a frozen policy). */
  readonly queryFeatures?: boolean;
  /** Freeze the round-535 duplicate-field fallback rule into the policy. */
  readonly dedupeFallback?: boolean;
  /** Freeze the round-535 verified rescue rule into the policy. */
  readonly rescueVerified?: boolean;
  /** Fit the weights under the round-536 objective (`pointwise` by default). */
  readonly weightObjective?: WeightObjective;
}

/** Channel weights and calibrator fitted on dev, with the out-of-fold diagnostics that chose them. */
export interface FittedChannelPolicy {
  readonly weights: ChannelWeights;
  readonly foldWeights: readonly ChannelWeights[];
  readonly calibrator: Calibrator;
  readonly folds: number;
  readonly rows: number;
  readonly positives: number;
  readonly oofLogLoss: { readonly platt: number; readonly isotonic: number };
  readonly chosenCalibrator: 'platt' | 'isotonic';
  readonly templateCalibrators?: Partial<Record<ChartTemplateName, Calibrator>>;
  readonly sourceCalibrators?: Partial<Record<CandidateSource, Calibrator>>;
  readonly sourceTemplateCalibrators?: Partial<Record<CandidateSource, Partial<Record<ChartTemplateName, Calibrator>>>>;
  /** The shrinkage strength the `'shrunk'` path chose on out-of-fold log-loss (round 529). */
  readonly sourceShrinkLambda?: number;
  /** The rank-band maps fitted by `rankBandCalibration` (round 529). */
  readonly rankBandCalibrators?: Partial<Record<RankBandName, Calibrator>>;
  /** The expected-F1 truncation rule the policy carries (round 530 expected-f1-cutoff arm). */
  readonly expectedF1Cutoff?: boolean;
  /** The warning vetoes the policy carries (round 530 veto arm). */
  readonly vetoWarnings?: readonly VerifyCode[];
  /** Whether the calibrators were fitted on the surviving rows only (round 531). */
  readonly vetoAwareCalibration?: boolean;
  /** Rows that survived the veto gate and fed the calibrator fit (round 531). */
  readonly vetoCalibrationRows?: number;
  /** The graded veto factors the policy carries (round 532 veto-graded arm). */
  readonly vetoPenalties?: Partial<Record<VerifyCode, number>>;
  /** The ensemble loss margin the `'best-ensemble'` path used (round 532). */
  readonly ensembleMargin?: number;
  /** Whether the round-534 support block fed the fit (round 534). */
  readonly supportFeatures?: boolean;
  /** Whether the round-534 query-relative block fed the fit (round 534). */
  readonly queryFeatures?: boolean;
  /** Whether the round-535 duplicate-field fallback rule is frozen into the policy. */
  readonly dedupeFallback?: boolean;
  /** Whether the round-535 verified rescue rule is frozen into the policy. */
  readonly rescueVerified?: boolean;
  /** The round-536 weight objective when it is not the default `pointwise` fit. */
  readonly weightObjective?: WeightObjective;
}

/**
 * Fit one Platt calibrator per chart template on the out-of-fold scores of that template's rows.
 * Templates with fewer than `TEMPLATE_CALIBRATION_MIN_ROWS` rows are left to the global calibrator,
 * so a rare template cannot fit a degenerate map from a handful of examples.
 */
function fitTemplateCalibrators(
  rows: readonly ChannelTrainingRow[],
  scores: readonly number[],
): Partial<Record<ChartTemplateName, Calibrator>> {
  const out: Partial<Record<ChartTemplateName, Calibrator>> = {};
  for (const template of CHART_TEMPLATE_NAMES) {
    const groupScores: number[] = [];
    const groupLabels: boolean[] = [];
    rows.forEach((row, index) => {
      if (row.template !== template) return;
      groupScores.push(scores[index] as number);
      groupLabels.push(row.hit);
    });
    if (groupScores.length < TEMPLATE_CALIBRATION_MIN_ROWS) continue;
    if (!groupLabels.some((label) => label) || groupLabels.every((label) => label)) continue;
    out[template] = fitPlatt(groupScores, groupLabels);
  }
  return out;
}

/**
 * The round-530 per-source ensemble margin in nats of out-of-fold log-loss: every qualified
 * calibrator within this distance of the best loss becomes a member of the source's ensemble.
 */
export const ENSEMBLE_LOSS_MARGIN = 0.005;

/**
 * Round-532 pre-registered hedge-width grid (nats) from which the fitted ensemble margin is
 * chosen by out-of-fold log-loss; a tie keeps the smaller margin, the narrower hedge.
 */
export const ENSEMBLE_MARGIN_GRID = [0.002, 0.005, 0.01, 0.02] as const;

/** Round-532 pre-registered graded-veto factors for the two non-selective ungrounded warnings. */
export const GRADED_VETO_PENALTIES: Partial<Record<VerifyCode, number>> = {
  W_UNGROUNDED: 0.5,
  W_FILTER_UNGROUNDED: 0.5,
};

/** The pre-registered round-530 veto set of the veto-agg-ungrounded arm. */
export const AGG_UNGROUNDED_VETO: readonly VerifyCode[] = ['W_AGG_UNGROUNDED'];

/** The pre-registered round-531 veto set of the veto-all-ungrounded arm: every warning code. */
export const UNGROUNDED_VETO: readonly VerifyCode[] = ['W_UNGROUNDED', 'W_AGG_UNGROUNDED', 'W_FILTER_UNGROUNDED'];

/** Verifier warning codes a frozen policy may veto (`W_*` only; hard `E_*` codes already reject). */
const VETOABLE_WARNING_CODES: readonly VerifyCode[] = UNGROUNDED_VETO;

/** One qualified calibrator with its out-of-fold log-loss, the input of the ensemble choice. */
export interface SourceCalibratorCandidate {
  readonly calibrator: Calibrator;
  readonly loss: number;
}

/**
 * Choose the hedged per-source map of the round-530 ensemble arm: keep every candidate whose
 * out-of-fold log-loss is within `margin` nats of the best one; a single survivor stays unwrapped
 * and two or more freeze as an arithmetic-mean `ensemble` in input order.
 */
export function chooseSourceEnsemble(
  candidates: readonly SourceCalibratorCandidate[],
  margin = ENSEMBLE_LOSS_MARGIN,
): Calibrator {
  if (candidates.length === 0) throw new Error('channel: ensemble needs at least one calibrator');
  let best = candidates[0] as SourceCalibratorCandidate;
  for (const candidate of candidates.slice(1)) if (candidate.loss < best.loss) best = candidate;
  const members: Calibrator[] = [];
  for (const candidate of candidates) {
    if (candidate.loss > best.loss + margin) continue;
    // A fallback map can reproduce another candidate exactly; count each distinct map once.
    if (members.some((member) => sameCalibrator(member, candidate.calibrator))) continue;
    members.push(candidate.calibrator);
  }
  return members.length === 1 ? (members[0] as Calibrator) : { kind: 'ensemble', members };
}

/** One pre-registered ensemble margin with the out-of-fold log-loss it scored. */
export interface EnsembleMarginLoss {
  readonly margin: number;
  readonly logLoss: number;
}

/** Choose the ensemble margin with the lowest out-of-fold log-loss; a tie keeps the smaller margin. */
export function chooseEnsembleMargin(losses: readonly EnsembleMarginLoss[]): number {
  let best = losses[0] as EnsembleMarginLoss;
  for (const candidate of losses.slice(1)) {
    if (candidate.logLoss < best.logLoss
      || (candidate.logLoss === best.logLoss && candidate.margin < best.margin)) {
      best = candidate;
    }
  }
  return best.margin;
}

/** One source's ensemble candidates with the rows they were scored on (round 532). */
interface EnsembleFit {
  readonly source: CandidateSource;
  readonly candidates: readonly SourceCalibratorCandidate[];
  readonly labels: readonly boolean[];
  readonly scores: readonly number[];
}

/** A per-source fit together with the ensemble margin it priced (round 532). */
interface SourceCalibratorFit {
  readonly calibrators: Partial<Record<CandidateSource, Calibrator>>;
  readonly ensembleMargin?: number;
}

/** Row-weighted out-of-fold log-loss of the source ensembles at one hedge width. */
function ensembleLossOf(ensembles: readonly EnsembleFit[], margin: number): number {
  let total = 0;
  let rowsUsed = 0;
  for (const fit of ensembles) {
    const map = chooseSourceEnsemble(fit.candidates, margin);
    total += logLoss(fit.labels, fit.scores.map((score) => calibrate(map, score))) * fit.labels.length;
    rowsUsed += fit.labels.length;
  }
  return rowsUsed === 0 ? 0 : total / rowsUsed;
}

/**
 * Fit one calibrator per candidate source on the out-of-fold scores of that source's rows.
 * Sources with fewer than `SOURCE_CALIBRATION_MIN_ROWS` rows, or only one class, keep the global
 * calibrator, so a rare edit family cannot fit a degenerate map from a handful of examples. With
 * `mode` `'best'`, both Platt and isotonic are fitted on the source's rows and the lower
 * out-of-fold log-loss wins, mirroring the global calibrator choice; `'best-beta'` offers beta
 * calibration as a third candidate (round 529).
 */
function fitSourceCalibrators(
  rows: readonly ChannelTrainingRow[],
  scores: readonly number[],
  mode: 'platt' | 'best' | 'best-beta' | 'best-ensemble' = 'platt',
  ensembleMargin: number | 'fit' = ENSEMBLE_LOSS_MARGIN,
): SourceCalibratorFit {
  const out: Partial<Record<CandidateSource, Calibrator>> = {};
  const ensembles: EnsembleFit[] = [];
  for (const source of CANDIDATE_SOURCES) {
    const groupScores: number[] = [];
    const groupLabels: boolean[] = [];
    rows.forEach((row, index) => {
      if (row.source !== source) return;
      groupScores.push(scores[index] as number);
      groupLabels.push(row.hit);
    });
    if (groupScores.length < SOURCE_CALIBRATION_MIN_ROWS) continue;
    if (!groupLabels.some((label) => label) || groupLabels.every((label) => label)) continue;
    const platt = fitPlatt(groupScores, groupLabels);
    if (mode === 'platt') {
      out[source] = platt;
      continue;
    }
    const isotonic = fitIsotonic(groupScores, groupLabels);
    const plattLoss = logLoss(groupLabels, groupScores.map((score) => calibrate(platt, score)));
    const isotonicLoss = logLoss(groupLabels, groupScores.map((score) => calibrate(isotonic, score)));
    if (mode === 'best') {
      const pair: Readonly<Record<'platt' | 'isotonic', Calibrator>> = { platt, isotonic };
      out[source] = pair[chooseCalibrator(plattLoss, isotonicLoss)];
      continue;
    }
    const beta = fitBeta(groupScores, groupLabels);
    const betaLoss = logLoss(groupLabels, groupScores.map((score) => calibrate(beta, score)));
    if (mode === 'best-ensemble') {
      ensembles.push({
        source,
        candidates: [
          { calibrator: platt, loss: plattLoss },
          { calibrator: isotonic, loss: isotonicLoss },
          { calibrator: beta, loss: betaLoss },
        ],
        labels: groupLabels,
        scores: groupScores,
      });
      continue;
    }
    const triple: Readonly<Record<'platt' | 'isotonic' | 'beta', Calibrator>> = { platt, isotonic, beta };
    out[source] = triple[chooseSourceCalibrator(plattLoss, isotonicLoss, betaLoss)];
  }
  if (mode !== 'best-ensemble') return { calibrators: out };
  const margin = ensembleMargin === 'fit'
    ? chooseEnsembleMargin(ENSEMBLE_MARGIN_GRID.map((candidate) => ({
      margin: candidate,
      logLoss: ensembleLossOf(ensembles, candidate),
    })))
    : ensembleMargin;
  for (const fit of ensembles) out[fit.source] = chooseSourceEnsemble(fit.candidates, margin);
  return { calibrators: out, ensembleMargin: margin };
}

/**
 * Shrink one source's Platt map toward the global Platt map with weight `rows / (rows + lambda)`,
 * so a source with few rows borrows strength from the pooled map while a source with many rows
 * keeps its own fit; `lambda = 0` returns the source map unchanged (round 529 shrinkage arm).
 */
export function shrinkPlattToward(
  source: PlattCalibrator,
  global: PlattCalibrator,
  rows: number,
  lambda: number,
): PlattCalibrator {
  const weight = rows / (rows + lambda);
  return {
    kind: 'platt',
    slope: weight * source.slope + (1 - weight) * global.slope,
    intercept: weight * source.intercept + (1 - weight) * global.intercept,
  };
}

/** One pre-registered shrinkage strength with the out-of-fold log-loss it scored. */
export interface ShrinkLambdaLoss {
  readonly lambda: number;
  readonly logLoss: number;
}

/**
 * Choose the shrinkage strength with the lowest out-of-fold log-loss; a tie keeps the larger
 * lambda, the stronger prior, matching the floor grid's tie toward the simpler selector.
 */
export function chooseShrinkLambda(losses: readonly ShrinkLambdaLoss[]): number {
  let best = losses[0] as ShrinkLambdaLoss;
  for (const candidate of losses.slice(1)) {
    if (candidate.logLoss < best.logLoss
      || (candidate.logLoss === best.logLoss && candidate.lambda > best.lambda)) {
      best = candidate;
    }
  }
  return best.lambda;
}

/**
 * Fit one Platt map per qualifying source and shrink every map toward the global Platt map on
 * the pre-registered `SOURCE_SHRINK_LAMBDAS` grid, keeping the lambda with the lowest out-of-fold
 * log-loss over the rows whose source has a map. Sources below `SOURCE_CALIBRATION_MIN_ROWS` rows
 * or with one class keep the global map, exactly as the independent per-source arm.
 */
function fitShrunkSourceCalibrators(
  rows: readonly ChannelTrainingRow[],
  scores: readonly number[],
  global: PlattCalibrator,
): { readonly lambda: number; readonly calibrators: Partial<Record<CandidateSource, Calibrator>> } {
  const fits: Array<{
    readonly source: CandidateSource;
    readonly platt: PlattCalibrator;
    readonly labels: readonly boolean[];
    readonly scores: readonly number[];
  }> = [];
  for (const source of CANDIDATE_SOURCES) {
    const groupScores: number[] = [];
    const groupLabels: boolean[] = [];
    rows.forEach((row, index) => {
      if (row.source !== source) return;
      groupScores.push(scores[index] as number);
      groupLabels.push(row.hit);
    });
    if (groupScores.length < SOURCE_CALIBRATION_MIN_ROWS) continue;
    if (!groupLabels.some((label) => label) || groupLabels.every((label) => label)) continue;
    fits.push({ source, platt: fitPlatt(groupScores, groupLabels), labels: groupLabels, scores: groupScores });
  }
  const losses: ShrinkLambdaLoss[] = SOURCE_SHRINK_LAMBDAS.map((lambda) => {
    let loss = 0;
    let rowsUsed = 0;
    for (const fit of fits) {
      const shrunk = shrinkPlattToward(fit.platt, global, fit.labels.length, lambda);
      loss += logLoss(fit.labels, fit.scores.map((score) => calibrate(shrunk, score))) * fit.labels.length;
      rowsUsed += fit.labels.length;
    }
    return { lambda, logLoss: rowsUsed === 0 ? 0 : loss / rowsUsed };
  });
  const lambda = chooseShrinkLambda(losses);
  const calibrators: Partial<Record<CandidateSource, Calibrator>> = {};
  for (const fit of fits) {
    calibrators[fit.source] = shrinkPlattToward(fit.platt, global, fit.labels.length, lambda);
  }
  return { lambda, calibrators };
}

/** Fit the per-source maps an option asks for, or nothing when per-source calibration is off. */
function fitSourceCalibratorsFor(
  rows: readonly ChannelTrainingRow[],
  scores: readonly number[],
  option: ChannelFitOptions['sourceCalibration'],
  ensembleMargin: number | 'fit',
): SourceCalibratorFit | undefined {
  if (option === true) return fitSourceCalibrators(rows, scores, 'platt');
  if (option === 'best') return fitSourceCalibrators(rows, scores, 'best');
  if (option === 'best-beta') return fitSourceCalibrators(rows, scores, 'best-beta');
  if (option === 'best-ensemble') return fitSourceCalibrators(rows, scores, 'best-ensemble', ensembleMargin);
  return undefined;
}

/** Rank bands of the training rows: inside each question by out-of-fold score, ties by row order. */
function rankBandsOfRows(rows: readonly ChannelTrainingRow[], scores: readonly number[]): RankBandName[] {
  const byQuestion = new Map<number, number[]>();
  rows.forEach((row, index) => {
    const list = byQuestion.get(row.question);
    if (list === undefined) byQuestion.set(row.question, [index]);
    else list.push(index);
  });
  const bands = new Array<RankBandName>(rows.length);
  for (const indexes of byQuestion.values()) {
    const ordered = [...indexes].sort(
      (left, right) => (scores[right] as number) - (scores[left] as number) || left - right,
    );
    ordered.forEach((index, position) => { bands[index] = rankBandOf(position + 1); });
  }
  return bands;
}

/**
 * Fit one Platt calibrator per rank band of the per-question raw-score ordering (round 529
 * rank-band arm). Bands below `RANK_BAND_CALIBRATION_MIN_ROWS` rows or with one class fit no map
 * and keep the shorter fallback chain, so a band cannot learn a degenerate map from few rows.
 */
function fitRankBandCalibrators(
  rows: readonly ChannelTrainingRow[],
  scores: readonly number[],
): Partial<Record<RankBandName, Calibrator>> {
  const bands = rankBandsOfRows(rows, scores);
  const out: Partial<Record<RankBandName, Calibrator>> = {};
  for (const band of RANK_BAND_NAMES) {
    const bandScores: number[] = [];
    const bandLabels: boolean[] = [];
    rows.forEach((row, index) => {
      if (bands[index] !== band) return;
      bandScores.push(scores[index] as number);
      bandLabels.push(row.hit);
    });
    if (bandScores.length < RANK_BAND_CALIBRATION_MIN_ROWS) continue;
    if (!bandLabels.some((label) => label) || bandLabels.every((label) => label)) continue;
    out[band] = fitPlatt(bandScores, bandLabels);
  }
  return out;
}

/**
 * Fit one Platt calibrator per source-by-template cell on the out-of-fold scores of that cell's
 * rows. Cells below `SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS` rows, or with only one class, keep the
 * source (then global) calibrator, so a sparse cell cannot fit a degenerate map.
 */
function fitSourceTemplateCalibrators(
  rows: readonly ChannelTrainingRow[],
  scores: readonly number[],
): Partial<Record<CandidateSource, Partial<Record<ChartTemplateName, Calibrator>>>> {
  const out: Partial<Record<CandidateSource, Partial<Record<ChartTemplateName, Calibrator>>>> = {};
  for (const source of CANDIDATE_SOURCES) {
    for (const template of CHART_TEMPLATE_NAMES) {
      const groupScores: number[] = [];
      const groupLabels: boolean[] = [];
      rows.forEach((row, index) => {
        if (row.source !== source || row.template !== template) return;
        groupScores.push(scores[index] as number);
        groupLabels.push(row.hit);
      });
      if (groupScores.length < SOURCE_TEMPLATE_CALIBRATION_MIN_ROWS) continue;
      if (!groupLabels.some((label) => label) || groupLabels.every((label) => label)) continue;
      const cells = out[source] ?? {};
      cells[template] = fitPlatt(groupScores, groupLabels);
      out[source] = cells;
    }
  }
  return out;
}

/** Fit the channel policy on dev rows with question-grouped folds, mirroring `fitPolicy`. */
export function fitChannelPolicy(rows: readonly ChannelTrainingRow[], options: ChannelFitOptions = {}): FittedChannelPolicy {
  if (rows.length === 0) throw new Error('channel: no training rows');
  const folds = options.folds ?? POLICY_FOLDS;
  if (!Number.isInteger(folds) || folds < 2) throw new Error('channel: folds must be an integer of at least two');
  const fitOptions: FitOptions = {
    ...(options.ridge === undefined ? {} : { ridge: options.ridge }),
    ...(options.iterations === undefined ? {} : { iterations: options.iterations }),
    ...(options.tolerance === undefined ? {} : { tolerance: options.tolerance }),
  };
  const oofScores = new Array<number>(rows.length).fill(0);
  const foldWeights: ChannelWeights[] = [];
  const objective: WeightObjective = options.weightObjective ?? 'pointwise';
  for (let fold = 0; fold < folds; fold += 1) {
    const design: number[][] = [];
    const labels: boolean[] = [];
    const groups: number[] = [];
    const held: number[] = [];
    rows.forEach((row, index) => {
      if (row.question % folds === fold) {
        held.push(index);
      } else {
        design.push(channelDesignOf(row.features));
        labels.push(row.hit);
        groups.push(row.question);
      }
    });
    const weights = channelWeightsOf(fitWeightVectorFor(design, labels, groups, objective, fitOptions));
    foldWeights.push(weights);
    for (const index of held) oofScores[index] = channelRawScoreOf((rows[index] as ChannelTrainingRow).features, weights);
  }
  const hitLabels = rows.map((row) => row.hit);
  const vetoAware = options.vetoAwareCalibration === true;
  if (vetoAware && (options.vetoWarnings === undefined || options.vetoWarnings.length === 0)) {
    throw new Error('channel: vetoAwareCalibration requires vetoWarnings');
  }
  const vetoes = options.vetoWarnings ?? [];
  const calRows: ChannelTrainingRow[] = [];
  const calScores: number[] = [];
  rows.forEach((row, index) => {
    if (vetoAware && (row.codes ?? []).some((code) => vetoes.includes(code))) return;
    calRows.push(row);
    calScores.push(oofScores[index] as number);
  });
  if (calRows.length === 0) throw new Error('channel: vetoAwareCalibration left no rows');
  const vetoPenalties = options.vetoPenalties === undefined
    ? undefined
    : vetoPenaltiesFromJson(options.vetoPenalties);
  const ensembleMarginOption = options.ensembleMargin;
  if (typeof ensembleMarginOption === 'number'
    && (!Number.isFinite(ensembleMarginOption) || ensembleMarginOption <= 0)) {
    throw new Error('channel: ensembleMargin must be a positive finite number');
  }
  const calLabels = calRows.map((row) => row.hit);
  const platt = fitPlatt(calScores, calLabels);
  const isotonic = fitIsotonic(calScores, calLabels);
  const plattLoss = logLoss(calLabels, calScores.map((score) => calibrate(platt, score)));
  const isotonicLoss = logLoss(calLabels, calScores.map((score) => calibrate(isotonic, score)));
  const chosenCalibrator = chooseCalibrator(plattLoss, isotonicLoss);
  const calibrators: Readonly<Record<'platt' | 'isotonic', Calibrator>> = { platt, isotonic };
  const templateCalibrators = options.templateCalibration === true
    ? fitTemplateCalibrators(calRows, calScores)
    : undefined;
  const sourceShrink = options.sourceCalibration === 'shrunk'
    ? fitShrunkSourceCalibrators(calRows, calScores, platt)
    : undefined;
  const sourceFit = sourceShrink === undefined
    ? fitSourceCalibratorsFor(calRows, calScores, options.sourceCalibration, ensembleMarginOption ?? ENSEMBLE_LOSS_MARGIN)
    : undefined;
  const sourceCalibrators = sourceShrink === undefined ? sourceFit?.calibrators : sourceShrink.calibrators;
  const sourceTemplateCalibrators = options.sourceTemplateCalibration === true
    ? fitSourceTemplateCalibrators(calRows, calScores)
    : undefined;
  const rankBandCalibrators = options.rankBandCalibration === true
    ? fitRankBandCalibrators(calRows, calScores)
    : undefined;
  return {
    weights: channelWeightsOf(fitWeightVectorFor(
      rows.map((row) => channelDesignOf(row.features)),
      hitLabels,
      rows.map((row) => row.question),
      objective,
      fitOptions,
    )),
    foldWeights,
    calibrator: calibrators[chosenCalibrator],
    folds,
    rows: rows.length,
    positives: hitLabels.filter((label) => label).length,
    oofLogLoss: { platt: plattLoss, isotonic: isotonicLoss },
    chosenCalibrator,
    ...(templateCalibrators === undefined ? {} : { templateCalibrators }),
    ...(sourceCalibrators === undefined ? {} : { sourceCalibrators }),
    ...(sourceTemplateCalibrators === undefined ? {} : { sourceTemplateCalibrators }),
    ...(sourceShrink === undefined ? {} : { sourceShrinkLambda: sourceShrink.lambda }),
    ...(rankBandCalibrators === undefined ? {} : { rankBandCalibrators }),
    ...(options.expectedF1Cutoff === true ? { expectedF1Cutoff: true } : {}),
    ...(options.vetoWarnings === undefined ? {} : { vetoWarnings: options.vetoWarnings }),
    ...(vetoAware ? { vetoAwareCalibration: true, vetoCalibrationRows: calRows.length } : {}),
    ...(vetoPenalties === undefined ? {} : { vetoPenalties }),
    ...(sourceFit?.ensembleMargin === undefined ? {} : { ensembleMargin: sourceFit.ensembleMargin }),
    ...(options.supportFeatures === true ? { supportFeatures: true } : {}),
    ...(options.queryFeatures === true ? { queryFeatures: true } : {}),
    ...(options.dedupeFallback === true ? { dedupeFallback: true } : {}),
    ...(options.rescueVerified === true ? { rescueVerified: true } : {}),
    ...(objective === 'pointwise' ? {} : { weightObjective: objective }),
  };
}

/**
 * Read and validate a weights object from JSON.
 *
 * The bias and the 27 round-521 channel features are required; every later basis key (the
 * round-522 `modelAuthored` indicator and 24 interactions, the round-523 source indicators and
 * 104 further interactions) defaults to zero when absent, so a policy frozen in an earlier round
 * loads and scores byte-identically.
 */
function channelWeightsFromJson(raw: unknown): ChannelWeights {
  if (!isRecordLike(raw)) throw new Error('channel: weights must be an object');
  const weights: Record<string, number> = { bias: finiteNumber(raw, 'bias', 'weights', 'channel') };
  for (const name of CHANNEL_FEATURES) weights[name] = finiteNumber(raw, name, 'weights', 'channel');
  for (let index = CHANNEL_FEATURES.length; index < CHANNEL_BASIS_FEATURES.length; index += 1) {
    const name = CHANNEL_BASIS_FEATURES[index] as ChannelBasisFeatureName;
    weights[name] = raw[name] === undefined ? 0 : finiteNumber(raw, name, 'weights', 'channel');
  }
  return weights as unknown as ChannelWeights;
}

/** Validate an optional per-template calibrator map; keys must be known templates and values calibrators. */
function templateCalibratorsFromJson(raw: unknown): Partial<Record<ChartTemplateName, Calibrator>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecordLike(raw)) throw new Error('channel: templateCalibrators must be an object');
  const out: Partial<Record<ChartTemplateName, Calibrator>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(CHART_TEMPLATE_NAMES as readonly string[]).includes(key)) {
      throw new Error(`channel: templateCalibrators has unknown template '${key}'`);
    }
    out[key as ChartTemplateName] = calibratorFromJson(value, 'channel');
  }
  return out;
}

/** Validate an optional per-source calibrator map; keys must be known sources and values calibrators. */
function sourceCalibratorsFromJson(raw: unknown): Partial<Record<CandidateSource, Calibrator>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecordLike(raw)) throw new Error('channel: sourceCalibrators must be an object');
  const out: Partial<Record<CandidateSource, Calibrator>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(CANDIDATE_SOURCES as readonly string[]).includes(key)) {
      throw new Error(`channel: sourceCalibrators has unknown source '${key}'`);
    }
    out[key as CandidateSource] = calibratorFromJson(value, 'channel');
  }
  return out;
}

/** Validate an optional joint source-by-template calibrator map; keys and cells must be known. */
function sourceTemplateCalibratorsFromJson(
  raw: unknown,
): Partial<Record<CandidateSource, Partial<Record<ChartTemplateName, Calibrator>>>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecordLike(raw)) throw new Error('channel: sourceTemplateCalibrators must be an object');
  const out: Partial<Record<CandidateSource, Partial<Record<ChartTemplateName, Calibrator>>>> = {};
  for (const [source, cell] of Object.entries(raw)) {
    if (!(CANDIDATE_SOURCES as readonly string[]).includes(source)) {
      throw new Error(`channel: sourceTemplateCalibrators has unknown source '${source}'`);
    }
    if (!isRecordLike(cell)) throw new Error(`channel: sourceTemplateCalibrators.${source} must be an object`);
    const templates: Partial<Record<ChartTemplateName, Calibrator>> = {};
    for (const [key, value] of Object.entries(cell)) {
      if (!(CHART_TEMPLATE_NAMES as readonly string[]).includes(key)) {
        throw new Error(`channel: sourceTemplateCalibrators.${source} has unknown template '${key}'`);
      }
      templates[key as ChartTemplateName] = calibratorFromJson(value, 'channel');
    }
    out[source as CandidateSource] = templates;
  }
  return out;
}

/** Validate an optional rank-band calibrator map; keys must be known bands and values calibrators. */
function rankBandCalibratorsFromJson(raw: unknown): Partial<Record<RankBandName, Calibrator>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecordLike(raw)) throw new Error('channel: rankBandCalibrators must be an object');
  const out: Partial<Record<RankBandName, Calibrator>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(RANK_BAND_NAMES as readonly string[]).includes(key)) {
      throw new Error(`channel: rankBandCalibrators has unknown band '${key}'`);
    }
    out[key as RankBandName] = calibratorFromJson(value, 'channel');
  }
  return out;
}

/** Validate an optional selection-time veto list; only verifier warning codes are accepted. */
function vetoWarningsFromJson(raw: unknown): readonly VerifyCode[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)
    || raw.some((code) => typeof code !== 'string' || !(VETOABLE_WARNING_CODES as readonly string[]).includes(code))) {
    throw new Error('channel: vetoWarnings must list verifier warning codes');
  }
  return raw as VerifyCode[];
}

/** Validate an optional graded-veto map; only known warning codes with factors in (0, 1) pass. */
function vetoPenaltiesFromJson(raw: unknown): Partial<Record<VerifyCode, number>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecordLike(raw)) throw new Error('channel: vetoPenalties must be an object');
  const out: Partial<Record<VerifyCode, number>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(VETOABLE_WARNING_CODES as readonly string[]).includes(key)) {
      throw new Error(`channel: vetoPenalties has unknown warning code '${key}'`);
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
      throw new Error('channel: vetoPenalties factors must lie strictly between 0 and 1');
    }
    out[key as VerifyCode] = value;
  }
  return out;
}

/** Validate a frozen channel policy JSON object, so a malformed file is refused before a replay. */
export function channelPolicyFromJson(raw: unknown): ChannelPolicy {
  if (!isRecordLike(raw)) throw new Error('channel: not an object');
  const weights = channelWeightsFromJson(raw['weights']);
  const calibrator = calibratorFromJson(raw['calibrator'], 'channel');
  const preserveModelOrder = raw['preserveModelOrder'];
  if (typeof preserveModelOrder !== 'boolean') throw new Error('channel: preserveModelOrder must be a boolean');
  const modelOrder = raw['modelOrder'];
  if (modelOrder !== 'origin' && modelOrder !== 'score') throw new Error('channel: modelOrder must be origin or score');
  const probabilityFloor = raw['probabilityFloor'];
  if (probabilityFloor !== undefined && (typeof probabilityFloor !== 'number'
    || !Number.isFinite(probabilityFloor) || probabilityFloor < 0)) {
    throw new Error('channel: probabilityFloor must be a non-negative finite number');
  }
  const expectedF1Cutoff = raw['expectedF1Cutoff'];
  if (expectedF1Cutoff !== undefined && typeof expectedF1Cutoff !== 'boolean') {
    throw new Error('channel: expectedF1Cutoff must be a boolean');
  }
  if (expectedF1Cutoff === true && probabilityFloor !== undefined) {
    throw new Error('channel: expectedF1Cutoff cannot be combined with probabilityFloor');
  }
  const vetoWarnings = vetoWarningsFromJson(raw['vetoWarnings']);
  const vetoAwareCalibration = raw['vetoAwareCalibration'];
  if (vetoAwareCalibration !== undefined && typeof vetoAwareCalibration !== 'boolean') {
    throw new Error('channel: vetoAwareCalibration must be a boolean');
  }
  if (vetoAwareCalibration === true && (vetoWarnings === undefined || vetoWarnings.length === 0)) {
    throw new Error('channel: vetoAwareCalibration requires vetoWarnings');
  }
  const overlapExponent = raw['overlapExponent'];
  if (overlapExponent !== undefined && (typeof overlapExponent !== 'number'
    || !Number.isFinite(overlapExponent) || overlapExponent < 0)) {
    throw new Error('channel: overlapExponent must be a non-negative finite number');
  }
  const sourceShrinkLambda = raw['sourceShrinkLambda'];
  if (sourceShrinkLambda !== undefined && (typeof sourceShrinkLambda !== 'number'
    || !Number.isFinite(sourceShrinkLambda) || sourceShrinkLambda < 0)) {
    throw new Error('channel: sourceShrinkLambda must be a non-negative finite number');
  }
  const vetoPenalties = vetoPenaltiesFromJson(raw['vetoPenalties']);
  const ensembleMargin = raw['ensembleMargin'];
  if (ensembleMargin !== undefined && (typeof ensembleMargin !== 'number'
    || !Number.isFinite(ensembleMargin) || ensembleMargin <= 0)) {
    throw new Error('channel: ensembleMargin must be a positive finite number');
  }
  const supportFeatures = raw['supportFeatures'];
  if (supportFeatures !== undefined && typeof supportFeatures !== 'boolean') {
    throw new Error('channel: supportFeatures must be a boolean');
  }
  const queryFeatures = raw['queryFeatures'];
  if (queryFeatures !== undefined && typeof queryFeatures !== 'boolean') {
    throw new Error('channel: queryFeatures must be a boolean');
  }
  const dedupeFallback = raw['dedupeFallback'];
  if (dedupeFallback !== undefined && typeof dedupeFallback !== 'boolean') {
    throw new Error('channel: dedupeFallback must be a boolean');
  }
  const rescueVerified = raw['rescueVerified'];
  if (rescueVerified !== undefined && typeof rescueVerified !== 'boolean') {
    throw new Error('channel: rescueVerified must be a boolean');
  }
  const weightObjective = raw['weightObjective'];
  if (weightObjective !== undefined
    && weightObjective !== 'pointwise' && weightObjective !== 'pairwise' && weightObjective !== 'hybrid') {
    throw new Error('channel: weightObjective must be one of pointwise, pairwise or hybrid');
  }
  const templateCalibrators = templateCalibratorsFromJson(raw['templateCalibrators']);
  const sourceCalibrators = sourceCalibratorsFromJson(raw['sourceCalibrators']);
  const sourceTemplateCalibrators = sourceTemplateCalibratorsFromJson(raw['sourceTemplateCalibrators']);
  const rankBandCalibrators = rankBandCalibratorsFromJson(raw['rankBandCalibrators']);
  return {
    weights,
    calibrator,
    preserveModelOrder,
    modelOrder,
    dropSources: dropSourcesFromJson(raw['dropSources'], 'channel'),
    goldCountPrior: goldCountPriorFromJson(raw['goldCountPrior'], 'channel'),
    ...(probabilityFloor === undefined ? {} : { probabilityFloor }),
    ...(expectedF1Cutoff === undefined ? {} : { expectedF1Cutoff }),
    ...(vetoWarnings === undefined ? {} : { vetoWarnings }),
    ...(vetoPenalties === undefined ? {} : { vetoPenalties }),
    ...(vetoAwareCalibration === undefined ? {} : { vetoAwareCalibration }),
    ...(overlapExponent === undefined ? {} : { overlapExponent }),
    ...(sourceShrinkLambda === undefined ? {} : { sourceShrinkLambda }),
    ...(ensembleMargin === undefined ? {} : { ensembleMargin }),
    ...(supportFeatures === undefined ? {} : { supportFeatures }),
    ...(queryFeatures === undefined ? {} : { queryFeatures }),
    ...(dedupeFallback === undefined ? {} : { dedupeFallback }),
    ...(rescueVerified === undefined ? {} : { rescueVerified }),
    ...(weightObjective === undefined ? {} : { weightObjective }),
    ...(templateCalibrators === undefined ? {} : { templateCalibrators }),
    ...(sourceCalibrators === undefined ? {} : { sourceCalibrators }),
    ...(sourceTemplateCalibrators === undefined ? {} : { sourceTemplateCalibrators }),
    ...(rankBandCalibrators === undefined ? {} : { rankBandCalibrators }),
  };
}
