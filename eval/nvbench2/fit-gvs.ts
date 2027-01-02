/**
 * Fitting and zero-call pricing of the fitted GVS policy (`gvs-fitted-policy`).
 *
 * Round 504 closed the default prior: the pool had headroom but the selector displaced verified
 * model charts and always filled three slots. This harness fits the policy inside dev only — the
 * logistic weights and the calibration map are trained on the chat-dev artifact, out-of-fold by
 * question — then prices three pre-registered roster variants on the dev arms before reading the
 * exploratory chat-test artifact. Gold is read here (labels for the fit and scoring for the
 * replay), never inside `core/`.
 *
 *   pnpm bench:nvbench2:fit-gvs --artifact <chat-dev.json> --confirm <reasoner-dev.json>
 *     --test <chat-test.json> --split dev --test-split test --cache <dir>
 *     --policy-out <policy.json> --report-out <report.json>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  applyChartConstraints,
  SHIPPED_CHART_CONSTRAINTS,
  type ChartConstraintId,
  type DraftChart,
  type DraftFieldTypes,
} from '@agentix-e/nl2charts-chart';
import { runIfEntry } from '../entry.js';
import { billOf } from '../price.js';
import { embeddingModeNames, isEmbeddingMode } from '../providers.js';
import { cacheDir, parseSplit, resolveTypes } from './check.js';
import {
  AGG_UNGROUNDED_VETO,
  GRADED_VETO_PENALTIES,
  UNGROUNDED_VETO,
  channelBasisOf,
  channelExtrasOf,
  channelFeaturesOf,
  fitChannelPolicy,
  type CandidateFeatureOptions,
  type ChannelPolicy,
  type ChannelTrainingRow,
  type ChannelWeights,
  type FittedChannelPolicy,
  type RankBandName,
} from './core/channel.js';
import { groundingOf } from './core/intent.js';
import { enumeratePoolFor } from './core/pool-mode.js';
import { chartTemplateOf, type ChartTemplateName } from './core/template.js';
import {
  fitPolicy,
  type Calibrator,
  type FittedPolicy,
  type SelectionPolicy,
  type TrainingRow,
} from './core/policy.js';
import { scoreCandidates } from './core/rank.js';
import {
  CANDIDATE_SOURCES,
  DEFAULT_WEIGHTS,
  type CandidateSource,
  type ChartDraft,
  type GroundingMap,
  type SchemaView,
  type VerifyCode,
  type Weights,
} from './core/types.js';
import {
  embeddingGroundings,
  embeddingProviderFromEnv,
  meteringEmbeddingProvider,
  type EmbeddingMeter,
  type MeteredEmbeddingProvider,
} from './embed-grounding.js';
import { compareCharts, preprocess, type Chart, type FieldTypes } from './judge.js';
import {
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  errorMessage,
  replayGvs,
  schemaOf,
  schemasOf,
  samplesFromArtifact,
  stdoutLogger,
  summaryLine,
  type FrozenSample,
  type PoolMode,
  type ReplayOptions,
  type ReplayReport,
} from './replay-gvs.js';

/** The training rows and the frozen gold-count prior the stopping rule needs. */
export interface TrainingSet {
  readonly rows: readonly TrainingRow[];
  readonly goldPrior: number;
}

/** Whether a preprocessed entry is a chart rather than the `null` a non-object becomes. */
function isChart(entry: Chart | null): entry is Chart {
  return entry !== null;
}

/**
 * Build the training rows from a frozen dev artifact: one row per verified candidate, with the
 * judge's own comparison as the hit label. The gold-count prior is the median number of
 * preprocessed gold charts of the fitting arm (3 on dev, mean 3.09). A supplied grounding list
 * (the embedding tier, aligned to `samples`) replaces the lexical grounding per question; a
 * missing entry falls back to the lexical tier, so the same function serves both modes.
 */
export function trainingSetOf(
  samples: readonly FrozenSample[],
  schemas: ReadonlyMap<string, SchemaView>,
  constraints: readonly ChartConstraintId[] = SHIPPED_CHART_CONSTRAINTS,
  groundings?: readonly GroundingMap[],
  poolMode: PoolMode = 'legacy',
): TrainingSet {
  const rows: TrainingRow[] = [];
  const goldCounts: number[] = [];
  samples.forEach((sample, question) => {
    const schema = schemaOf(schemas, sample.csv);
    const types = schema.types as FieldTypes;
    const grounding = groundings?.[question] ?? groundingOf(sample.question, schema);
    const modelCharts = constraints.length === 0
      ? sample.predictions
      : sample.predictions.map((chart) =>
        applyChartConstraints(chart as DraftChart, sample.question, types as DraftFieldTypes, constraints).chart);
    const pool = enumeratePoolFor(poolMode, {
      charts: modelCharts as readonly ChartDraft[],
      schema,
      grounding,
      question: sample.question,
    });
    const scored = scoreCandidates(pool, schema, grounding, DEFAULT_WEIGHTS, sample.question);
    const goldPre = preprocess(sample.golds, types).filter(isChart);
    goldCounts.push(goldPre.length);
    for (const entry of scored) {
      if (!entry.verdict.ok) continue;
      const pre = preprocess([entry.candidate.chart], types)[0];
      const hit = pre !== null && goldPre.some((gold) => compareCharts(pre, gold));
      rows.push({ question, features: entry.features, hit });
    }
  });
  const sorted = [...goldCounts].sort((left, right) => left - right);
  const goldPrior = sorted.length === 0 ? 0 : (sorted[Math.floor(sorted.length / 2)] as number);
  return { rows, goldPrior };
}

/** The embedding tier's provenance and spend for one fitting run. */
export interface FitEmbeddingInfo {
  readonly providerId: string;
  readonly model: string;
  readonly usage: EmbeddingMeter;
  /** Yuan at the published embedding price, or null when the provider's model is unpriced. */
  readonly costCny: number | null;
}

/** Snapshot the embedding tier's counters and price them against `eval/price.ts`. */
export function embeddingInfoOf(metered: MeteredEmbeddingProvider): FitEmbeddingInfo {
  const usage = metered.meter();
  const cost = billOf(metered.provider.model, { promptTokens: usage.promptTokens, completionTokens: 0 });
  return {
    providerId: metered.provider.id,
    model: metered.provider.model,
    usage,
    costCny: cost ?? null,
  };
}

/** The one-line log of the embedding spend: provider, model, counters and price when known. */
export function embeddingLine(info: FitEmbeddingInfo): string {
  const cost = info.costCny === null ? 'unpriced' : `CNY ${info.costCny.toFixed(4)}`;
  return `nvbench2 fit-gvs: embedding ${info.providerId}/${info.model} `
    + `calls ${String(info.usage.calls)} texts ${String(info.usage.texts)} `
    + `tokens ${String(info.usage.promptTokens)} cost ${cost}`;
}

/** The three pre-registered rosters, in the tie-break order of the protocol. */
export type RosterName = 'full' | 'preserve' | 'preserve-pruned';

export const ROSTER_NAMES: readonly RosterName[] = ['full', 'preserve', 'preserve-pruned'];

/** The roster decisions that a fitted policy carries beside its weights. */
export interface RosterOptions {
  readonly preserveModelOrder: boolean;
  readonly dropSources: readonly CandidateSource[];
}

/**
 * The roster options of one candidate name.
 *
 * `preserve-pruned` drops the `swap` and `transform` sources when the fitted model-support weight
 * is not positive: those edits are the ones whose only evidence is the model prior, so a fit that
 * does not reward that prior has no reason to price them.
 */
export function rosterOptionsOf(name: RosterName, weights: Weights): RosterOptions {
  if (name === 'full') return { preserveModelOrder: false, dropSources: [] };
  if (name === 'preserve') return { preserveModelOrder: true, dropSources: [] };
  return {
    preserveModelOrder: true,
    dropSources: weights.modelSupport > 0 ? [] : ['swap', 'transform'],
  };
}

/** Assemble a frozen selection policy around one set of weights and the fitted calibrator. */
function policyWith(
  fitted: FittedPolicy,
  name: RosterName,
  goldCountPrior: number,
  weights: Weights,
): SelectionPolicy {
  const roster = rosterOptionsOf(name, fitted.weights);
  return {
    weights,
    calibrator: fitted.calibrator,
    preserveModelOrder: roster.preserveModelOrder,
    dropSources: roster.dropSources,
    goldCountPrior,
  };
}

/** The frozen policy of one roster: final weights and the fitted calibrator. */
export function frozenPolicyOf(fitted: FittedPolicy, name: RosterName, goldCountPrior: number): SelectionPolicy {
  return policyWith(fitted, name, goldCountPrior, fitted.weights);
}

/** A resolver for the honest out-of-fold dev replay: each question is scored by the fold that excluded it. */
export function foldPolicyResolverOf(
  fitted: FittedPolicy,
  name: RosterName,
  goldCountPrior: number,
): (questionIndex: number) => SelectionPolicy {
  return (questionIndex) => policyWith(
    fitted,
    name,
    goldCountPrior,
    fitted.foldWeights[questionIndex % fitted.folds] as Weights,
  );
}

/** One roster's price on the dev arms. */
export interface RosterPrice<N extends string = RosterName> {
  readonly name: N;
  readonly fitDev: ReplayReport;
  readonly confirmDev: ReplayReport | undefined;
  readonly meanDeltaPp: number;
}

/** The F1@3 delta of one replay, in percentage points. */
function deltaPpOf(report: ReplayReport): number {
  return (report.delta.f1['3'] as number) * 100;
}

/**
 * Price one roster on the dev arms: out-of-fold on the fitting arm, frozen weights on the
 * confirmatory dev arm when one is supplied. The mean of the available deltas ranks the roster.
 */
export async function priceRoster(
  name: RosterName,
  fitted: FittedPolicy,
  goldCountPrior: number,
  fitSamples: readonly FrozenSample[],
  confirmSamples: readonly FrozenSample[] | undefined,
  schemas: ReadonlyMap<string, SchemaView>,
  options: Omit<ReplayOptions, 'policy'> = {},
): Promise<RosterPrice> {
  const oof = await replayGvs(fitSamples, schemas, {
    ...options,
    policy: foldPolicyResolverOf(fitted, name, goldCountPrior),
  });
  const confirm = confirmSamples === undefined
    ? undefined
    : await replayGvs(confirmSamples, schemas, {
      ...options,
      policy: frozenPolicyOf(fitted, name, goldCountPrior),
    });
  const deltas = [deltaPpOf(oof), ...(confirm === undefined ? [] : [deltaPpOf(confirm)])];
  const meanDeltaPp = deltas.reduce((sum, value) => sum + value, 0) / deltas.length;
  return { name, fitDev: oof, confirmDev: confirm, meanDeltaPp };
}

/** Choose the roster with the highest mean dev delta; ties keep the earlier (simpler) roster. */
export function chooseRoster<N extends string>(prices: readonly RosterPrice<N>[]): N {
  if (prices.length === 0) throw new Error('fit-gvs: no roster prices to choose from');
  let best = prices[0] as RosterPrice<N>;
  for (const price of prices.slice(1)) {
    if (price.meanDeltaPp > best.meanDeltaPp) best = price;
  }
  return best.name;
}

/** The four pre-registered channel-policy rosters (round 521). */
export type ChannelRosterName = 'full' | 'preserve' | 'preserve-score' | 'model-rerank';

export const CHANNEL_ROSTER_NAMES: readonly ChannelRosterName[] = ['full', 'preserve', 'preserve-score', 'model-rerank'];

/** Every non-model candidate source, which the `model-rerank` roster drops. */
export const CHANNEL_EDIT_SOURCES: readonly CandidateSource[] = CANDIDATE_SOURCES.filter((source) => source !== 'model');

/**
 * The pre-registered probability-floor grid of round 525: the calibrated hit probability below
 * which a verified candidate is refused as a slot filler. The floor is chosen by the chat-dev
 * out-of-fold replay alone (`full` roster) and then frozen for every roster price.
 */
export const CHANNEL_PROBABILITY_FLOORS = [0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12] as const;

/** One floor's out-of-fold reading on the fitting arm. */
export interface FloorPrice {
  readonly floor: number;
  readonly f1: number;
}

/** The chosen floor and every grid point's reading. */
export interface FloorChoice {
  readonly floor: number;
  readonly prices: readonly FloorPrice[];
}

/**
 * The pre-registered overlap-discount exponent grid of round 526: the selection gain is
 * `p * (1 - overlap)^exponent`; 1 is the round-504 factor and 0 ranks by calibrated probability.
 */
export const CHANNEL_OVERLAP_EXPONENTS = [0, 0.25, 0.5, 0.75, 1] as const;

/** The chosen exponent together with the floor choice fitted at that exponent. */
export interface ExponentChoice {
  readonly exponent: number;
  readonly floor: FloorChoice;
}

/**
 * The channel arms beside the control; each arm is one selectable mechanism. Round 526's four
 * arms were priced on the default selection gain; round 527 added three arms on the champion base
 * (`ARM_BASE_EXPONENT`: overlap exponent 0 with the floor grid), testing template calibration,
 * per-source calibration and the verifier-warning indicators on top of it; round 528 adds three
 * arms on the per-source champion base: joint source-by-template calibration, per-source choice
 * between Platt and isotonic, and verifier-warning times model interactions.
 */
export const CHANNEL_ARMS = [
  'control', 'template-calibration', 'overlap-exponent', 'origin-rank',
  'template-calibration-zero', 'source-calibration-zero', 'warn-features-zero',
  'source-template-calibration-zero', 'source-best-calibration-zero', 'warn-interaction-zero',
  'source-beta-calibration-zero', 'source-shrink-calibration-zero', 'rank-band-calibration-zero',
  'expected-f1-cutoff-zero', 'source-ensemble-calibration-zero', 'veto-agg-ungrounded-zero',
  'veto-all-ungrounded-zero', 'veto-ensemble-zero', 'veto-aware-calibration-zero',
  'veto-ensemble-aware-zero', 'veto-graded-zero', 'veto-ensemble-margin-zero',
  'support-basis-zero', 'query-basis-zero', 'query-basis-dedup', 'query-basis-rescue',
  'query-basis-pairwise', 'query-basis-hybrid',
] as const;

export type ChannelArmName = (typeof CHANNEL_ARMS)[number];

/** The overlap exponent each zero-base arm prices on: the champion's zero exponent. */
export const ARM_BASE_EXPONENT: Partial<Record<ChannelArmName, number>> = {
  'template-calibration-zero': 0,
  'source-calibration-zero': 0,
  'warn-features-zero': 0,
  'source-template-calibration-zero': 0,
  'source-best-calibration-zero': 0,
  'warn-interaction-zero': 0,
  'source-beta-calibration-zero': 0,
  'source-shrink-calibration-zero': 0,
  'rank-band-calibration-zero': 0,
  'expected-f1-cutoff-zero': 0,
  'source-ensemble-calibration-zero': 0,
  'veto-agg-ungrounded-zero': 0,
  'veto-all-ungrounded-zero': 0,
  'veto-ensemble-zero': 0,
  'veto-aware-calibration-zero': 0,
  'veto-ensemble-aware-zero': 0,
  'veto-graded-zero': 0,
  'veto-ensemble-margin-zero': 0,
  'support-basis-zero': 0,
  'query-basis-zero': 0,
  'query-basis-dedup': 0,
  'query-basis-rescue': 0,
  'query-basis-pairwise': 0,
  'query-basis-hybrid': 0,
};

/** What one channel arm turns on beside the shared composed-pool channel fit. */
export interface ChannelArmSetup {
  /** Overlap exponent of the arm; undefined lets the selection keep the round-504 factor. */
  readonly baseExponent?: number;
  readonly includeOriginRank: boolean;
  readonly includeWarnFeatures: boolean;
  readonly includeWarnInteractions: boolean;
  /** Fill the 21 round-534 support features in the training rows and replays. */
  readonly supportFeatures?: boolean;
  /** Fill the 48 round-534 query-relative features in the training rows and replays. */
  readonly queryFeatures?: boolean;
  readonly fitOptions: {
    readonly templateCalibration?: boolean;
    readonly sourceCalibration?: boolean | 'best' | 'best-beta' | 'shrunk' | 'best-ensemble';
    readonly sourceTemplateCalibration?: boolean;
    readonly rankBandCalibration?: boolean;
    readonly expectedF1Cutoff?: boolean;
    readonly vetoWarnings?: readonly VerifyCode[];
    readonly vetoAwareCalibration?: boolean;
    readonly vetoPenalties?: Partial<Record<VerifyCode, number>>;
    readonly ensembleMargin?: number | 'fit';
    readonly supportFeatures?: boolean;
    readonly queryFeatures?: boolean;
    readonly dedupeFallback?: boolean;
    readonly rescueVerified?: boolean;
    readonly weightObjective?: 'pointwise' | 'pairwise' | 'hybrid';
  };
}

/** The single place that maps an arm name onto its training flags, fit options and base exponent. */
export function channelArmSetup(arm: ChannelArmName): ChannelArmSetup {
  const baseExponent = ARM_BASE_EXPONENT[arm];
  const rescueBase = arm === 'query-basis-rescue' || arm === 'query-basis-pairwise' || arm === 'query-basis-hybrid';
  const dedupeBase = arm === 'query-basis-dedup' || rescueBase;
  const queryArm = arm === 'query-basis-zero' || dedupeBase;
  return {
    ...(baseExponent === undefined ? {} : { baseExponent }),
    includeOriginRank: arm === 'origin-rank',
    includeWarnFeatures: arm === 'warn-features-zero' || arm === 'warn-interaction-zero',
    includeWarnInteractions: arm === 'warn-interaction-zero',
    ...(arm === 'support-basis-zero' || queryArm ? { supportFeatures: true } : {}),
    ...(queryArm ? { queryFeatures: true } : {}),
    fitOptions: {
      ...(arm === 'template-calibration' || arm === 'template-calibration-zero'
        ? { templateCalibration: true }
        : {}),
      ...(arm === 'source-calibration-zero'
        || arm === 'source-template-calibration-zero'
        || arm === 'warn-interaction-zero'
        ? { sourceCalibration: true }
        : {}),
      ...(arm === 'source-best-calibration-zero' ? { sourceCalibration: 'best' as const } : {}),
      ...(arm === 'source-template-calibration-zero' ? { sourceTemplateCalibration: true } : {}),
      ...(arm === 'source-beta-calibration-zero' ? { sourceCalibration: 'best-beta' as const } : {}),
      ...(arm === 'source-shrink-calibration-zero' ? { sourceCalibration: 'shrunk' as const } : {}),
      ...(arm === 'rank-band-calibration-zero'
        ? { sourceCalibration: 'best' as const, rankBandCalibration: true }
        : {}),
      ...(arm === 'expected-f1-cutoff-zero'
        ? { sourceCalibration: 'best-beta' as const, expectedF1Cutoff: true }
        : {}),
      ...(arm === 'source-ensemble-calibration-zero'
        ? { sourceCalibration: 'best-ensemble' as const }
        : {}),
      ...(arm === 'veto-agg-ungrounded-zero'
        ? { sourceCalibration: 'best-beta' as const, vetoWarnings: AGG_UNGROUNDED_VETO }
        : {}),
      ...(arm === 'veto-all-ungrounded-zero'
        ? { sourceCalibration: 'best-beta' as const, vetoWarnings: UNGROUNDED_VETO }
        : {}),
      ...(arm === 'veto-ensemble-zero'
        ? { sourceCalibration: 'best-ensemble' as const, vetoWarnings: AGG_UNGROUNDED_VETO }
        : {}),
      ...(arm === 'veto-aware-calibration-zero'
        ? {
          sourceCalibration: 'best-beta' as const,
          vetoWarnings: AGG_UNGROUNDED_VETO,
          vetoAwareCalibration: true,
        }
        : {}),
      ...(arm === 'veto-ensemble-aware-zero' || arm === 'support-basis-zero' || queryArm
        ? {
          sourceCalibration: 'best-ensemble' as const,
          vetoWarnings: AGG_UNGROUNDED_VETO,
          vetoAwareCalibration: true,
          ...(arm === 'support-basis-zero' || queryArm ? { supportFeatures: true } : {}),
          ...(queryArm ? { queryFeatures: true } : {}),
          ...(dedupeBase ? { dedupeFallback: true } : {}),
          ...(rescueBase ? { rescueVerified: true } : {}),
          ...(arm === 'query-basis-pairwise' ? { weightObjective: 'pairwise' as const } : {}),
          ...(arm === 'query-basis-hybrid' ? { weightObjective: 'hybrid' as const } : {}),
        }
        : {}),
      ...(arm === 'veto-graded-zero'
        ? {
          sourceCalibration: 'best-beta' as const,
          vetoWarnings: AGG_UNGROUNDED_VETO,
          vetoPenalties: GRADED_VETO_PENALTIES,
        }
        : {}),
      ...(arm === 'veto-ensemble-margin-zero'
        ? {
          sourceCalibration: 'best-ensemble' as const,
          vetoWarnings: AGG_UNGROUNDED_VETO,
          ensembleMargin: 'fit' as const,
        }
        : {}),
    },
  };
}

/**
 * Price every grid floor on the chat-dev out-of-fold replay of the `full` roster and choose the
 * highest F1@3; an exact tie keeps the larger floor, which selects fewer charts.
 */
export async function chooseProbabilityFloor(
  fitted: FittedChannelPolicy,
  goldCountPrior: number,
  fitSamples: readonly FrozenSample[],
  schemas: ReadonlyMap<string, SchemaView>,
  options: Omit<ReplayOptions, 'policy' | 'channelPolicy'> = {},
  overlapExponent?: number,
): Promise<FloorChoice> {
  const prices: FloorPrice[] = [];
  for (const floor of CHANNEL_PROBABILITY_FLOORS) {
    const report = await replayGvs(fitSamples, schemas, {
      ...options,
      channelPolicy: foldChannelPolicyResolverOf(fitted, 'full', goldCountPrior, floor, overlapExponent),
    });
    prices.push({ floor, f1: report.gvs.f1['3'] as number });
  }
  let chosen = prices[0] as FloorPrice;
  for (const price of prices.slice(1)) {
    if (price.f1 > chosen.f1 || (price.f1 === chosen.f1 && price.floor > chosen.floor)) chosen = price;
  }
  return { floor: chosen.floor, prices };
}

/**
 * Price the pre-registered exponent grid: for each exponent fit its floor out-of-fold on chat-dev
 * and keep the highest F1@3; an exact tie keeps the larger exponent, then the larger floor.
 */
export async function chooseOverlapExponent(
  fitted: FittedChannelPolicy,
  goldCountPrior: number,
  fitSamples: readonly FrozenSample[],
  schemas: ReadonlyMap<string, SchemaView>,
  options: Omit<ReplayOptions, 'policy' | 'channelPolicy'> = {},
): Promise<ExponentChoice> {
  let best: ExponentChoice | undefined;
  for (const exponent of CHANNEL_OVERLAP_EXPONENTS) {
    const floor = await chooseProbabilityFloor(fitted, goldCountPrior, fitSamples, schemas, options, exponent);
    const bestF1 = floor.prices.find((price) => price.floor === floor.floor)?.f1 as number;
    if (best === undefined) {
      best = { exponent, floor };
      continue;
    }
    const incumbentF1 = best.floor.prices.find((price) => price.floor === best?.floor.floor)?.f1 as number;
    if (bestF1 > incumbentF1 || (bestF1 === incumbentF1 && exponent > best.exponent)) best = { exponent, floor };
  }
  return best as ExponentChoice;
}

/** The round-507 dev gate the channel policy is held to, pre-registered unchanged in round 521. */
export const CHANNEL_DEV_MIN_DELTA = 0.02;
export const CHANNEL_DEV_ALPHA = 0.05;

/**
 * Whether one priced channel roster clears the pre-registered dev gate.
 *
 * The chat-dev out-of-fold delta must be non-negative and the untouched reasoner-dev replay must
 * clear delta >= +2.0pp with a strictly positive paired bootstrap lower bound, exact McNemar
 * p < 0.05 and more wins than losses. A roster failing any clause is not promotable; selecting the
 * highest mean delta among all rosters could otherwise freeze a high-variance reading whose own
 * gate rejects it.
 */
export function channelRosterClearsDevGate(price: RosterPrice<ChannelRosterName>): boolean {
  const confirm = price.confirmDev;
  if (confirm === undefined) return false;
  return (price.fitDev.delta.f1['3'] as number) >= 0
    && (confirm.delta.f1['3'] as number) >= CHANNEL_DEV_MIN_DELTA
    && confirm.delta.ci95.lower > 0
    && confirm.delta.mcnemarP < CHANNEL_DEV_ALPHA
    && confirm.delta.discordant.gvsOnly > confirm.delta.discordant.baselineOnly;
}

/**
 * Choose a channel roster: the highest mean dev delta among the rosters that clear the dev gate,
 * or the highest mean delta overall when none clears (the gate then fails as written).
 */
export function chooseChannelRoster(prices: readonly RosterPrice<ChannelRosterName>[]): ChannelRosterName {
  if (prices.length === 0) throw new Error('fit-gvs: no roster prices to choose from');
  const eligible = prices.filter(channelRosterClearsDevGate);
  return chooseRoster(eligible.length > 0 ? eligible : prices);
}

/** The roster decisions a channel policy carries beside its weights. */
export interface ChannelRosterOptions {
  readonly preserveModelOrder: boolean;
  readonly modelOrder: 'origin' | 'score';
  readonly dropSources: readonly CandidateSource[];
}

/** The decision triple of one channel roster: model order, rerank, and the dropped sources. */
export function channelRosterOptionsOf(name: ChannelRosterName): ChannelRosterOptions {
  if (name === 'full') return { preserveModelOrder: false, modelOrder: 'origin', dropSources: [] };
  if (name === 'preserve') return { preserveModelOrder: true, modelOrder: 'origin', dropSources: [] };
  if (name === 'preserve-score') return { preserveModelOrder: true, modelOrder: 'score', dropSources: [] };
  return { preserveModelOrder: true, modelOrder: 'score', dropSources: CHANNEL_EDIT_SOURCES };
}

/** The channel training rows and gold-count prior from a frozen dev artifact. */
export function channelTrainingSetOf(
  samples: readonly FrozenSample[],
  schemas: ReadonlyMap<string, SchemaView>,
  constraints: readonly ChartConstraintId[] = SHIPPED_CHART_CONSTRAINTS,
  groundings?: readonly GroundingMap[],
  poolMode: PoolMode = 'legacy',
  includeOriginRank = false,
  includeWarnFeatures = false,
  includeWarnInteractions = false,
  featureOptions: CandidateFeatureOptions = {},
): { readonly rows: readonly ChannelTrainingRow[]; readonly goldPrior: number } {
  const rows: ChannelTrainingRow[] = [];
  const goldCounts: number[] = [];
  samples.forEach((sample, question) => {
    const schema = schemaOf(schemas, sample.csv);
    const types = schema.types as FieldTypes;
    const grounding = groundings?.[question] ?? groundingOf(sample.question, schema);
    const modelCharts = constraints.length === 0
      ? sample.predictions
      : sample.predictions.map((chart) =>
        applyChartConstraints(chart as DraftChart, sample.question, types as DraftFieldTypes, constraints).chart);
    const pool = enumeratePoolFor(poolMode, {
      charts: modelCharts as readonly ChartDraft[],
      schema,
      grounding,
      question: sample.question,
    });
    const scored = scoreCandidates(pool, schema, grounding, DEFAULT_WEIGHTS, sample.question);
    const goldPre = preprocess(sample.golds, types).filter(isChart);
    goldCounts.push(goldPre.length);
    const channelFeatures = scored.map((entry) =>
      channelFeaturesOf(entry.candidate, schema, grounding, sample.question));
    const extras = channelExtrasOf(
      scored.map((entry, index) => ({
        candidate: entry.candidate,
        verdict: entry.verdict,
        features: channelFeatures[index] as (typeof channelFeatures)[number],
      })),
      grounding,
      sample.question,
      featureOptions,
    );
    for (const [index, entry] of scored.entries()) {
      if (!entry.verdict.ok) continue;
      const pre = preprocess([entry.candidate.chart], types)[0];
      const hit = pre !== null && goldPre.some((gold) => compareCharts(pre, gold));
      const template = chartTemplateOf(entry.candidate.chart, schema);
      const block = extras[index] as (typeof extras)[number];
      rows.push({
        question,
        features: channelBasisOf(
          channelFeatures[index] as (typeof channelFeatures)[number],
          entry.candidate.source === 'model' ? 1 : 0,
          entry.candidate.source,
          includeOriginRank ? entry.candidate.originRank : undefined,
          includeWarnFeatures || includeWarnInteractions ? entry.verdict.codes : undefined,
          includeWarnInteractions,
          block.support,
          block.query,
        ),
        hit,
        source: entry.candidate.source,
        ...(template === undefined ? {} : { template }),
        codes: entry.verdict.codes,
      });
    }
  });
  const sorted = [...goldCounts].sort((left, right) => left - right);
  const goldPrior = sorted.length === 0 ? 0 : (sorted[Math.floor(sorted.length / 2)] as number);
  return { rows, goldPrior };
}

/** The frozen channel policy of one roster: fitted weights, the fitted calibrator and an optional floor. */
export function frozenChannelPolicyOf(
  fitted: FittedChannelPolicy,
  name: ChannelRosterName,
  goldCountPrior: number,
  probabilityFloor?: number,
  overlapExponent?: number,
): ChannelPolicy {
  const roster = channelRosterOptionsOf(name);
  return {
    weights: fitted.weights,
    calibrator: fitted.calibrator,
    preserveModelOrder: roster.preserveModelOrder,
    modelOrder: roster.modelOrder,
    dropSources: roster.dropSources,
    goldCountPrior,
    ...(probabilityFloor === undefined ? {} : { probabilityFloor }),
    ...(overlapExponent === undefined ? {} : { overlapExponent }),
    ...(fitted.templateCalibrators === undefined ? {} : { templateCalibrators: fitted.templateCalibrators }),
    ...(fitted.sourceCalibrators === undefined ? {} : { sourceCalibrators: fitted.sourceCalibrators }),
    ...(fitted.sourceTemplateCalibrators === undefined ? {} : { sourceTemplateCalibrators: fitted.sourceTemplateCalibrators }),
    ...(fitted.rankBandCalibrators === undefined ? {} : { rankBandCalibrators: fitted.rankBandCalibrators }),
    ...(fitted.sourceShrinkLambda === undefined ? {} : { sourceShrinkLambda: fitted.sourceShrinkLambda }),
    ...(fitted.expectedF1Cutoff === undefined ? {} : { expectedF1Cutoff: fitted.expectedF1Cutoff }),
    ...(fitted.vetoWarnings === undefined ? {} : { vetoWarnings: fitted.vetoWarnings }),
    ...(fitted.vetoAwareCalibration === undefined ? {} : { vetoAwareCalibration: fitted.vetoAwareCalibration }),
    ...(fitted.vetoPenalties === undefined ? {} : { vetoPenalties: fitted.vetoPenalties }),
    ...(fitted.ensembleMargin === undefined ? {} : { ensembleMargin: fitted.ensembleMargin }),
    ...(fitted.supportFeatures === undefined ? {} : { supportFeatures: fitted.supportFeatures }),
    ...(fitted.queryFeatures === undefined ? {} : { queryFeatures: fitted.queryFeatures }),
    ...(fitted.dedupeFallback === undefined ? {} : { dedupeFallback: fitted.dedupeFallback }),
    ...(fitted.rescueVerified === undefined ? {} : { rescueVerified: fitted.rescueVerified }),
    ...(fitted.weightObjective === undefined ? {} : { weightObjective: fitted.weightObjective }),
  };
}

/** A resolver for the honest out-of-fold dev replay: each question is scored by the fold that excluded it. */
export function foldChannelPolicyResolverOf(
  fitted: FittedChannelPolicy,
  name: ChannelRosterName,
  goldCountPrior: number,
  probabilityFloor?: number,
  overlapExponent?: number,
): (questionIndex: number) => ChannelPolicy {
  return (questionIndex) => {
    const roster = channelRosterOptionsOf(name);
    return {
      weights: fitted.foldWeights[questionIndex % fitted.folds] as ChannelWeights,
      calibrator: fitted.calibrator,
      preserveModelOrder: roster.preserveModelOrder,
      modelOrder: roster.modelOrder,
      dropSources: roster.dropSources,
      goldCountPrior,
      ...(probabilityFloor === undefined ? {} : { probabilityFloor }),
      ...(overlapExponent === undefined ? {} : { overlapExponent }),
      ...(fitted.templateCalibrators === undefined ? {} : { templateCalibrators: fitted.templateCalibrators }),
      ...(fitted.sourceCalibrators === undefined ? {} : { sourceCalibrators: fitted.sourceCalibrators }),
      ...(fitted.sourceTemplateCalibrators === undefined ? {} : { sourceTemplateCalibrators: fitted.sourceTemplateCalibrators }),
      ...(fitted.rankBandCalibrators === undefined ? {} : { rankBandCalibrators: fitted.rankBandCalibrators }),
      ...(fitted.sourceShrinkLambda === undefined ? {} : { sourceShrinkLambda: fitted.sourceShrinkLambda }),
      ...(fitted.expectedF1Cutoff === undefined ? {} : { expectedF1Cutoff: fitted.expectedF1Cutoff }),
      ...(fitted.vetoWarnings === undefined ? {} : { vetoWarnings: fitted.vetoWarnings }),
      ...(fitted.vetoAwareCalibration === undefined ? {} : { vetoAwareCalibration: fitted.vetoAwareCalibration }),
      ...(fitted.vetoPenalties === undefined ? {} : { vetoPenalties: fitted.vetoPenalties }),
      ...(fitted.ensembleMargin === undefined ? {} : { ensembleMargin: fitted.ensembleMargin }),
      ...(fitted.supportFeatures === undefined ? {} : { supportFeatures: fitted.supportFeatures }),
      ...(fitted.queryFeatures === undefined ? {} : { queryFeatures: fitted.queryFeatures }),
      ...(fitted.dedupeFallback === undefined ? {} : { dedupeFallback: fitted.dedupeFallback }),
      ...(fitted.rescueVerified === undefined ? {} : { rescueVerified: fitted.rescueVerified }),
      ...(fitted.weightObjective === undefined ? {} : { weightObjective: fitted.weightObjective }),
    };
  };
}

/** Price one channel roster on the dev arms: OOF on the fit arm, frozen weights on the confirm arm. */
export async function priceChannelRoster(
  name: ChannelRosterName,
  fitted: FittedChannelPolicy,
  goldCountPrior: number,
  fitSamples: readonly FrozenSample[],
  confirmSamples: readonly FrozenSample[] | undefined,
  schemas: ReadonlyMap<string, SchemaView>,
  options: Omit<ReplayOptions, 'policy' | 'channelPolicy'> = {},
  probabilityFloor?: number,
  overlapExponent?: number,
): Promise<RosterPrice<ChannelRosterName>> {
  const oof = await replayGvs(fitSamples, schemas, {
    ...options,
    channelPolicy: foldChannelPolicyResolverOf(fitted, name, goldCountPrior, probabilityFloor, overlapExponent),
  });
  const confirm = confirmSamples === undefined
    ? undefined
    : await replayGvs(confirmSamples, schemas, {
      ...options,
      channelPolicy: frozenChannelPolicyOf(fitted, name, goldCountPrior, probabilityFloor, overlapExponent),
    });
  const deltas = [deltaPpOf(oof), ...(confirm === undefined ? [] : [deltaPpOf(confirm)])];
  const meanDeltaPp = deltas.reduce((sum, value) => sum + value, 0) / deltas.length;
  return { name, fitDev: oof, confirmDev: confirm, meanDeltaPp };
}

/** Arguments of the fitting CLI. */
export interface FitArgs {
  readonly artifact: string;
  readonly pool: PoolMode;
  readonly selector: 'base' | 'channel';
  readonly arm: ChannelArmName;
  readonly confirm?: string;
  readonly test?: string;
  readonly split: string;
  readonly testSplit: string;
  readonly embedding: string;
  readonly cache?: string;
  readonly policyOut?: string;
  readonly reportOut?: string;
  readonly resamples: number;
  readonly seed: number;
  readonly folds: number;
  readonly iterations?: number;
}

/** Parse one integer flag, refusing a non-integer or out-of-range value. */
function integerFlag(flag: string, value: string, minimum: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(`nvbench2 fit-gvs: ${flag} must be an integer >= ${String(minimum)}; got '${value}'`);
  }
  return parsed;
}

/** Parse the fitting CLI flags, refusing anything else. */
export function parseArgs(argv: readonly string[]): FitArgs {
  let artifact: string | undefined;
  let pool: PoolMode = 'legacy';
  let selector: 'base' | 'channel' = 'base';
  let arm: ChannelArmName = 'control';
  let confirm: string | undefined;
  let test: string | undefined;
  let split = 'dev';
  let testSplit = 'test';
  let embedding = 'off';
  let cache: string | undefined;
  let policyOut: string | undefined;
  let reportOut: string | undefined;
  let resamples = DEFAULT_RESAMPLES;
  let seed = DEFAULT_SEED;
  let folds = 5;
  let iterations: number | undefined;
  const flags = [
    '--artifact', '--pool', '--selector', '--arm', '--confirm', '--test', '--split', '--test-split', '--embedding', '--cache',
    '--policy-out', '--report-out', '--resamples', '--seed', '--folds', '--iterations',
  ];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !flags.includes(flag)) {
      throw new Error(`nvbench2 fit-gvs: bad argument '${String(flag)}' (usage: --artifact <path> [--confirm <path>] [--test <path>] --split dev --test-split test --embedding off|auto|config|hash|<profile> --cache <dir> --policy-out <path> --report-out <path> --resamples <n> --seed <n> --folds <n> [--iterations <n>])`);
    }
    if (flag === '--artifact') artifact = value;
    else if (flag === '--pool') {
      if (value !== 'legacy' && value !== 'wide' && value !== 'composed' && value !== 'complete' && value !== 'complete-filter') {
        throw new Error(`nvbench2 fit-gvs: --pool must be legacy, wide, composed, complete or complete-filter; got '${value}'`);
      }
      pool = value;
    } else if (flag === '--selector') {
      if (value !== 'base' && value !== 'channel') {
        throw new Error(`nvbench2 fit-gvs: --selector must be base or channel; got '${value}'`);
      }
      selector = value;
    } else if (flag === '--arm') {
      if (!(CHANNEL_ARMS as readonly string[]).includes(value)) {
        throw new Error(`nvbench2 fit-gvs: --arm must be one of ${CHANNEL_ARMS.join(', ')}; got '${value}'`);
      }
      arm = value as ChannelArmName;
    } else if (flag === '--confirm') confirm = value;
    else if (flag === '--test') test = value;
    else if (flag === '--split') split = value;
    else if (flag === '--test-split') testSplit = value;
    else if (flag === '--cache') cache = value;
    else if (flag === '--policy-out') policyOut = value;
    else if (flag === '--report-out') reportOut = value;
    else if (flag === '--resamples') resamples = integerFlag(flag, value, 1);
    else if (flag === '--seed') seed = integerFlag(flag, value, 0);
    else if (flag === '--embedding') {
      if (!isEmbeddingMode(value)) {
        throw new Error(`nvbench2 fit-gvs: --embedding must be one of ${embeddingModeNames().join(', ')}; got '${value}'`);
      }
      embedding = value;
    } else if (flag === '--folds') folds = integerFlag(flag, value, 2);
    else iterations = integerFlag(flag, value, 1);
  }
  if (artifact === undefined) throw new Error('nvbench2 fit-gvs: --artifact is required');
  return {
    artifact,
    pool,
    selector,
    arm,
    ...(confirm === undefined ? {} : { confirm }),
    ...(test === undefined ? {} : { test }),
    split,
    testSplit,
    embedding,
    ...(cache === undefined ? {} : { cache }),
    ...(policyOut === undefined ? {} : { policyOut }),
    ...(reportOut === undefined ? {} : { reportOut }),
    resamples,
    seed,
    folds,
    ...(iterations === undefined ? {} : { iterations }),
  };
}

/** Read a split's schema map from the cache, refusing a cold split. */
function loadSchemas(cache: string, split: string, types: ReturnType<typeof resolveTypes>): Map<string, SchemaView> {
  const path = `${cache}/${split}.json`;
  if (!existsSync(path)) throw new Error(`split is cold: ${path} — run \`node eval/nvbench2/fetch.mjs\``);
  return schemasOf(parseSplit(readFileSync(path, 'utf8')), types);
}

/**
 * Run the fitting CLI: fit on the dev artifact, price the rosters on the dev arms, freeze the
 * chosen policy and optionally report the exploratory test replay.
 *
 * Exit codes: 0 measured, 2 unreadable input or bad arguments.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = stdoutLogger,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  try {
    const args = parseArgs(argv);
    const cache = cacheDir(args.cache);
    const typesPath = `${cache}/metadata.json`;
    if (!existsSync(typesPath)) throw new Error(`metadata is cold: ${typesPath} — run fetch and metadata.py first`);
    const types = resolveTypes(JSON.parse(readFileSync(typesPath, 'utf8')));
    const devSchemas = loadSchemas(cache, args.split, types);
    const fitSamples = samplesFromArtifact(JSON.parse(readFileSync(args.artifact, 'utf8')));
    const confirmSamples = args.confirm === undefined
      ? undefined
      : samplesFromArtifact(JSON.parse(readFileSync(args.confirm, 'utf8')));
    const testSchemas = args.test === undefined ? undefined : loadSchemas(cache, args.testSplit, types);
    const testSamples = args.test === undefined
      ? undefined
      : samplesFromArtifact(JSON.parse(readFileSync(args.test, 'utf8')));
    // The embedding tier grounds the training rows and every replay from one provider instance:
    // the provider's cache wrapper makes the repeats free, so the fit and the six priced replays
    // pay for each question and column phrase once.
    const provider = args.embedding === 'off'
      ? undefined
      : embeddingProviderFromEnv({ ...env, NVBENCH2_EMBEDDING: args.embedding });
    const metered = provider === undefined ? undefined : meteringEmbeddingProvider(provider);
    const fitGroundings = metered === undefined
      ? undefined
      : await embeddingGroundings(
        fitSamples.map((sample) => ({ question: sample.question, schema: schemaOf(devSchemas, sample.csv) })),
        metered.provider,
      );
    const replayOptions = {
      resamples: args.resamples,
      seed: args.seed,
      pool: args.pool,
      ...(metered === undefined ? {} : { provider: metered.provider }),
    };
    let fittedSummary: {
      readonly rows: number;
      readonly positives: number;
      readonly folds: number;
      readonly weights: Weights | ChannelWeights;
      readonly calibrator: Calibrator;
      readonly oofLogLoss: { readonly platt: number; readonly isotonic: number };
      readonly chosenCalibrator: 'platt' | 'isotonic';
    };
    let goldPrior: number;
    let prices: RosterPrice<string>[];
    let chosen: string;
    let policyJson: Record<string, unknown>;
    let testOptions: ReplayOptions;
    let floorChoice: FloorChoice | undefined;
    let exponentChoice: ExponentChoice | undefined;
    let fittedTemplateTemplates: readonly ChartTemplateName[] | undefined;
    let fittedSourceSources: readonly CandidateSource[] | undefined;
    let fittedSourceTemplates: readonly string[] | undefined;
    let fittedRankBands: readonly string[] | undefined;
    let fittedShrinkLambda: number | undefined;
    let channelCutoff: boolean | undefined;
    let channelVetoes: readonly VerifyCode[] | undefined;
    let channelVetoAware: boolean | undefined;
    let channelVetoCalibrationRows: number | undefined;
    let channelVetoPenalties: Partial<Record<VerifyCode, number>> | undefined;
    let channelEnsembleMargin: number | undefined;
    let channelSupportFeatures: boolean | undefined;
    let channelQueryFeatures: boolean | undefined;
    let channelDedupeFallback: boolean | undefined;
    let channelRescueVerified: boolean | undefined;
    let channelWeightObjective: 'pointwise' | 'pairwise' | 'hybrid' | undefined;
    let baseExponent: number | undefined;
    if (args.selector === 'channel') {
      const setup = channelArmSetup(args.arm);
      baseExponent = setup.baseExponent;
      const set = channelTrainingSetOf(
        fitSamples,
        devSchemas,
        SHIPPED_CHART_CONSTRAINTS,
        fitGroundings,
        args.pool,
        setup.includeOriginRank,
        setup.includeWarnFeatures,
        setup.includeWarnInteractions,
        { support: setup.supportFeatures === true, query: setup.queryFeatures === true },
      );
      const fitted = fitChannelPolicy(set.rows, {
        folds: args.folds,
        ...(args.iterations === undefined ? {} : { iterations: args.iterations }),
        ...setup.fitOptions,
      });
      if (args.arm === 'overlap-exponent') {
        exponentChoice = await chooseOverlapExponent(fitted, set.goldPrior, fitSamples, devSchemas, replayOptions);
        floorChoice = exponentChoice.floor;
      } else if (fitted.expectedF1Cutoff !== true) {
        floorChoice = await chooseProbabilityFloor(fitted, set.goldPrior, fitSamples, devSchemas, replayOptions, baseExponent);
      }
      const exponent = exponentChoice === undefined ? baseExponent : exponentChoice.exponent;
      const channelPrices: RosterPrice<ChannelRosterName>[] = [];
      for (const name of CHANNEL_ROSTER_NAMES) {
        channelPrices.push(await priceChannelRoster(
          name,
          fitted,
          set.goldPrior,
          fitSamples,
          confirmSamples,
          devSchemas,
          replayOptions,
          floorChoice === undefined ? undefined : floorChoice.floor,
          exponent,
        ));
      }
      fittedTemplateTemplates = fitted.templateCalibrators === undefined
        ? undefined
        : (Object.keys(fitted.templateCalibrators) as ChartTemplateName[]).sort();
      fittedSourceSources = fitted.sourceCalibrators === undefined
        ? undefined
        : (Object.keys(fitted.sourceCalibrators) as CandidateSource[]).sort();
      fittedSourceTemplates = fitted.sourceTemplateCalibrators === undefined
        ? undefined
        : Object.entries(fitted.sourceTemplateCalibrators)
          .flatMap(([source, cells]) => Object.keys(cells ?? {}).map((template) => `${source}/${template}`))
          .sort();
      fittedRankBands = fitted.rankBandCalibrators === undefined
        ? undefined
        : (Object.keys(fitted.rankBandCalibrators) as RankBandName[]).sort();
      fittedShrinkLambda = fitted.sourceShrinkLambda;
      channelCutoff = fitted.expectedF1Cutoff;
      channelVetoes = fitted.vetoWarnings;
      channelVetoAware = fitted.vetoAwareCalibration;
      channelVetoCalibrationRows = fitted.vetoCalibrationRows;
      channelVetoPenalties = fitted.vetoPenalties;
      channelEnsembleMargin = fitted.ensembleMargin;
      channelSupportFeatures = fitted.supportFeatures;
      channelQueryFeatures = fitted.queryFeatures;
      channelDedupeFallback = fitted.dedupeFallback;
      channelRescueVerified = fitted.rescueVerified;
      channelWeightObjective = fitted.weightObjective;
      const channelChosen = chooseChannelRoster(channelPrices);
      const channelPolicy = frozenChannelPolicyOf(
        fitted,
        channelChosen,
        set.goldPrior,
        floorChoice === undefined ? undefined : floorChoice.floor,
        exponent,
      );
      fittedSummary = {
        rows: fitted.rows,
        positives: fitted.positives,
        folds: fitted.folds,
        weights: fitted.weights,
        calibrator: fitted.calibrator,
        oofLogLoss: fitted.oofLogLoss,
        chosenCalibrator: fitted.chosenCalibrator,
      };
      goldPrior = set.goldPrior;
      prices = channelPrices;
      chosen = channelChosen;
      policyJson = { ...channelPolicy };
      testOptions = { ...replayOptions, channelPolicy };
      log(`nvbench2 fit-gvs: selector channel arm ${args.arm}`);
    } else {
      const set = trainingSetOf(fitSamples, devSchemas, SHIPPED_CHART_CONSTRAINTS, fitGroundings, args.pool);
      const fitted = fitPolicy(set.rows, {
        folds: args.folds,
        ...(args.iterations === undefined ? {} : { iterations: args.iterations }),
      });
      const basePrices: RosterPrice<RosterName>[] = [];
      for (const name of ROSTER_NAMES) {
        basePrices.push(await priceRoster(
          name,
          fitted,
          set.goldPrior,
          fitSamples,
          confirmSamples,
          devSchemas,
          replayOptions,
        ));
      }
      const baseChosen = chooseRoster(basePrices);
      const frozen = frozenPolicyOf(fitted, baseChosen, set.goldPrior);
      fittedSummary = {
        rows: fitted.rows,
        positives: fitted.positives,
        folds: fitted.folds,
        weights: fitted.weights,
        calibrator: fitted.calibrator,
        oofLogLoss: fitted.oofLogLoss,
        chosenCalibrator: fitted.chosenCalibrator,
      };
      goldPrior = set.goldPrior;
      prices = basePrices;
      chosen = baseChosen;
      policyJson = { ...frozen };
      testOptions = { ...replayOptions, policy: frozen };
    }
    const testReport = testSamples === undefined
      ? undefined
      : await replayGvs(testSamples, testSchemas as Map<string, SchemaView>, testOptions);
    const embeddingInfo = metered === undefined ? undefined : embeddingInfoOf(metered);
    log(`nvbench2 fit-gvs: rows ${String(fittedSummary.rows)} positives ${String(fittedSummary.positives)} gold prior ${String(goldPrior)} folds ${String(fittedSummary.folds)} calibrator ${fittedSummary.chosenCalibrator}`);
    if (embeddingInfo !== undefined) log(embeddingLine(embeddingInfo));
    log(`nvbench2 fit-gvs: oof log-loss platt ${fittedSummary.oofLogLoss.platt.toFixed(4)} isotonic ${fittedSummary.oofLogLoss.isotonic.toFixed(4)}`);
    const reportedExponent = exponentChoice === undefined ? baseExponent : exponentChoice.exponent;
    if (reportedExponent !== undefined) {
      log(`nvbench2 fit-gvs: overlap exponent ${String(reportedExponent)}`);
    }
    if (floorChoice !== undefined) {
      log(`nvbench2 fit-gvs: probability floor ${String(floorChoice.floor)} (OOF chat-dev F1@3 ${(floorChoice.prices.find((price) => price.floor === floorChoice.floor) as FloorPrice).f1.toFixed(4)})`);
    }
    if (fittedShrinkLambda !== undefined) {
      log(`nvbench2 fit-gvs: source shrink lambda ${String(fittedShrinkLambda)}`);
    }
    if (args.selector === 'channel') {
      const cutoffSetup = channelArmSetup(args.arm);
      if (cutoffSetup.fitOptions.expectedF1Cutoff === true) {
        log('nvbench2 fit-gvs: selection rule expected-f1');
      }
      if (cutoffSetup.fitOptions.vetoWarnings !== undefined) {
        log(`nvbench2 fit-gvs: veto warnings ${cutoffSetup.fitOptions.vetoWarnings.join(', ')}`);
      }
    }
    if (channelVetoPenalties !== undefined) {
      log(`nvbench2 fit-gvs: veto penalties ${Object.entries(channelVetoPenalties)
        .map(([code, factor]) => `${code}=${String(factor)}`)
        .join(', ')}`);
    }
    if (channelEnsembleMargin !== undefined) {
      log(`nvbench2 fit-gvs: ensemble margin ${String(channelEnsembleMargin)}`);
    }
    if (fittedRankBands !== undefined) {
      log(`nvbench2 fit-gvs: rank bands ${fittedRankBands.join(', ')}`);
    }
    if (channelVetoCalibrationRows !== undefined) {
      log(`nvbench2 fit-gvs: veto-aware calibration rows ${String(channelVetoCalibrationRows)}`);
    }
    if (channelSupportFeatures === true) log('nvbench2 fit-gvs: support feature block');
    if (channelQueryFeatures === true) log('nvbench2 fit-gvs: query-relative feature block');
    if (channelDedupeFallback === true) log('nvbench2 fit-gvs: fallback dedupe');
    if (channelRescueVerified === true) log('nvbench2 fit-gvs: verified rescue');
    if (channelWeightObjective !== undefined) log(`nvbench2 fit-gvs: weight objective ${channelWeightObjective}`);
    for (const price of prices) {
      log(`nvbench2 fit-gvs: roster [${price.name}] mean dev delta ${price.meanDeltaPp.toFixed(2)}pp`);
    }
    log(`nvbench2 fit-gvs: chosen roster [${chosen}]`);
    if (testReport !== undefined) log(summaryLine(testReport, args.testSplit));
    if (args.policyOut !== undefined) {
      mkdirSync(dirname(args.policyOut), { recursive: true });
      writeFileSync(args.policyOut, `${JSON.stringify({
        ...policyJson,
        fit: {
          artifact: args.artifact,
          pool: args.pool,
          selector: args.selector,
          arm: args.arm,
          roster: chosen,
          rows: fittedSummary.rows,
          positives: fittedSummary.positives,
          folds: fittedSummary.folds,
          oofLogLoss: fittedSummary.oofLogLoss,
          chosenCalibrator: fittedSummary.chosenCalibrator,
          embedding: embeddingInfo === undefined ? null : { providerId: embeddingInfo.providerId, model: embeddingInfo.model },
        },
      }, null, 2)}\n`);
    }
    if (args.reportOut !== undefined) {
      mkdirSync(dirname(args.reportOut), { recursive: true });
      writeFileSync(args.reportOut, `${JSON.stringify({
        fitted: {
          rows: fittedSummary.rows,
          positives: fittedSummary.positives,
          folds: fittedSummary.folds,
          weights: fittedSummary.weights,
          calibrator: fittedSummary.calibrator,
          oofLogLoss: fittedSummary.oofLogLoss,
          chosenCalibrator: fittedSummary.chosenCalibrator,
        },
        goldPrior,
        pool: args.pool,
        selector: args.selector,
        arm: args.arm,
        embedding: embeddingInfo ?? null,
        chosen,
        prices,
        ...(floorChoice === undefined ? {} : { floor: floorChoice }),
        ...(reportedExponent === undefined ? {} : { exponent: reportedExponent }),
        ...(fittedTemplateTemplates === undefined ? {} : { templateCalibrators: fittedTemplateTemplates }),
        ...(fittedSourceSources === undefined ? {} : { sourceCalibrators: fittedSourceSources }),
        ...(fittedSourceTemplates === undefined ? {} : { sourceTemplateCalibrators: fittedSourceTemplates }),
        ...(fittedRankBands === undefined ? {} : { rankBandCalibrators: fittedRankBands }),
        ...(fittedShrinkLambda === undefined ? {} : { sourceShrinkLambda: fittedShrinkLambda }),
        ...(channelCutoff === undefined ? {} : { expectedF1Cutoff: channelCutoff }),
        ...(channelVetoes === undefined ? {} : { vetoWarnings: channelVetoes }),
        ...(channelVetoAware === undefined ? {} : { vetoAwareCalibration: channelVetoAware }),
        ...(channelVetoCalibrationRows === undefined ? {} : { vetoCalibrationRows: channelVetoCalibrationRows }),
        ...(channelVetoPenalties === undefined ? {} : { vetoPenalties: channelVetoPenalties }),
        ...(channelEnsembleMargin === undefined ? {} : { ensembleMargin: channelEnsembleMargin }),
        ...(channelSupportFeatures === undefined ? {} : { supportFeatures: channelSupportFeatures }),
        ...(channelQueryFeatures === undefined ? {} : { queryFeatures: channelQueryFeatures }),
        ...(channelDedupeFallback === undefined ? {} : { dedupeFallback: channelDedupeFallback }),
        ...(channelRescueVerified === undefined ? {} : { rescueVerified: channelRescueVerified }),
        ...(channelWeightObjective === undefined ? {} : { weightObjective: channelWeightObjective }),
        test: testReport ?? null,
      }, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    log(`nvbench2 fit-gvs: ${errorMessage(error)}`);
    return 2;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main());
