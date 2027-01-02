/**
 * Fitted selection policy for the Generate-Verify-Select core: logistic weights, probability
 * calibration and the F1 stopping rule, all fitted inside dev and frozen before any test read.
 *
 * Round 504 replayed the default prior and found the headroom was in selection: the pool's oracle
 * beat the baseline hit rate, but the selector filled all three slots and displaced verified model
 * charts with edits whose logistic score was never a calibrated hit probability. This module is the
 * pure half of the fix:
 *
 * - an IRLS logistic fit over the five features (with ridge, deterministic from the rows alone);
 * - two calibrators from raw logit to hit probability (Platt and isotonic), chosen by out-of-fold
 *   log-loss so the score can be used as `q` in the F1 stopping rule;
 * - selection that keeps verified model charts when asked and adds a candidate only when
 *   `q_i * (1 - overlap) > F1_current / 2`, derived from `2(m + q)/(n + 1 + G) > 2m/(n + G)`.
 *
 * No gold, no clock and no network: the fitting harness computes labels from the judge and passes
 * rows in, so every function here is a pure function of its arguments and replayable byte for byte.
 */
import {
  CANDIDATE_SOURCES,
  type CandidateSource,
  type Features,
  type Scored,
  type Selectable,
  type Selection,
  type VerifyCode,
  type Weights,
} from './types.js';
import { similarityOf } from './signature.js';

/** Fixed fitting constants, declared before any reading (round 505 pre-registration). */
export const POLICY_RIDGE = 1e-3;
export const POLICY_ITERATIONS = 50;
export const POLICY_TOLERANCE = 1e-8;
export const POLICY_FOLDS = 5;
export const DEFAULT_GOLD_COUNT_PRIOR = 3;

/** One verified candidate's features and its judge-defined hit label. */
export interface TrainingRow {
  readonly question: number;
  readonly features: Features;
  readonly hit: boolean;
}

/** Platt scaling: `q = sigmoid(slope * z + intercept)` with `slope >= 0`. */
export interface PlattCalibrator {
  readonly kind: 'platt';
  readonly slope: number;
  readonly intercept: number;
}

/** Isotonic regression: a non-decreasing step map from raw logit to hit probability. */
export interface IsotonicCalibrator {
  readonly kind: 'isotonic';
  readonly xs: readonly number[];
  readonly ys: readonly number[];
}

/**
 * Beta calibration (Kull, Silva Filho and Flach, AISTATS 2017): a monotone logistic map on the
 * score and its complement, `q = sigmoid(a * ln(s) - b * ln(1 - s) + c)` with `s = sigmoid(raw)`.
 * The family contains Platt scaling on the logit at `a = b` and the identity at `a = b = 1, c = 0`.
 */
export interface BetaCalibrator {
  readonly kind: 'beta';
  /** Slope `a` on `ln(s)`, fitted non-negative. */
  readonly scoreSlope: number;
  /** Slope `b` on `-ln(1 - s)`, fitted non-negative. */
  readonly complementSlope: number;
  readonly intercept: number;
}

/**
 * Calibrated ensemble (round 530): the arithmetic mean of member-calibrator probabilities. Every
 * member is itself a calibrator fitted on the same raw scores, so a per-source choice can hedge
 * the out-of-fold-tied candidates instead of taking one winner.
 */
export interface EnsembleCalibrator {
  readonly kind: 'ensemble';
  readonly members: readonly Calibrator[];
}

export type Calibrator = PlattCalibrator | IsotonicCalibrator | BetaCalibrator | EnsembleCalibrator;

/** Weights and calibrator fitted on dev, with the out-of-fold diagnostics that selected them. */
export interface FittedPolicy {
  readonly weights: Weights;
  readonly foldWeights: readonly Weights[];
  readonly calibrator: Calibrator;
  readonly folds: number;
  readonly rows: number;
  readonly positives: number;
  readonly oofLogLoss: { readonly platt: number; readonly isotonic: number };
  readonly chosenCalibrator: 'platt' | 'isotonic';
}

/** A frozen selection policy: everything a replay needs to score and select without fitting. */
export interface SelectionPolicy {
  readonly weights: Weights;
  readonly calibrator: Calibrator;
  readonly preserveModelOrder: boolean;
  /**
   * Which order the preserved model charts keep: reply order (`origin`, the default) or their
   * calibrated probability (`score`, the round-521 rerank). Absent in policies frozen before
   * round 521, so reading an old file scores exactly as before.
   */
  readonly modelOrder?: 'origin' | 'score';
  readonly dropSources: readonly CandidateSource[];
  readonly goldCountPrior: number;
}

/** Optional overrides of the fixed fitting constants, for deterministic unit probes. */
export interface FitOptions {
  readonly ridge?: number;
  readonly iterations?: number;
  readonly tolerance?: number;
}

/** The sigmoid, shared by the fit and both readouts of a calibrated score. */
function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

/** The packed weight vector of a feature record, in the order the fit expects. */
function designOf(features: Features): number[] {
  return [
    1,
    features.grounding,
    features.typeCompat,
    features.rolePrior,
    features.cueAgreement,
    features.modelSupport,
    features.sourceSwap,
    features.sourceReplace,
    features.sourceAggregate,
    features.sourceTransform,
    features.sourceMirror,
    features.sourceCoerce,
    features.questionSupport,
    features.schemaRoleCompat,
    features.sourceAxis,
  ];
}

/** Unpack an IRLS parameter vector into the named weights. */
function weightsOf(beta: readonly number[]): Weights {
  return {
    bias: beta[0] as number,
    grounding: beta[1] as number,
    typeCompat: beta[2] as number,
    rolePrior: beta[3] as number,
    cueAgreement: beta[4] as number,
    modelSupport: beta[5] as number,
    sourceSwap: beta[6] as number,
    sourceReplace: beta[7] as number,
    sourceAggregate: beta[8] as number,
    sourceTransform: beta[9] as number,
    sourceMirror: beta[10] as number,
    sourceCoerce: beta[11] as number,
    questionSupport: beta[12] as number,
    schemaRoleCompat: beta[13] as number,
    sourceAxis: beta[14] as number,
  };
}

/**
 * One design row compressed to its non-zero entries, in column order.
 *
 * A zero entry contributes `0` to every dot product, gradient and Hessian term, so skipping it
 * leaves every sum bit for bit the same while the work scales with the row's support instead of
 * the width: the channel basis has 242 columns and a candidate fills a few dozen of them.
 */
interface SparseRow {
  readonly index: readonly number[];
  readonly value: readonly number[];
}

function sparseRowOf(row: readonly number[]): SparseRow {
  const index: number[] = [];
  const value: number[] = [];
  for (let column = 0; column < row.length; column += 1) {
    const x = row[column] as number;
    if (x !== 0) {
      index.push(column);
      value.push(x);
    }
  }
  return { index, value };
}

/**
 * Solve `matrix * x = vector` for a symmetric positive-definite matrix by Cholesky factorisation
 * over the upper triangle.
 *
 * The design is a positive-definite Hessian (the ridge keeps it so); a diagonal pivot below
 * `1e-12` means the caller asked for an unregularised fit on dependent columns, which is refused
 * rather than silently returning a garbage direction. Reading only the upper triangle halves the
 * Hessian assembly, and one factorisation replaces the two full eliminations of Gauss-Jordan.
 */
function solveSymmetric(matrix: readonly (readonly number[])[], vector: readonly number[]): number[] {
  const size = vector.length;
  const lower: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  for (let row = 0; row < size; row += 1) {
    const lowerRow = lower[row] as number[];
    for (let column = 0; column <= row; column += 1) {
      let sum = (matrix[column] as number[])[row] as number;
      const lowerColumn = lower[column] as number[];
      for (let k = 0; k < column; k += 1) sum -= (lowerRow[k] as number) * (lowerColumn[k] as number);
      if (row === column) {
        if (sum < 1e-12) throw new Error('policy: singular system');
        lowerRow[column] = Math.sqrt(sum);
      } else {
        lowerRow[column] = sum / (lowerColumn[column] as number);
      }
    }
  }
  const y = new Array<number>(size).fill(0);
  for (let row = 0; row < size; row += 1) {
    let sum = vector[row] as number;
    const lowerRow = lower[row] as number[];
    for (let k = 0; k < row; k += 1) sum -= (lowerRow[k] as number) * (y[k] as number);
    y[row] = sum / (lowerRow[row] as number);
  }
  const x = new Array<number>(size).fill(0);
  for (let row = size - 1; row >= 0; row -= 1) {
    let sum = y[row] as number;
    for (let k = row + 1; k < size; k += 1) sum -= ((lower[k] as number[])[row] as number) * (x[k] as number);
    x[row] = sum / ((lower[row] as number[])[row] as number);
  }
  return x;
}

/**
 * Step lengths tried along the Newton direction, halving from a full step to 2^-20.
 *
 * A full Newton step is only safe near the optimum: on a near-separable design with a small ridge
 * the first step overshoots far into the tail, where the Hessian is nearly singular, and the
 * iteration diverges (measured on the round-512 axis pool: weights of 5e8 and a penalised loss of
 * 5e11 instead of the optimum at 2.6e3). Backtracking along the fixed grid keeps every step a
 * descent step without an unbounded loop.
 */
const STEP_SCALES = Array.from({ length: 21 }, (_, index) => 2 ** -index);

/**
 * The weight-fitting objective of one logistic fit (round 536).
 *
 * `pointwise` fits each row against its own label (the round-521 model). `pairwise` fits the
 * RankNet logistic loss over the positive-negative pairs inside one question, whose difference
 * rows carry the loss of a label-0 row with the same sparse Newton IRLS. `hybrid` concatenates
 * the pointwise rows and the pair rows into one convex objective: the pointwise rows anchor the
 * absolute probability scale a selection floor cuts on, the pair rows sharpen the within-question
 * order.
 */
export type WeightObjective = 'pointwise' | 'pairwise' | 'hybrid';

/** Maximum positive-negative pairs per question group in a pairwise fit (round 536). */
export const PAIRWISE_PAIRS_PER_GROUP = 128;

/** Optional starting point and ridge start of one IRLS run. */
interface IrlsConfig {
  /** Starting parameter vector; absent starts from the empirical prior logit. */
  readonly initial?: readonly number[];
  /** First penalised column; 1 keeps the bias unpenalised, 0 ridges every column. */
  readonly penalisedFrom?: number;
}

/** The empirical-prior starting vector of a pointwise fit, refusing a single-class sample. */
function initialLogitVector(labels: readonly boolean[], width: number): number[] {
  let positives = 0;
  for (const label of labels) if (label) positives += 1;
  if (positives === 0 || positives === labels.length) throw new Error('policy: training rows need both classes');
  const beta = new Array<number>(width).fill(0);
  beta[0] = Math.log(positives / (labels.length - positives));
  return beta;
}

/** Iteratively reweighted least squares with a ridge on the penalised columns. */
function irls(
  design: readonly (readonly number[])[],
  labels: readonly boolean[],
  ridge: number,
  iterations: number,
  tolerance: number,
  config: IrlsConfig = {},
): number[] {
  const count = design.length;
  const width = (design[0] as readonly number[]).length;
  const rows = design.map(sparseRowOf);
  const penalisedFrom = config.penalisedFrom ?? 1;
  const beta = config.initial === undefined
    ? initialLogitVector(labels, width)
    : [...config.initial];
  for (let step = 0; step < iterations; step += 1) {
    const gradient = new Array<number>(width).fill(0);
    const hessian: number[][] = Array.from({ length: width }, () => new Array<number>(width).fill(0));
    const zBeta = new Array<number>(count).fill(0);
    for (let row = 0; row < count; row += 1) {
      const { index, value } = rows[row] as SparseRow;
      const y = labels[row] ? 1 : 0;
      let z = 0;
      for (let entry = 0; entry < index.length; entry += 1) z += (value[entry] as number) * (beta[index[entry] as number] as number);
      zBeta[row] = z;
      const p = sigmoid(z);
      const weight = Math.max(p * (1 - p), 1e-9);
      const residual = p - y;
      for (let entry = 0; entry < index.length; entry += 1) {
        const a = index[entry] as number;
        const xa = value[entry] as number;
        gradient[a] = (gradient[a] as number) + residual * xa;
        const hessianRow = hessian[a] as number[];
        for (let other = entry; other < index.length; other += 1) {
          const b = index[other] as number;
          hessianRow[b] = (hessianRow[b] as number) + weight * xa * (value[other] as number);
        }
      }
    }
    for (let j = penalisedFrom; j < width; j += 1) {
      gradient[j] = (gradient[j] as number) + ridge * (beta[j] as number);
      (hessian[j] as number[])[j] = ((hessian[j] as number[])[j] as number) + ridge;
    }
    const delta = solveSymmetric(hessian, gradient);
    // Each trial step only changes the logit by `-scale * z_delta` and the slopes by
    // `-scale * delta`, so the logit delta is a dot product per row once and every step of the
    // grid evaluates the penalised loss without touching the design matrix again.
    const zDelta = new Array<number>(count).fill(0);
    for (let row = 0; row < count; row += 1) {
      const { index, value } = rows[row] as SparseRow;
      let zd = 0;
      for (let entry = 0; entry < index.length; entry += 1) zd += (value[entry] as number) * (delta[index[entry] as number] as number);
      zDelta[row] = zd;
    }
    const lossAt = (scale: number): number => {
      let total = 0;
      for (let row = 0; row < count; row += 1) {
        const z = (zBeta[row] as number) - scale * (zDelta[row] as number);
        total += Math.max(z, 0) + Math.log1p(Math.exp(-Math.abs(z))) - (labels[row] ? z : 0);
      }
      for (let j = penalisedFrom; j < width; j += 1) {
        const step = (beta[j] as number) - scale * (delta[j] as number);
        total += 0.5 * ridge * step * step;
      }
      return total;
    };
    let bestScale = 0;
    let bestLoss = lossAt(0);
    for (const scale of STEP_SCALES) {
      const trialLoss = lossAt(scale);
      if (trialLoss < bestLoss) {
        bestScale = scale;
        bestLoss = trialLoss;
      }
    }
    let largest = 0;
    for (let j = 0; j < width; j += 1) {
      const step = bestScale * (delta[j] as number);
      largest = Math.max(largest, Math.abs(step));
      beta[j] = (beta[j] as number) - step;
    }
    if (largest < tolerance) break;
  }
  return beta;
}

/** The raw logit `z = w . x` of a feature record, the input to a calibrator. */
export function rawScoreOf(features: Features, weights: Weights): number {
  const x = designOf(features);
  const names: readonly (keyof Weights)[] = [
    'bias', 'grounding', 'typeCompat', 'rolePrior', 'cueAgreement', 'modelSupport',
    'sourceSwap', 'sourceReplace', 'sourceAggregate', 'sourceTransform', 'sourceMirror',
    'sourceCoerce', 'questionSupport', 'schemaRoleCompat', 'sourceAxis',
  ];
  let z = 0;
  for (let index = 0; index < names.length; index += 1) {
    z += (weights[names[index] as keyof Weights]) * (x[index] as number);
  }
  return z;
}

/**
 * Fit a design matrix by IRLS with the shared ridge and damped Newton grid, returning the raw
 * parameter vector (bias first). Exposed so a second feature family (round 521's channel
 * features) shares exactly one optimiser instead of a second copy.
 */
export function fitWeightVector(
  design: readonly (readonly number[])[],
  labels: readonly boolean[],
  options: FitOptions = {},
): number[] {
  if (design.length !== labels.length) throw new Error('policy: design and labels must align');
  if (design.length === 0) throw new Error('policy: training rows need both classes');
  const width = (design[0] as readonly number[]).length;
  if (width === 0 || design.some((row) => row.length !== width)) throw new Error('policy: design rows must be non-empty and equal width');
  return irls(
    design,
    labels,
    options.ridge ?? POLICY_RIDGE,
    options.iterations ?? POLICY_ITERATIONS,
    options.tolerance ?? POLICY_TOLERANCE,
  );
}

/**
 * Validate the design shape shared by every weight objective.
 */
function validateDesign(design: readonly (readonly number[])[]): void {
  if (design.length === 0) throw new Error('policy: training rows need both classes');
  const width = (design[0] as readonly number[]).length;
  if (width === 0 || design.some((row) => row.length !== width)) {
    throw new Error('policy: design rows must be non-empty and equal width');
  }
}

/**
 * One difference row `x_neg - x_pos` per sampled positive-negative pair inside a question group
 * (round 536). Pairs are enumerated in row order over each group's cross product and thinned to
 * `PAIRWISE_PAIRS_PER_GROUP` by evenly spaced indices, so every fold and rerun fits the same
 * pairs; a group that holds a single class contributes nothing.
 */
function pairwiseRowsOf(
  design: readonly (readonly number[])[],
  labels: readonly boolean[],
  groups: readonly number[],
): number[][] {
  const order: number[] = [];
  const members = new Map<number, { positives: number[]; negatives: number[] }>();
  for (let index = 0; index < design.length; index += 1) {
    const group = groups[index] as number;
    let entry = members.get(group);
    if (entry === undefined) {
      entry = { positives: [], negatives: [] };
      members.set(group, entry);
      order.push(group);
    }
    if (labels[index] === true) entry.positives.push(index);
    else entry.negatives.push(index);
  }
  const rows: number[][] = [];
  for (const group of order) {
    const { positives, negatives } = members.get(group) as { positives: number[]; negatives: number[] };
    if (positives.length === 0 || negatives.length === 0) continue;
    const total = positives.length * negatives.length;
    const picked = Math.min(total, PAIRWISE_PAIRS_PER_GROUP);
    for (let k = 0; k < picked; k += 1) {
      const slot = total > PAIRWISE_PAIRS_PER_GROUP
        ? Math.floor((k * total) / PAIRWISE_PAIRS_PER_GROUP)
        : k;
      const positive = design[positives[Math.floor(slot / negatives.length)] as number] as readonly number[];
      const negative = design[negatives[slot % negatives.length] as number] as readonly number[];
      rows.push(negative.map((value, column) => value - (positive[column] as number)));
    }
  }
  return rows;
}

/**
 * Fit the logistic weights under the selected objective (round 536).
 *
 * `pointwise` is the round-521 fit byte for byte. `pairwise` fits the RankNet logistic loss over
 * the within-question positive-negative pairs: a difference row `d = x_neg - x_pos` with label 0
 * carries `softplus(d . w) = log(1 + exp(s_neg - s_pos))`, solved by the same sparse IRLS with the
 * ridge on every column (the difference row's bias column is zero, so the bias stays zero).
 * `hybrid` concatenates the pointwise rows and the pair rows into one convex objective with equal
 * unit weight per row, so the pointwise rows keep the absolute scale and the pair rows sharpen the
 * within-question order.
 */
export function fitWeightVectorFor(
  design: readonly (readonly number[])[],
  labels: readonly boolean[],
  groups: readonly number[],
  objective: WeightObjective,
  options: FitOptions = {},
): number[] {
  if (design.length !== labels.length || design.length !== groups.length) {
    throw new Error('policy: design, labels and groups must align');
  }
  validateDesign(design);
  if (objective === 'pointwise') return fitWeightVector(design, labels, options);
  const pairs = pairwiseRowsOf(design, labels, groups);
  if (objective === 'pairwise') {
    if (pairs.length === 0) throw new Error('policy: pairwise fit needs a positive and a negative in one group');
    const width = (design[0] as readonly number[]).length;
    return irls(
      pairs,
      pairs.map(() => false),
      options.ridge ?? POLICY_RIDGE,
      options.iterations ?? POLICY_ITERATIONS,
      options.tolerance ?? POLICY_TOLERANCE,
      { initial: new Array<number>(width).fill(0), penalisedFrom: 0 },
    );
  }
  return fitWeightVector(
    [...design, ...pairs],
    [...labels, ...pairs.map(() => false)],
    options,
  );
}

/** Fit the logistic weights over the feature vector, by IRLS with a ridge on the slopes. */
export function fitLogistic(
  rows: readonly { readonly features: Features; readonly hit: boolean }[],
  options: FitOptions = {},
): Weights {
  if (rows.length === 0) throw new Error('policy: training rows need both classes');
  return weightsOf(fitWeightVector(
    rows.map((row) => designOf(row.features)),
    rows.map((row) => row.hit),
    options,
  ));
}

/** Fit Platt scaling on raw logits and labels, clamping a negative slope to the base rate. */
export function fitPlatt(scores: readonly number[], labels: readonly boolean[]): PlattCalibrator {
  if (scores.length !== labels.length) throw new Error('policy: scores and labels must align');
  if (scores.length === 0) throw new Error('policy: training rows need both classes');
  const beta = irls(
    scores.map((score) => [1, score]),
    labels,
    POLICY_RIDGE,
    POLICY_ITERATIONS,
    POLICY_TOLERANCE,
  );
  const slope = beta[1] as number;
  if (slope < 0) {
    const positives = labels.filter((label) => label).length;
    return { kind: 'platt', slope: 0, intercept: Math.log(positives / (labels.length - positives)) };
  }
  return { kind: 'platt', slope, intercept: beta[0] as number };
}

/**
 * Fit isotonic regression by pool-adjacent-violators over the raw logits.
 *
 * Equal scores are merged first, then any block whose mean is below the next block's is pooled,
 * so the returned `xs` are strictly increasing and `ys` non-decreasing.
 */
export function fitIsotonic(scores: readonly number[], labels: readonly boolean[]): IsotonicCalibrator {
  if (scores.length !== labels.length) throw new Error('policy: scores and labels must align');
  if (scores.length === 0) throw new Error('policy: no calibration rows');
  const order = scores.map((_, index) => index).sort((left, right) => (scores[left] as number) - (scores[right] as number) || left - right);
  const blocks: Array<{ score: number; sum: number; count: number }> = [];
  for (const index of order) {
    const score = scores[index] as number;
    const label = labels[index] ? 1 : 0;
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.score === score) {
      last.sum += label;
      last.count += 1;
    } else {
      blocks.push({ score, sum: label, count: 1 });
    }
    while (blocks.length >= 2) {
      const right = blocks[blocks.length - 1] as { score: number; sum: number; count: number };
      const left = blocks[blocks.length - 2] as { score: number; sum: number; count: number };
      if (left.sum / left.count <= right.sum / right.count) break;
      left.sum += right.sum;
      left.count += right.count;
      left.score = right.score;
      blocks.pop();
    }
  }
  return {
    kind: 'isotonic',
    xs: blocks.map((block) => block.score),
    ys: blocks.map((block) => block.sum / block.count),
  };
}

/** `ln(1 + exp(value))` evaluated stably for any finite value. */
function softplus(value: number): number {
  return Math.max(value, 0) + Math.log1p(Math.exp(-Math.abs(value)));
}

/**
 * Fit beta calibration (Kull, Silva Filho and Flach, AISTATS 2017) on raw logits and labels:
 * `q = sigmoid(a * ln(s) - b * ln(1 - s) + c)` with `s = sigmoid(raw)`.
 *
 * The three-parameter logistic is fitted on the log-score and log-complement features; a map
 * whose fitted slope on either side is negative is not monotone in the score, so it falls back
 * to the Platt map on the same rows instead of inverting the ranking.
 */
export function fitBeta(scores: readonly number[], labels: readonly boolean[]): Calibrator {
  if (scores.length !== labels.length) throw new Error('policy: scores and labels must align');
  if (scores.length === 0) throw new Error('policy: training rows need both classes');
  const design = scores.map((raw) => [1, -softplus(-raw), softplus(raw)]);
  const beta = irls(design, labels, POLICY_RIDGE, POLICY_ITERATIONS, POLICY_TOLERANCE);
  const scoreSlope = beta[1] as number;
  const complementSlope = beta[2] as number;
  if (scoreSlope < 0 || complementSlope < 0) return fitPlatt(scores, labels);
  return { kind: 'beta', scoreSlope, complementSlope, intercept: beta[0] as number };
}

/** Average binary log-loss of calibrated probabilities, with probabilities clamped to [1e-15, 1]. */
export function logLoss(labels: readonly boolean[], probs: readonly number[]): number {
  if (labels.length !== probs.length) throw new Error('policy: labels and probabilities must align');
  if (labels.length === 0) return 0;
  let total = 0;
  for (let index = 0; index < labels.length; index += 1) {
    const p = Math.min(1 - 1e-15, Math.max(1e-15, probs[index] as number));
    const y = labels[index] ? 1 : 0;
    total -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
  }
  return total / labels.length;
}

/** Choose the calibrator with the lower out-of-fold log-loss; a tie chooses Platt. */
export function chooseCalibrator(plattLoss: number, isotonicLoss: number): 'platt' | 'isotonic' {
  return plattLoss <= isotonicLoss ? 'platt' : 'isotonic';
}

/**
 * Choose among Platt, isotonic and beta calibration by out-of-fold log-loss; a tie prefers Platt,
 * then isotonic, so a more expressive map has to earn its place on the source's own rows.
 */
export function chooseSourceCalibrator(
  plattLoss: number,
  isotonicLoss: number,
  betaLoss: number,
): 'platt' | 'isotonic' | 'beta' {
  if (betaLoss < plattLoss && betaLoss < isotonicLoss) return 'beta';
  if (isotonicLoss < plattLoss) return 'isotonic';
  return 'platt';
}

/** Apply a calibrator to a raw logit. */
export function calibrate(calibrator: Calibrator, raw: number): number {
  if (calibrator.kind === 'platt') return sigmoid(calibrator.slope * raw + calibrator.intercept);
  if (calibrator.kind === 'beta') {
    // ln(s) = -softplus(-raw) and ln(1 - s) = -softplus(raw): both stay finite at any logit.
    return sigmoid(
      calibrator.scoreSlope * -softplus(-raw)
      + calibrator.complementSlope * softplus(raw)
      + calibrator.intercept,
    );
  }
  if (calibrator.kind === 'ensemble') {
    let total = 0;
    for (const member of calibrator.members) total += calibrate(member, raw);
    return total / calibrator.members.length;
  }
  const xs = calibrator.xs;
  let value = calibrator.ys[0] as number;
  for (let index = 0; index < xs.length; index += 1) {
    if (raw < (xs[index] as number)) break;
    value = calibrator.ys[index] as number;
  }
  return value;
}

/**
 * Structural equality of two calibrators (round 531): the ensemble choice dedupes identical
 * candidates so a fallback map that reproduces another member cannot be counted twice.
 */
export function sameCalibrator(left: Calibrator, right: Calibrator): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'platt') {
    const other = right as PlattCalibrator;
    return left.slope === other.slope && left.intercept === other.intercept;
  }
  if (left.kind === 'beta') {
    const other = right as BetaCalibrator;
    return left.scoreSlope === other.scoreSlope
      && left.complementSlope === other.complementSlope
      && left.intercept === other.intercept;
  }
  if (left.kind === 'isotonic') {
    const other = right as IsotonicCalibrator;
    return left.xs.length === other.xs.length
      && left.ys.length === other.ys.length
      && left.xs.every((value, index) => value === other.xs[index])
      && left.ys.every((value, index) => value === other.ys[index]);
  }
  const other = right as EnsembleCalibrator;
  return left.members.length === other.members.length
    && left.members.every((member, index) => sameCalibrator(member, other.members[index] as Calibrator));
}

/**
 * Fit weights and calibrator on dev rows with question-grouped folds, keeping every question's
 * candidates together. The returned calibrator is fitted on out-of-fold raw logits so its
 * probability is honest for a question the weights did not see.
 */
export function fitPolicy(rows: readonly TrainingRow[], options: { readonly folds?: number } = {}): FittedPolicy {
  if (rows.length === 0) throw new Error('policy: no training rows');
  const folds = options.folds ?? POLICY_FOLDS;
  if (!Number.isInteger(folds) || folds < 2) throw new Error('policy: folds must be an integer of at least two');
  const oofScores = new Array<number>(rows.length).fill(0);
  const foldWeights: Weights[] = [];
  for (let fold = 0; fold < folds; fold += 1) {
    const train: TrainingRow[] = [];
    const held: number[] = [];
    rows.forEach((row, index) => {
      if (row.question % folds === fold) held.push(index);
      else train.push(row);
    });
    const weights = fitLogistic(train);
    foldWeights.push(weights);
    for (const index of held) {
      oofScores[index] = rawScoreOf((rows[index] as TrainingRow).features, weights);
    }
  }
  const labels = rows.map((row) => row.hit);
  const platt = fitPlatt(oofScores, labels);
  const isotonic = fitIsotonic(oofScores, labels);
  const plattLoss = logLoss(labels, oofScores.map((score) => calibrate(platt, score)));
  const isotonicLoss = logLoss(labels, oofScores.map((score) => calibrate(isotonic, score)));
  const chosenCalibrator = chooseCalibrator(plattLoss, isotonicLoss);
  const calibrators: Readonly<Record<'platt' | 'isotonic', Calibrator>> = { platt, isotonic };
  return {
    weights: fitLogistic(rows),
    foldWeights,
    calibrator: calibrators[chosenCalibrator],
    folds,
    rows: rows.length,
    positives: labels.filter((label) => label).length,
    oofLogLoss: { platt: plattLoss, isotonic: isotonicLoss },
    chosenCalibrator,
  };
}

/** Replace every scored candidate's raw logistic `p` with the policy's calibrated hit probability. */
export function applyPolicy(scored: readonly Scored[], policy: SelectionPolicy): Scored[] {
  return scored.map((entry) => ({
    ...entry,
    p: calibrate(policy.calibrator, rawScoreOf(entry.features, policy.weights)),
  }));
}

/** The largest similarity between one candidate and everything already chosen. */
function maxOverlapOf(chosen: readonly Selectable[], entry: Selectable): number {
  let overlap = 0;
  for (const picked of chosen) {
    overlap = Math.max(overlap, similarityOf(picked.candidate.chart, entry.candidate.chart));
  }
  return overlap;
}

/** Options of the fitted selector beyond the policy itself. */
export interface SelectionOptions {
  readonly preserveModelOrder?: boolean;
  /** Model-chart order while preserving: reply order (default) or score order. */
  readonly modelOrder?: 'origin' | 'score';
  readonly dropSources?: readonly CandidateSource[];
  readonly goldCountPrior?: number;
  /**
   * When set, every additional candidate (after the optional preserve step) is admitted iff its
   * calibrated probability is at least this floor and its overlap-discounted gain is positive; the
   * F1 stopping threshold is not consulted. Absent keeps the round-504 rule byte for byte.
   */
  readonly probabilityFloor?: number;
  /**
   * Optional exponent of the overlap discount in the selection gain `p * (1 - overlap)^exponent`.
   * Absent keeps the round-504 factor `1 - overlap` byte for byte; `0` ranks by calibrated
   * probability alone and larger values discount near-variants more strongly (round 526 arms).
   */
  readonly overlapExponent?: number;
  /**
   * When true (round 530), the selector truncates each candidate list by the expected-F1 plug-in
   * rule: rank the eligible candidates by calibrated `p` and admit the next one only while its
   * probability exceeds `S / (chosen + S_total)`, where `S` sums `p` over the chosen candidates
   * and `S_total` over all eligible ones. No probability floor is consulted.
   */
  readonly expectedF1Cutoff?: boolean;
  /**
   * Verifier warning codes whose carriers are dropped before selection (round 530 veto arm).
   * Absent or empty keeps every verified candidate, byte for byte.
   */
  readonly vetoWarnings?: readonly VerifyCode[];
  /**
   * Graded veto (round 532 veto-graded arm): verifier warning code -> factor in (0, 1) by which
   * the selection probability of its carriers is multiplied before filtering, ranking and floor
   * checks. A candidate carrying several penalized codes takes the smallest factor. Absent or
   * empty leaves every probability unchanged.
   */
  readonly vetoPenalties?: Partial<Record<VerifyCode, number>>;
}

/**
 * Select at most `k` verified candidates: the calibrated stopping rule, or a calibrated
 * probability floor.
 *
 * With `preserveModelOrder`, verified model charts stay in reply order and are never displaced;
 * edits only fill remaining slots. Every additional candidate must clear
 * `q * (1 - overlap) > expected / (chosen + G)`, the exact F1 gain criterion with `G` the dev gold
 * count prior; the selector may therefore return fewer than three charts.
 *
 * When `probabilityFloor` is set (round 525), that threshold is replaced by `q >= probabilityFloor`:
 * a candidate is admitted whenever its calibrated hit probability reaches the floor and its gain
 * over the chosen set is positive. The floor exists because the corpus's golds are near-variants
 * (mean 3.09 golds per question; 95.1% of golds sharing a mark differ from a sibling on one
 * channel), so the `(1 - overlap)` discount of the F1 criterion suppresses exactly the near-variants
 * that reach the golds a question's first choice missed.
 */
export function selectPolicy<T extends Selectable = Scored>(
  scored: readonly T[],
  k: number,
  options: SelectionOptions = {},
): Selection<T> {
  const drop = options.dropSources ?? [];
  const vetoes = options.vetoWarnings ?? [];
  const penalties = options.vetoPenalties;
  const penalized = penalties === undefined
    ? scored
    : scored.map((entry) => {
      let factor = 1;
      for (const code of entry.verdict.codes) {
        const listed = penalties[code];
        if (listed !== undefined && listed < factor) factor = listed;
      }
      return factor === 1 ? entry : ({ ...entry, p: entry.p * factor } as T);
    });
  const cap = Math.max(0, k);
  const remaining = penalized.filter((entry) => entry.verdict.ok
    && !drop.includes(entry.candidate.source)
    && !entry.verdict.codes.some((code) => vetoes.includes(code)));
  const chosen: T[] = [];
  const gains: number[] = [];
  let expected = 0;
  const gold = options.goldCountPrior ?? DEFAULT_GOLD_COUNT_PRIOR;
  const threshold = (): number => (chosen.length === 0 ? 0 : expected / (chosen.length + gold));
  const gainOf = (p: number, overlap: number): number => options.overlapExponent === undefined
    ? p * (1 - overlap)
    : p * (1 - overlap) ** options.overlapExponent;
  if (options.preserveModelOrder === true) {
    const models = remaining
      .filter((entry) => entry.candidate.source === 'model')
      .sort((left, right) => {
        if (options.modelOrder === 'score') {
          const byScore = right.p - left.p;
          if (byScore !== 0) return byScore;
        }
        return (left.candidate.originRank ?? 0) - (right.candidate.originRank ?? 0)
          || left.candidate.id.localeCompare(right.candidate.id);
      });
    for (const entry of models) {
      if (chosen.length >= cap) break;
      const gain = gainOf(entry.p, maxOverlapOf(chosen, entry));
      chosen.push(entry);
      gains.push(gain);
      expected += gain;
    }
  }
  const pool = remaining.filter((entry) => !(options.preserveModelOrder === true && entry.candidate.source === 'model'));
  if (options.expectedF1Cutoff === true) {
    // Expected-F1 plug-in truncation (Zhuang et al. 2026): with S_total the sum of calibrated
    // probabilities over the eligible list and S the sum over the chosen prefix, adding the next
    // ranked candidate raises `2 S_k / (k + S_total)` iff `p > S / (k + S_total)`. The ranked
    // order is descending, so the first rejection ends the list.
    let total = 0;
    for (const entry of remaining) total += entry.p;
    const ranked = [...pool].sort(
      (left, right) => right.p - left.p || left.candidate.id.localeCompare(right.candidate.id),
    );
    let selectedP = 0;
    for (const entry of chosen) selectedP += entry.p;
    for (const entry of ranked) {
      if (chosen.length >= cap) break;
      if (entry.p <= 0 || entry.p * (chosen.length + total) <= selectedP) break;
      chosen.push(entry);
      gains.push(gainOf(entry.p, maxOverlapOf(chosen, entry)));
      selectedP += entry.p;
    }
    return { chosen, gains };
  }
  const floor = options.probabilityFloor;
  while (chosen.length < cap && pool.length > 0) {
    let bestIndex = -1;
    let bestGain = 0;
    for (let index = 0; index < pool.length; index += 1) {
      const entry = pool[index] as T;
      if (floor !== undefined && entry.p < floor) continue;
      const gain = gainOf(entry.p, maxOverlapOf(chosen, entry));
      if (bestIndex === -1 || gain > bestGain) {
        bestIndex = index;
        bestGain = gain;
        continue;
      }
      if (gain === bestGain) {
        const incumbent = pool[bestIndex] as T;
        if (entry.p > incumbent.p || (entry.p === incumbent.p && entry.candidate.id < incumbent.candidate.id)) {
          bestIndex = index;
        }
      }
    }
    if (bestIndex === -1) break;
    if (floor === undefined ? bestGain <= threshold() : bestGain <= 0) break;
    const picked = pool[bestIndex] as T;
    chosen.push(picked);
    gains.push(bestGain);
    expected += bestGain;
    pool.splice(bestIndex, 1);
  }
  return { chosen, gains };
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read one finite number field, refusing anything else. */
export function finiteNumber(record: Record<string, unknown>, key: string, at: string, prefix = 'policy'): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${prefix}: ${at}.${key} must be a finite number`);
  }
  return value;
}

/** Validate a `dropSources` list, so a typo or a non-list is refused before a replay starts. */
export function dropSourcesFromJson(raw: unknown, prefix = 'policy'): CandidateSource[] {
  if (!Array.isArray(raw)
    || raw.some((entry) => typeof entry !== 'string' || !(CANDIDATE_SOURCES as readonly string[]).includes(entry))) {
    throw new Error(`${prefix}: dropSources must list candidate sources`);
  }
  return raw as CandidateSource[];
}

/** Validate a positive, finite gold-count prior. */
export function goldCountPriorFromJson(raw: unknown, prefix = 'policy'): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(`${prefix}: goldCountPrior must be a positive number`);
  }
  return raw;
}

/** One weight that older policies may omit: present means a finite number, absent means zero. */
function optionalWeight(record: Record<string, unknown>, key: string): number {
  if (record[key] === undefined) return 0;
  return finiteNumber(record, key, 'weights');
}

/**
 * Validate a weights object read from JSON.
 *
 * The shared five weights are required; the candidate-side weights default to zero when a policy
 * frozen before their round is read (round 507 for the first seven, round 510 for `sourceCoerce`,
 * round 512 for `sourceAxis`), so old frozen files still score exactly as they did.
 */
function weightsFromJson(raw: unknown): Weights {
  if (!isRecord(raw)) throw new Error('policy: weights must be an object');
  return {
    bias: finiteNumber(raw, 'bias', 'weights'),
    grounding: finiteNumber(raw, 'grounding', 'weights'),
    typeCompat: finiteNumber(raw, 'typeCompat', 'weights'),
    rolePrior: finiteNumber(raw, 'rolePrior', 'weights'),
    cueAgreement: finiteNumber(raw, 'cueAgreement', 'weights'),
    modelSupport: finiteNumber(raw, 'modelSupport', 'weights'),
    sourceSwap: optionalWeight(raw, 'sourceSwap'),
    sourceReplace: optionalWeight(raw, 'sourceReplace'),
    sourceAggregate: optionalWeight(raw, 'sourceAggregate'),
    sourceTransform: optionalWeight(raw, 'sourceTransform'),
    sourceMirror: optionalWeight(raw, 'sourceMirror'),
    sourceCoerce: optionalWeight(raw, 'sourceCoerce'),
    questionSupport: optionalWeight(raw, 'questionSupport'),
    schemaRoleCompat: optionalWeight(raw, 'schemaRoleCompat'),
    sourceAxis: optionalWeight(raw, 'sourceAxis'),
  };
}

/** Validate a calibrator object read from JSON; `prefix` names the format in the error. */
export function calibratorFromJson(raw: unknown, prefix = 'policy'): Calibrator {
  if (!isRecord(raw)) throw new Error(`${prefix}: calibrator must be an object`);
  if (raw['kind'] === 'platt') {
    return {
      kind: 'platt',
      slope: finiteNumber(raw, 'slope', 'calibrator', prefix),
      intercept: finiteNumber(raw, 'intercept', 'calibrator', prefix),
    };
  }
  if (raw['kind'] === 'ensemble') {
    const members = raw['members'];
    if (!Array.isArray(members) || members.length === 0) {
      throw new Error(`${prefix}: calibrator.members must be a non-empty array`);
    }
    return { kind: 'ensemble', members: members.map((member) => calibratorFromJson(member, prefix)) };
  }
  if (raw['kind'] === 'isotonic') {
    const xs = raw['xs'];
    const ys = raw['ys'];
    const listOf = (value: unknown, key: string): number[] => {
      if (!Array.isArray(value) || value.length === 0
        || value.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))) {
        throw new Error(`${prefix}: calibrator.${key} must be a non-empty list of finite numbers`);
      }
      return value as number[];
    };
    const x = listOf(xs, 'xs');
    const y = listOf(ys, 'ys');
    if (x.length !== y.length) throw new Error(`${prefix}: calibrator.xs and ys must align`);
    return { kind: 'isotonic', xs: x, ys: y };
  }
  if (raw['kind'] === 'beta') {
    return {
      kind: 'beta',
      scoreSlope: finiteNumber(raw, 'scoreSlope', 'calibrator', prefix),
      complementSlope: finiteNumber(raw, 'complementSlope', 'calibrator', prefix),
      intercept: finiteNumber(raw, 'intercept', 'calibrator', prefix),
    };
  }
  throw new Error(`${prefix}: calibrator.kind must be platt, isotonic, beta or ensemble`);
}

/** Validate a frozen policy JSON object, so a malformed file is refused before a replay starts. */
export function policyFromJson(raw: unknown): SelectionPolicy {
  if (!isRecord(raw)) throw new Error('policy: not an object');
  const weights = weightsFromJson(raw['weights']);
  const calibrator = calibratorFromJson(raw['calibrator']);
  const preserveModelOrder = raw['preserveModelOrder'];
  if (typeof preserveModelOrder !== 'boolean') throw new Error('policy: preserveModelOrder must be a boolean');
  const modelOrderRaw = raw['modelOrder'];
  if (modelOrderRaw !== undefined && modelOrderRaw !== 'origin' && modelOrderRaw !== 'score') {
    throw new Error('policy: modelOrder must be origin or score');
  }
  const dropSources = dropSourcesFromJson(raw['dropSources']);
  const goldCountPrior = goldCountPriorFromJson(raw['goldCountPrior']);
  return {
    weights,
    calibrator,
    preserveModelOrder,
    ...(modelOrderRaw === undefined ? {} : { modelOrder: modelOrderRaw }),
    dropSources,
    goldCountPrior,
  };
}
