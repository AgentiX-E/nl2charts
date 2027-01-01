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
 * question)` — never from a gold — and a logistic policy over them. It is the zero-call half:
 * `fit-gvs.ts` fits the weights inside dev (out-of-fold by question) and `replay-gvs.ts` replays
 * them on a frozen artifact. Every function is pure and deterministic.
 */
import {
  CHANNELS,
  type CandidateSource,
  type ChartCandidate,
  type ChartDraft,
  type GroundingMap,
  type SchemaView,
  type Verdict,
} from './types.js';
import { aggregateOfSpec, encodingOf, fieldOfSpec, isRecordLike } from './signature.js';
import { normalizeText } from './intent.js';
import { verifyChart } from './verify.js';
import {
  POLICY_FOLDS,
  calibrate,
  calibratorFromJson,
  chooseCalibrator,
  dropSourcesFromJson,
  finiteNumber,
  fitIsotonic,
  fitPlatt,
  fitWeightVector,
  goldCountPriorFromJson,
  logLoss,
  type Calibrator,
  type FitOptions,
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

/**
 * The 24 fixed quadratic interaction terms of round 522, in design-vector order: the product
 * `left * right` over the 27 channel features (a square when `left === right`). The list was
 * chosen on the dev split only (the 24 largest |standardized coefficient| terms of the full
 * quadratic basis on chat-dev) before any test read, and is frozen here.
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
] as const satisfies readonly {
  readonly name: string;
  readonly left: ChannelFeatureName;
  readonly right: ChannelFeatureName;
}[];

/** One of the 24 round-522 channel interaction names. */
export type ChannelInteractionName = (typeof CHANNEL_INTERACTIONS)[number]['name'];

/** The model-authored indicator that round 522 adds after the 27 channel features. */
export const MODEL_AUTHORED_FEATURE = 'modelAuthored' as const;

/** The 52-feature linear basis: the 27 channel features, the indicator and the 24 interactions. */
export const CHANNEL_BASIS_FEATURES = [
  ...CHANNEL_FEATURES,
  MODEL_AUTHORED_FEATURE,
  ...CHANNEL_INTERACTIONS.map((term) => term.name),
] as const;

export type ChannelBasisFeatureName = (typeof CHANNEL_BASIS_FEATURES)[number];

/** The full feature basis of one candidate: the 27 channel features, the indicator and the 24 products. */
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
 * Expand the 27 channel features into the 52-feature basis of round 522: the supplied
 * `modelAuthored` indicator plus the 24 fixed interaction products, all read off the 27 values.
 */
export function channelBasisOf(features: ChannelFeatures, modelAuthored: number): ChannelBasis {
  const out: Record<string, number> = { ...features, modelAuthored };
  for (const term of CHANNEL_INTERACTIONS) out[term.name] = features[term.left] * features[term.right];
  return out as unknown as ChannelBasis;
}

/** The design vector of a basis record: bias first, then the 52 basis features in `CHANNEL_BASIS_FEATURES` order. */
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
): ChannelScored[] {
  return candidates.map((candidate) => {
    const channel = channelBasisOf(
      channelFeaturesOf(candidate, schema, grounding, question),
      candidate.source === 'model' ? 1 : 0,
    );
    return {
      candidate,
      channel,
      p: logistic(channelRawScoreOf(channel, weights)),
      verdict: verifyChart({ chart: candidate.chart, schema, grounding }),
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
}

/** Replace every channel-scored candidate's probability with its calibrated hit probability. */
export function applyChannelPolicy(scored: readonly ChannelScored[], policy: ChannelPolicy): ChannelScored[] {
  return scored.map((entry) => ({
    ...entry,
    p: calibrate(policy.calibrator, channelRawScoreOf(entry.channel, policy.weights)),
  }));
}

/** One verified candidate's channel features and its judge-defined hit label. */
export interface ChannelTrainingRow {
  readonly question: number;
  readonly features: ChannelBasis;
  readonly hit: boolean;
}

/** Optional overrides of the fixed fitting constants, for deterministic unit probes. */
export interface ChannelFitOptions extends FitOptions {
  readonly folds?: number;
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
  for (let fold = 0; fold < folds; fold += 1) {
    const design: number[][] = [];
    const labels: boolean[] = [];
    const held: number[] = [];
    rows.forEach((row, index) => {
      if (row.question % folds === fold) {
        held.push(index);
      } else {
        design.push(channelDesignOf(row.features));
        labels.push(row.hit);
      }
    });
    const weights = channelWeightsOf(fitWeightVector(design, labels, fitOptions));
    foldWeights.push(weights);
    for (const index of held) oofScores[index] = channelRawScoreOf((rows[index] as ChannelTrainingRow).features, weights);
  }
  const hitLabels = rows.map((row) => row.hit);
  const platt = fitPlatt(oofScores, hitLabels);
  const isotonic = fitIsotonic(oofScores, hitLabels);
  const plattLoss = logLoss(hitLabels, oofScores.map((score) => calibrate(platt, score)));
  const isotonicLoss = logLoss(hitLabels, oofScores.map((score) => calibrate(isotonic, score)));
  const chosenCalibrator = chooseCalibrator(plattLoss, isotonicLoss);
  const calibrators: Readonly<Record<'platt' | 'isotonic', Calibrator>> = { platt, isotonic };
  return {
    weights: channelWeightsOf(fitWeightVector(rows.map((row) => channelDesignOf(row.features)), hitLabels, fitOptions)),
    foldWeights,
    calibrator: calibrators[chosenCalibrator],
    folds,
    rows: rows.length,
    positives: hitLabels.filter((label) => label).length,
    oofLogLoss: { platt: plattLoss, isotonic: isotonicLoss },
    chosenCalibrator,
  };
}

/**
 * Read and validate a weights object from JSON.
 *
 * The bias and the 27 round-521 channel features are required; the round-522 `modelAuthored`
 * indicator and the 24 interactions default to zero when absent, so a policy frozen in round 521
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

/** Validate a frozen channel policy JSON object, so a malformed file is refused before a replay. */
export function channelPolicyFromJson(raw: unknown): ChannelPolicy {
  if (!isRecordLike(raw)) throw new Error('channel: not an object');
  const weights = channelWeightsFromJson(raw['weights']);
  const calibrator = calibratorFromJson(raw['calibrator'], 'channel');
  const preserveModelOrder = raw['preserveModelOrder'];
  if (typeof preserveModelOrder !== 'boolean') throw new Error('channel: preserveModelOrder must be a boolean');
  const modelOrder = raw['modelOrder'];
  if (modelOrder !== 'origin' && modelOrder !== 'score') throw new Error('channel: modelOrder must be origin or score');
  return {
    weights,
    calibrator,
    preserveModelOrder,
    modelOrder,
    dropSources: dropSourcesFromJson(raw['dropSources'], 'channel'),
    goldCountPrior: goldCountPriorFromJson(raw['goldCountPrior'], 'channel'),
  };
}
