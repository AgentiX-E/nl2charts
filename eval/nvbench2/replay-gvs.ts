/**
 * Zero-call replay of the Generate-Verify-Select pipeline over a frozen arm artifact.
 *
 * The arm already paid for the model's reply. Everything GVS adds — the bounded edit pool, the
 * deterministic verifiers, the five-feature score and the submodular top-3 selection — is a pure
 * function of the reply, the question and the table's schema, so it can be re-run on a frozen
 * artifact for no model call at all. That is what this tool does: it reads an artifact that carries
 * per-question `samples`, rebuilds each table's schema from the cached corpus, runs the core, and
 * reports the paired change with a bootstrap interval and an exact McNemar p value, beside three
 * properties a promotion gate reads: the pool's oracle hit rate (the most the pool could reach if
 * selection were perfect), the share of questions that fell back to the model's reply, and shape
 * checks (malformed drafts, duplicate channel fields, chart count).
 *
 * **Gold is read here and only here.** The core under `core/` never sees a gold; this module is
 * the scoring harness, so it reads the artifact's golds to judge both the baseline and the replay.
 * Keeping the two in separate modules is what makes "the selector never looked at the answer" a
 * property of the import graph rather than an intention.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EmbeddingProvider } from '@agentix-e/nl2charts-ai';
import {
  applyChartConstraints,
  SHIPPED_CHART_CONSTRAINTS,
  type ChartConstraintId,
  type DraftChart,
  type DraftFieldTypes,
} from '@agentix-e/nl2charts-chart';
import { runIfEntry } from '../entry.js';
import { embeddingModeNames, isEmbeddingMode } from '../providers.js';
import { cacheDir, parseSplit, resolveTypes, type SplitRow } from './check.js';
import { groundingOf } from './core/intent.js';
import { enumeratePoolFor } from './core/pool-mode.js';
import type { CandidatePoolMode } from './core/pool-mode.js';
import {
  applyChannelPolicy,
  channelPolicyFromJson,
  scoreChannelCandidates,
  type ChannelPolicy,
} from './core/channel.js';
import {
  applyPolicy,
  policyFromJson,
  selectPolicy,
  type Calibrator,
  type SelectionOptions,
  type SelectionPolicy,
} from './core/policy.js';
import { scoreCandidates, selectScored } from './core/rank.js';
import { draftOf, encodingOf, fieldOfSpec } from './core/signature.js';
import { CHANNELS, SELECT_K, type ChartDraft, type FieldType, type GroundingMap, type SchemaView, type Selectable } from './core/types.js';
import { embeddingGroundings, embeddingProviderFromEnv } from './embed-grounding.js';
import { compareCharts, isRecord, perQuestionOf, preprocess, readingOf, type Case, type Chart, type FieldTypes, type Reading } from './judge.js';

/** The ks every reading is reported at; 3 is the promotion metric. */
const REPORT_KS = [1, 3, 5] as const;

/** The promotion width: the metric F1@3 is taken over the first three predictions. */
const PROMOTION_K = 3;

/** Default bootstrap resamples and seed, so a replay is byte-identical run to run. */
export const DEFAULT_RESAMPLES = 10_000;
export const DEFAULT_SEED = 20270101;

/** One frozen question: the model's reply and the corpus's golds, as an artifact keeps them. */
export interface FrozenSample {
  readonly csv: string;
  readonly question: string;
  readonly predictions: readonly unknown[];
  readonly golds: readonly unknown[];
}

/**
 * Read the sample list out of an arm artifact, refusing an artifact that carries none.
 *
 * A frozen replay needs the reply of every question, not the aggregate reading alone: an artifact
 * produced without `--samples` cannot be replayed, and the error says so rather than silently
 * replaying zero questions and reporting a delta of zero.
 */
export function samplesFromArtifact(artifact: unknown): FrozenSample[] {
  if (!isRecord(artifact) || !Array.isArray(artifact['samples'])) {
    throw new Error('the artifact carries no samples list (dispatch the arm with --samples)');
  }
  return artifact['samples'].map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`sample ${String(index)} is not an object`);
    const csv = entry['csv'];
    const question = entry['question'];
    const predictions = entry['predictions'];
    const golds = entry['golds'];
    if (typeof csv !== 'string') throw new Error(`sample ${String(index)} has no csv`);
    if (typeof question !== 'string') throw new Error(`sample ${String(index)} has no question`);
    if (!Array.isArray(predictions)) throw new Error(`sample ${String(index)} has no predictions list`);
    if (!Array.isArray(golds)) throw new Error(`sample ${String(index)} has no golds list`);
    return { csv, question, predictions, golds };
  });
}

/** The schema view of every table in a split, keyed by its csv file name. */
export function schemasOf(rows: readonly SplitRow[], types: Readonly<Record<string, FieldTypes>>): Map<string, SchemaView> {
  const out = new Map<string, SchemaView>();
  for (const row of rows) {
    if (out.has(row.csv)) continue;
    out.set(row.csv, {
      columns: row.columns,
      types: (types[row.csv] ?? {}) as Readonly<Record<string, FieldType>>,
      examples: row.examples,
      counts: row.counts,
    });
  }
  return out;
}

/** The empty schema a question whose table the cache does not know is replayed against. */
const EMPTY_SCHEMA: SchemaView = { columns: [], types: {} };

/** The schema of a sample's table, or the empty schema when the split has no such table. */
export function schemaOf(schemas: ReadonlyMap<string, SchemaView>, csv: string): SchemaView {
  return schemas.get(csv) ?? EMPTY_SCHEMA;
}

/** The message of a thrown value, whether it is an Error or something else. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A deterministic 32-bit PRNG (mulberry32), so bootstrap intervals do not move between runs. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * The paired percentile bootstrap interval of the mean per-question difference.
 *
 * Resampling questions with replacement is the paired test: both arms keep the same resampled
 * question, so the interval is over the difference and not over two independent means.
 */
export function bootstrapCi(
  diffs: readonly number[],
  resamples: number = DEFAULT_RESAMPLES,
  seed: number = DEFAULT_SEED,
): { readonly lower: number; readonly upper: number } {
  const count = diffs.length;
  if (count === 0) return { lower: 0, upper: 0 };
  const random = mulberry32(seed);
  const means: number[] = [];
  for (let round = 0; round < resamples; round += 1) {
    let sum = 0;
    for (let index = 0; index < count; index += 1) {
      sum += diffs[Math.floor(random() * count)] as number;
    }
    means.push(sum / count);
  }
  means.sort((left, right) => left - right);
  const at = (quantile: number): number => means[Math.floor(quantile * (means.length - 1))] as number;
  return { lower: at(0.025), upper: at(0.975) };
}

/**
 * The two-sided exact McNemar p value from the two discordant counts.
 *
 * The exact binomial test is the right one at these sizes: the asymptotic chi-square overstates
 * significance when the discordant total is small, and the corpus's improvement is concentrated in
 * a few dozen questions.
 */
export function mcnemarExact(baselineOnly: number, gvsOnly: number): number {
  const total = baselineOnly + gvsOnly;
  if (total === 0) return 1;
  const smaller = Math.min(baselineOnly, gvsOnly);
  let tail = 0;
  let choose = 1;
  for (let picked = 0; picked <= smaller; picked += 1) {
    if (picked > 0) choose = (choose * (total - picked + 1)) / picked;
    tail += choose / 2 ** total;
  }
  return Math.min(1, 2 * tail);
}

/** How many entries of a prediction slice are not readable charts. */
export function malformedCount(charts: readonly unknown[]): number {
  return charts.filter((chart) => draftOf(chart) === undefined).length;
}

/** How many charts of a prediction slice put the same field on two channels. */
export function duplicateFieldCount(charts: readonly unknown[]): number {
  let total = 0;
  for (const chart of charts) {
    const draft = draftOf(chart);
    if (draft === undefined) continue;
    const encoding = encodingOf(draft) as Record<string, unknown>;
    const seen = new Set<string>();
    for (const channel of CHANNELS) {
      const field = fieldOfSpec(encoding[channel]);
      if (field === undefined) continue;
      if (seen.has(field)) {
        total += 1;
        break;
      }
      seen.add(field);
    }
  }
  return total;
}

/**
 * The exact F1-gain options of a rescue selection (round 535): the policy's selection knobs
 * without its probability floor, so an abstaining floor can return the best verified candidates.
 */
function rescueOptionsOf(policy: ChannelPolicy): SelectionOptions {
  return {
    preserveModelOrder: policy.preserveModelOrder,
    modelOrder: policy.modelOrder,
    dropSources: policy.dropSources,
    goldCountPrior: policy.goldCountPrior,
    ...(policy.overlapExponent === undefined ? {} : { overlapExponent: policy.overlapExponent }),
    ...(policy.vetoWarnings === undefined ? {} : { vetoWarnings: policy.vetoWarnings }),
    ...(policy.vetoPenalties === undefined ? {} : { vetoPenalties: policy.vetoPenalties }),
  };
}

/** Which candidate pool the replay enumerates: legacy (512), wide (519), composed (524) or complete (533). */
export type PoolMode = CandidatePoolMode;

/** Options of one replay. */
export interface ReplayOptions {
  /** Scoring width, 3 by default. */
  readonly k?: number;
  /** Candidate pool mode, `legacy` by default so a replay of an older artifact stays comparable. */
  readonly pool?: PoolMode;
  readonly resamples?: number;
  readonly seed?: number;
  /** Closed-form constraints applied to the reply before selection; the shipped set by default. */
  readonly constraints?: readonly ChartConstraintId[];
  /** When supplied, the semantic grounding tier runs before selection. */
  readonly provider?: EmbeddingProvider;
  /**
   * A frozen fitted policy, or a resolver from sample index to policy (used for out-of-fold
   * evaluation where each question is scored by the fold that excluded it).
   */
  readonly policy?: SelectionPolicy | ((questionIndex: number) => SelectionPolicy);
  /**
   * A frozen channel-level policy (round 521), or a resolver from sample index to policy for the
   * out-of-fold dev replay. When present the channel feature layer scores the pool instead of the
   * candidate-side feature vector.
   */
  readonly channelPolicy?: ChannelPolicy | ((questionIndex: number) => ChannelPolicy);
}

/** The policy metadata a replay reports when a fitted selector is active. */
export interface ReplayPolicyInfo {
  readonly calibrator: Calibrator['kind'];
  readonly preserveModelOrder: boolean;
  readonly dropSources: readonly string[];
  readonly goldCountPrior: number;
}

/** The channel policy metadata a replay reports when the round-521 selector is active. */
export interface ReplayChannelPolicyInfo {
  readonly calibrator: Calibrator['kind'];
  readonly preserveModelOrder: boolean;
  readonly modelOrder: 'origin' | 'score';
  readonly dropSources: readonly string[];
  readonly goldCountPrior: number;
  readonly probabilityFloor?: number;
  readonly expectedF1Cutoff?: boolean;
  readonly vetoWarnings?: readonly string[];
  readonly vetoPenalties?: Partial<Record<string, number>>;
  readonly ensembleMargin?: number;
  readonly vetoAwareCalibration?: boolean;
  readonly overlapExponent?: number;
  readonly templateCalibrators?: readonly string[];
  readonly sourceCalibrators?: readonly string[];
  readonly sourceTemplateCalibrators?: readonly string[];
  readonly rankBandCalibrators?: readonly string[];
  readonly sourceShrinkLambda?: number;
  readonly supportFeatures?: boolean;
  readonly queryFeatures?: boolean;
  readonly dedupeFallback?: boolean;
  readonly rescueVerified?: boolean;
  readonly weightObjective?: 'pointwise' | 'pairwise' | 'hybrid';
}

/** What one replay reports. Every number is derived from the frozen samples, no model call. */
export interface ReplayReport {
  readonly questions: number;
  readonly k: number;
  readonly baseline: Reading;
  readonly gvs: Reading;
  readonly delta: {
    readonly f1: Readonly<Record<string, number>>;
    readonly ci95: { readonly lower: number; readonly upper: number };
    readonly mcnemarP: number;
    readonly discordant: { readonly baselineOnly: number; readonly gvsOnly: number };
  };
  readonly poolMode: PoolMode;
  readonly pool: { readonly candidates: number; readonly oracleHits: number; readonly oracleRate: number };
  readonly selection: { readonly chosen: number; readonly fallback: number };
  readonly sources: Readonly<Record<string, number>>;
  readonly verification: { readonly rejected: number; readonly codes: Readonly<Record<string, number>> };
  readonly shape: {
    readonly malformedBaseline: number;
    readonly malformedGvs: number;
    readonly duplicateBaseline: number;
    readonly duplicateGvs: number;
    readonly chartsBaseline: number;
    readonly chartsGvs: number;
  };
  readonly embedding: boolean;
  readonly policy?: ReplayPolicyInfo;
  readonly channelPolicy?: ReplayChannelPolicyInfo;
  readonly constraints: readonly string[];
  readonly resamples: number;
  readonly seed: number;
}

/** One replayed question, kept so the two readings and the paired vectors share one pass. */
interface ReplayEntry {
  readonly modelCharts: readonly unknown[];
  readonly gvsCharts: readonly unknown[];
  readonly golds: readonly unknown[];
  readonly types: FieldTypes;
}

/** Replay the GVS core over frozen samples and report the paired change. */
export async function replayGvs(
  samples: readonly FrozenSample[],
  schemas: ReadonlyMap<string, SchemaView>,
  options: ReplayOptions = {},
): Promise<ReplayReport> {
  const k = options.k ?? SELECT_K;
  const poolMode = options.pool ?? 'legacy';
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const seed = options.seed ?? DEFAULT_SEED;
  const constraints = options.constraints ?? SHIPPED_CHART_CONSTRAINTS;
  const provider = options.provider;
  const groundings: readonly GroundingMap[] | undefined = provider === undefined
    ? undefined
    : await embeddingGroundings(
      samples.map((sample) => ({ question: sample.question, schema: schemaOf(schemas, sample.csv) })),
      provider,
    );

  const entries: ReplayEntry[] = [];
  const codes: Record<string, number> = {};
  const sources: Record<string, number> = {};
  let candidates = 0;
  let oracleHits = 0;
  let chosenTotal = 0;
  let fallback = 0;
  let rejected = 0;
  let malformedBaseline = 0;
  let malformedGvs = 0;
  let duplicateBaseline = 0;
  let duplicateGvs = 0;
  let chartsBaseline = 0;
  let chartsGvs = 0;
  const policyOption = options.policy;
  let firstPolicy: SelectionPolicy | undefined;
  const channelOption = options.channelPolicy;
  let firstChannelPolicy: ChannelPolicy | undefined;

  samples.forEach((sample, index) => {
    const schema = schemaOf(schemas, sample.csv);
    const types = schema.types as FieldTypes;
    const grounding = groundings?.[index] ?? groundingOf(sample.question, schema);
    const policy = typeof policyOption === 'function' ? policyOption(index) : policyOption;
    if (policy !== undefined && firstPolicy === undefined) firstPolicy = policy;
    const channelPolicy = typeof channelOption === 'function' ? channelOption(index) : channelOption;
    if (channelPolicy !== undefined && firstChannelPolicy === undefined) firstChannelPolicy = channelPolicy;
    // The arm applies the shipped constraints after parsing; replaying their output means applying
    // the same function first, so the baseline of a replay equals the arm's published reading.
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
    const countVerdicts = (verdict: { readonly ok: boolean; readonly codes: readonly string[] }): void => {
      for (const code of verdict.codes) codes[code] = (codes[code] ?? 0) + 1;
      if (!verdict.ok) rejected += 1;
    };
    let chosen: readonly Selectable[];
    if (channelPolicy !== undefined) {
      const scored = applyChannelPolicy(
        scoreChannelCandidates(pool, schema, grounding, sample.question, channelPolicy.weights, {
          support: channelPolicy.supportFeatures === true,
          query: channelPolicy.queryFeatures === true,
        }),
        channelPolicy,
      );
      for (const entry of scored) countVerdicts(entry.verdict);
      chosen = selectPolicy(scored, k, channelPolicy).chosen;
      if (chosen.length === 0
        && channelPolicy.rescueVerified === true
        && channelPolicy.probabilityFloor !== undefined) {
        chosen = selectPolicy(scored, k, rescueOptionsOf(channelPolicy)).chosen;
      }
    } else {
      const scored = scoreCandidates(pool, schema, grounding, policy?.weights, sample.question);
      for (const entry of scored) countVerdicts(entry.verdict);
      const selectionInput = policy === undefined ? scored : applyPolicy(scored, policy);
      chosen = (policy === undefined ? selectScored(selectionInput, k) : selectPolicy(selectionInput, k, policy)).chosen;
    }
    const fallbackCharts: readonly unknown[] = channelPolicy?.dedupeFallback === true
      ? modelCharts.filter((chart) => duplicateFieldCount([chart]) === 0)
      : modelCharts;
    const gvsCharts: readonly unknown[] = chosen.length === 0
      ? fallbackCharts
      : chosen.map((entry) => entry.candidate.chart);
    chosenTotal += chosen.length;
    if (chosen.length === 0) fallback += 1;
    for (const entry of chosen) {
      sources[entry.candidate.source] = (sources[entry.candidate.source] ?? 0) + 1;
    }
    candidates += pool.length;

    const goldPre = preprocess(sample.golds, types).filter(isChart);
    oracleHits += pool.some((candidate) => {
      const pre = preprocess([candidate.chart], types)[0];
      return pre !== null && goldPre.some((gold) => compareCharts(pre, gold));
    }) ? 1 : 0;

    const baseSlice = modelCharts.slice(0, k);
    const gvsSlice = gvsCharts.slice(0, k);
    malformedBaseline += malformedCount(baseSlice);
    malformedGvs += malformedCount(gvsSlice);
    duplicateBaseline += duplicateFieldCount(baseSlice);
    duplicateGvs += duplicateFieldCount(gvsSlice);
    chartsBaseline += baseSlice.length;
    chartsGvs += gvsSlice.length;
    entries.push({ modelCharts, gvsCharts, golds: sample.golds, types });
  });

  const baselineCases: Case[] = entries.map((entry) => ({
    predictions: entry.modelCharts,
    golds: entry.golds,
    types: entry.types,
  }));
  const gvsCases: Case[] = entries.map((entry) => ({
    predictions: entry.gvsCharts,
    golds: entry.golds,
    types: entry.types,
  }));
  const baseline = readingOf(baselineCases, REPORT_KS);
  const gvs = readingOf(gvsCases, REPORT_KS);
  const baselineF1 = perQuestionOf(baselineCases, [PROMOTION_K]).f1[String(PROMOTION_K)] as readonly number[];
  const gvsF1 = perQuestionOf(gvsCases, [PROMOTION_K]).f1[String(PROMOTION_K)] as readonly number[];
  const baselineHit = perQuestionOf(baselineCases, [PROMOTION_K]).hit[String(PROMOTION_K)] as readonly number[];
  const gvsHit = perQuestionOf(gvsCases, [PROMOTION_K]).hit[String(PROMOTION_K)] as readonly number[];
  const diffs = gvsF1.map((value, index) => value - (baselineF1[index] as number));
  let baselineOnly = 0;
  let gvsOnly = 0;
  baselineHit.forEach((value, index) => {
    const other = gvsHit[index] as number;
    if (value === 1 && other === 0) baselineOnly += 1;
    if (value === 0 && other === 1) gvsOnly += 1;
  });
  const deltaF1: Record<string, number> = {};
  for (const kk of REPORT_KS) deltaF1[String(kk)] = (gvs.f1[kk] as number) - (baseline.f1[kk] as number);
  return {
    questions: baseline.questions,
    k,
    baseline,
    gvs,
    delta: {
      f1: deltaF1,
      ci95: bootstrapCi(diffs, resamples, seed),
      mcnemarP: mcnemarExact(baselineOnly, gvsOnly),
      discordant: { baselineOnly, gvsOnly },
    },
    poolMode,
    pool: {
      candidates,
      oracleHits,
      oracleRate: samples.length === 0 ? 0 : oracleHits / samples.length,
    },
    selection: {
      chosen: chosenTotal,
      fallback,
    },
    sources,
    verification: { rejected, codes },
    shape: {
      malformedBaseline,
      malformedGvs,
      duplicateBaseline,
      duplicateGvs,
      chartsBaseline,
      chartsGvs,
    },
    embedding: provider !== undefined,
    ...(firstPolicy === undefined ? {} : {
      policy: {
        calibrator: firstPolicy.calibrator.kind,
        preserveModelOrder: firstPolicy.preserveModelOrder,
        dropSources: [...firstPolicy.dropSources],
        goldCountPrior: firstPolicy.goldCountPrior,
      },
    }),
    ...(firstChannelPolicy === undefined ? {} : {
      channelPolicy: {
        calibrator: firstChannelPolicy.calibrator.kind,
        preserveModelOrder: firstChannelPolicy.preserveModelOrder,
        modelOrder: firstChannelPolicy.modelOrder,
        dropSources: [...firstChannelPolicy.dropSources],
        goldCountPrior: firstChannelPolicy.goldCountPrior,
        ...(firstChannelPolicy.probabilityFloor === undefined
          ? {}
          : { probabilityFloor: firstChannelPolicy.probabilityFloor }),
        ...(firstChannelPolicy.expectedF1Cutoff === undefined
          ? {}
          : { expectedF1Cutoff: firstChannelPolicy.expectedF1Cutoff }),
        ...(firstChannelPolicy.vetoWarnings === undefined
          ? {}
          : { vetoWarnings: [...firstChannelPolicy.vetoWarnings] }),
        ...(firstChannelPolicy.vetoAwareCalibration === undefined
          ? {}
          : { vetoAwareCalibration: firstChannelPolicy.vetoAwareCalibration }),
        ...(firstChannelPolicy.vetoPenalties === undefined
          ? {}
          : { vetoPenalties: { ...firstChannelPolicy.vetoPenalties } }),
        ...(firstChannelPolicy.ensembleMargin === undefined
          ? {}
          : { ensembleMargin: firstChannelPolicy.ensembleMargin }),
        ...(firstChannelPolicy.supportFeatures === undefined
          ? {}
          : { supportFeatures: firstChannelPolicy.supportFeatures }),
        ...(firstChannelPolicy.queryFeatures === undefined
          ? {}
          : { queryFeatures: firstChannelPolicy.queryFeatures }),
        ...(firstChannelPolicy.dedupeFallback === undefined
          ? {}
          : { dedupeFallback: firstChannelPolicy.dedupeFallback }),
        ...(firstChannelPolicy.rescueVerified === undefined
          ? {}
          : { rescueVerified: firstChannelPolicy.rescueVerified }),
        ...(firstChannelPolicy.weightObjective === undefined
          ? {}
          : { weightObjective: firstChannelPolicy.weightObjective }),
        ...(firstChannelPolicy.overlapExponent === undefined
          ? {}
          : { overlapExponent: firstChannelPolicy.overlapExponent }),
        ...(firstChannelPolicy.templateCalibrators === undefined
          ? {}
          : { templateCalibrators: Object.keys(firstChannelPolicy.templateCalibrators).sort() }),
        ...(firstChannelPolicy.sourceCalibrators === undefined
          ? {}
          : { sourceCalibrators: Object.keys(firstChannelPolicy.sourceCalibrators).sort() }),
        ...(firstChannelPolicy.sourceTemplateCalibrators === undefined
          ? {}
          : {
            sourceTemplateCalibrators: Object.entries(firstChannelPolicy.sourceTemplateCalibrators)
              .flatMap(([source, cells]) => Object.keys(cells ?? {}).map((template) => `${source}/${template}`))
              .sort(),
          }),
        ...(firstChannelPolicy.rankBandCalibrators === undefined
          ? {}
          : { rankBandCalibrators: Object.keys(firstChannelPolicy.rankBandCalibrators).sort() }),
        ...(firstChannelPolicy.sourceShrinkLambda === undefined
          ? {}
          : { sourceShrinkLambda: firstChannelPolicy.sourceShrinkLambda }),
      },
    }),
    constraints: constraints.map((id) => String(id)),
    resamples,
    seed,
  };
}

/** Whether a preprocessed entry is a chart rather than the `null` a non-object becomes. */
function isChart(entry: Chart | null): entry is Chart {
  return entry !== null;
}

/** Arguments of the replay CLI. */
export interface ReplayArgs {
  readonly artifact: string;
  readonly pool: PoolMode;
  readonly split: string;
  readonly cache?: string;
  readonly out?: string;
  readonly label?: string;
  readonly embedding: string;
  readonly constraints: readonly ChartConstraintId[];
  readonly policy?: string;
  readonly channelPolicy?: string;
}

/** Parse the replay CLI flags, refusing anything else. */
export function parseArgs(argv: readonly string[]): ReplayArgs {
  let artifact: string | undefined;
  let pool: PoolMode = 'legacy';
  let split = 'dev';
  let cache: string | undefined;
  let out: string | undefined;
  let label: string | undefined;
  let embedding: ReplayArgs['embedding'] = 'off';
  let constraints: readonly ChartConstraintId[] = SHIPPED_CHART_CONSTRAINTS;
  let policy: string | undefined;
  let channelPolicy: string | undefined;
  const flags = ['--artifact', '--split', '--cache', '--out', '--label', '--embedding', '--constraints', '--policy', '--channel-policy', '--pool'];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !flags.includes(flag)) {
      throw new Error(
        `nvbench2-replay-gvs: bad argument '${String(flag)}' (usage: --artifact <path> --split dev|test --cache <dir> --out <path> --label <name> --embedding off|auto|config|hash|<profile>)`,
      );
    }
    if (flag === '--artifact') artifact = value;
    else if (flag === '--pool') {
      if (value !== 'legacy' && value !== 'wide' && value !== 'composed' && value !== 'complete' && value !== 'complete-filter') {
        throw new Error(`nvbench2-replay-gvs: --pool must be legacy, wide, composed, complete or complete-filter; got '${value}'`);
      }
      pool = value;
    } else if (flag === '--split') split = value;
    else if (flag === '--cache') cache = value;
    else if (flag === '--out') out = value;
    else if (flag === '--label') label = value;
    else if (flag === '--policy') policy = value;
    else if (flag === '--channel-policy') channelPolicy = value;
    else if (flag === '--constraints') {
      if (value === 'none') {
        constraints = [];
      } else {
        const ids = value.split(',').filter((name) => name.length > 0);
        for (const id of ids) {
          if (!(SHIPPED_CHART_CONSTRAINTS as readonly string[]).includes(id)) {
            throw new Error(`nvbench2-replay-gvs: unknown constraint '${id}' (shipped: ${SHIPPED_CHART_CONSTRAINTS.join(', ')})`);
          }
        }
        constraints = ids as readonly ChartConstraintId[];
      }
    } else {
      if (!isEmbeddingMode(value)) {
        throw new Error(`nvbench2-replay-gvs: --embedding must be one of ${embeddingModeNames().join(', ')}; got '${value}'`);
      }
      embedding = value;
    }
  }
  if (artifact === undefined) throw new Error('nvbench2-replay-gvs: --artifact is required');
  if (policy !== undefined && channelPolicy !== undefined) {
    throw new Error('nvbench2-replay-gvs: --policy and --channel-policy are mutually exclusive');
  }
  return {
    artifact,
    pool,
    split,
    ...(cache === undefined ? {} : { cache }),
    ...(out === undefined ? {} : { out }),
    ...(label === undefined ? {} : { label }),
    embedding,
    constraints,
    ...(policy === undefined ? {} : { policy }),
    ...(channelPolicy === undefined ? {} : { channelPolicy }),
  };
}

/** The one-line summary printed for a replay. */
export function summaryLine(report: ReplayReport, label: string): string {
  const pct = (value: number): string => `${(value * 100).toFixed(2)}%`;
  return `nvbench2 replay-gvs [${label}]: questions ${String(report.questions)} `
    + `F1@3 ${pct(report.baseline.f1[3] as number)} -> ${pct(report.gvs.f1[3] as number)} `
    + `delta ${((report.delta.f1['3'] as number) * 100).toFixed(2)}pp `
    + `CI [${((report.delta.ci95.lower) * 100).toFixed(2)}, ${((report.delta.ci95.upper) * 100).toFixed(2)}]pp `
    + `p ${report.delta.mcnemarP.toPrecision(4)} `
    + `pool ${report.poolMode} oracle ${pct(report.pool.oracleRate)} fallback ${String(report.selection.fallback)} `
    + `embedding ${report.embedding ? 'on' : 'off'}`;
}

/** The real stdout logger, exported so its behaviour is testable like `fsReader`. */
export function stdoutLogger(line: string): void {
  process.stdout.write(`${line}\n`);
}

/**
 * Run the replay CLI: read the artifact and the corpus schema, replay, print and optionally write.
 *
 * Exit codes: 0 measured, 2 unreadable input or bad arguments.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = stdoutLogger,
): Promise<number> {
  try {
    const args = parseArgs(argv);
    const cache = cacheDir(args.cache);
    const typesPath = `${cache}/metadata.json`;
    if (!existsSync(typesPath)) throw new Error(`metadata is cold: ${typesPath} — run fetch and metadata.py first`);
    const splitPath = `${cache}/${args.split}.json`;
    if (!existsSync(splitPath)) throw new Error(`split is cold: ${splitPath} — run \`node eval/nvbench2/fetch.mjs\``);
    const types = resolveTypes(JSON.parse(readFileSync(typesPath, 'utf8')));
    const schemas = schemasOf(parseSplit(readFileSync(splitPath, 'utf8')), types);
    const samples = samplesFromArtifact(JSON.parse(readFileSync(args.artifact, 'utf8')));
    const provider = args.embedding === 'off' ? undefined : embeddingProviderFromEnv({
      ...process.env,
      NVBENCH2_EMBEDDING: args.embedding,
    });
    const policy = args.policy === undefined ? undefined : policyFromJson(JSON.parse(readFileSync(args.policy, 'utf8')));
    const channelPolicy = args.channelPolicy === undefined
      ? undefined
      : channelPolicyFromJson(JSON.parse(readFileSync(args.channelPolicy, 'utf8')));
    const report = await replayGvs(samples, schemas, {
      constraints: args.constraints,
      pool: args.pool,
      ...(provider === undefined ? {} : { provider }),
      ...(policy === undefined ? {} : { policy }),
      ...(channelPolicy === undefined ? {} : { channelPolicy }),
    });
    const label = args.label ?? args.split;
    log(summaryLine(report, label));
    if (args.out !== undefined) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, `${JSON.stringify({ label, artifact: args.artifact, split: args.split, ...report }, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    log(`nvbench2 replay-gvs: ${errorMessage(error)}`);
    return 2;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main());
