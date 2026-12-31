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
import { cacheDir, parseSplit, resolveTypes } from './check.js';
import { groundingOf } from './core/intent.js';
import { enumeratePool } from './core/pool.js';
import { fitPolicy, type FittedPolicy, type SelectionPolicy, type TrainingRow } from './core/policy.js';
import { scoreCandidates } from './core/rank.js';
import type { CandidateSource, ChartDraft, SchemaView, Weights } from './core/types.js';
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
 * preprocessed gold charts of the fitting arm (3 on dev, mean 3.09).
 */
export function trainingSetOf(
  samples: readonly FrozenSample[],
  schemas: ReadonlyMap<string, SchemaView>,
  constraints: readonly ChartConstraintId[] = SHIPPED_CHART_CONSTRAINTS,
): TrainingSet {
  const rows: TrainingRow[] = [];
  const goldCounts: number[] = [];
  samples.forEach((sample, question) => {
    const schema = schemaOf(schemas, sample.csv);
    const types = schema.types as FieldTypes;
    const grounding = groundingOf(sample.question, schema);
    const modelCharts = constraints.length === 0
      ? sample.predictions
      : sample.predictions.map((chart) =>
        applyChartConstraints(chart as DraftChart, sample.question, types as DraftFieldTypes, constraints).chart);
    const pool = enumeratePool({ charts: modelCharts as readonly ChartDraft[], schema, grounding });
    const scored = scoreCandidates(pool, schema, grounding);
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
export interface RosterPrice {
  readonly name: RosterName;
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
export function chooseRoster(prices: readonly RosterPrice[]): RosterName {
  if (prices.length === 0) throw new Error('fit-gvs: no roster prices to choose from');
  let best = prices[0] as RosterPrice;
  for (const price of prices.slice(1)) {
    if (price.meanDeltaPp > best.meanDeltaPp) best = price;
  }
  return best.name;
}

/** Arguments of the fitting CLI. */
export interface FitArgs {
  readonly artifact: string;
  readonly confirm?: string;
  readonly test?: string;
  readonly split: string;
  readonly testSplit: string;
  readonly cache?: string;
  readonly policyOut?: string;
  readonly reportOut?: string;
  readonly resamples: number;
  readonly seed: number;
  readonly folds: number;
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
  let confirm: string | undefined;
  let test: string | undefined;
  let split = 'dev';
  let testSplit = 'test';
  let cache: string | undefined;
  let policyOut: string | undefined;
  let reportOut: string | undefined;
  let resamples = DEFAULT_RESAMPLES;
  let seed = DEFAULT_SEED;
  let folds = 5;
  const flags = [
    '--artifact', '--confirm', '--test', '--split', '--test-split', '--cache',
    '--policy-out', '--report-out', '--resamples', '--seed', '--folds',
  ];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !flags.includes(flag)) {
      throw new Error(`nvbench2 fit-gvs: bad argument '${String(flag)}' (usage: --artifact <path> [--confirm <path>] [--test <path>] --split dev --test-split test --cache <dir> --policy-out <path> --report-out <path> --resamples <n> --seed <n> --folds <n>)`);
    }
    if (flag === '--artifact') artifact = value;
    else if (flag === '--confirm') confirm = value;
    else if (flag === '--test') test = value;
    else if (flag === '--split') split = value;
    else if (flag === '--test-split') testSplit = value;
    else if (flag === '--cache') cache = value;
    else if (flag === '--policy-out') policyOut = value;
    else if (flag === '--report-out') reportOut = value;
    else if (flag === '--resamples') resamples = integerFlag(flag, value, 1);
    else if (flag === '--seed') seed = integerFlag(flag, value, 0);
    else folds = integerFlag(flag, value, 2);
  }
  if (artifact === undefined) throw new Error('nvbench2 fit-gvs: --artifact is required');
  return {
    artifact,
    ...(confirm === undefined ? {} : { confirm }),
    ...(test === undefined ? {} : { test }),
    split,
    testSplit,
    ...(cache === undefined ? {} : { cache }),
    ...(policyOut === undefined ? {} : { policyOut }),
    ...(reportOut === undefined ? {} : { reportOut }),
    resamples,
    seed,
    folds,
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
    const set = trainingSetOf(fitSamples, devSchemas, SHIPPED_CHART_CONSTRAINTS);
    const fitted = fitPolicy(set.rows, { folds: args.folds });
    const prices: RosterPrice[] = [];
    for (const name of ROSTER_NAMES) {
      prices.push(await priceRoster(
        name,
        fitted,
        set.goldPrior,
        fitSamples,
        confirmSamples,
        devSchemas,
        { resamples: args.resamples, seed: args.seed },
      ));
    }
    const chosen = chooseRoster(prices);
    const policy = frozenPolicyOf(fitted, chosen, set.goldPrior);
    const testReport = testSamples === undefined
      ? undefined
      : await replayGvs(testSamples, testSchemas as Map<string, SchemaView>, { policy, resamples: args.resamples, seed: args.seed });
    log(`nvbench2 fit-gvs: rows ${String(fitted.rows)} positives ${String(fitted.positives)} gold prior ${String(set.goldPrior)} folds ${String(fitted.folds)} calibrator ${fitted.chosenCalibrator}`);
    log(`nvbench2 fit-gvs: oof log-loss platt ${fitted.oofLogLoss.platt.toFixed(4)} isotonic ${fitted.oofLogLoss.isotonic.toFixed(4)}`);
    for (const price of prices) {
      log(`nvbench2 fit-gvs: roster [${price.name}] mean dev delta ${price.meanDeltaPp.toFixed(2)}pp`);
    }
    log(`nvbench2 fit-gvs: chosen roster [${chosen}]`);
    if (testReport !== undefined) log(summaryLine(testReport, args.testSplit));
    if (args.policyOut !== undefined) {
      mkdirSync(dirname(args.policyOut), { recursive: true });
      writeFileSync(args.policyOut, `${JSON.stringify({
        ...policy,
        fit: {
          artifact: args.artifact,
          roster: chosen,
          rows: fitted.rows,
          positives: fitted.positives,
          folds: fitted.folds,
          oofLogLoss: fitted.oofLogLoss,
          chosenCalibrator: fitted.chosenCalibrator,
        },
      }, null, 2)}\n`);
    }
    if (args.reportOut !== undefined) {
      mkdirSync(dirname(args.reportOut), { recursive: true });
      writeFileSync(args.reportOut, `${JSON.stringify({
        fitted: {
          rows: fitted.rows,
          positives: fitted.positives,
          folds: fitted.folds,
          weights: fitted.weights,
          calibrator: fitted.calibrator,
          oofLogLoss: fitted.oofLogLoss,
          chosenCalibrator: fitted.chosenCalibrator,
        },
        goldPrior: set.goldPrior,
        chosen,
        prices,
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
