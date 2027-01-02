import { describe, expect, it } from 'vitest';
import {
  applyPolicy,
  calibrate,
  chooseCalibrator,
  chooseSourceCalibrator,
  DEFAULT_GOLD_COUNT_PRIOR,
  fitBeta,
  fitIsotonic,
  fitLogistic,
  fitPlatt,
  fitPolicy,
  fitWeightVector,
  fitWeightVectorFor,
  PAIRWISE_PAIRS_PER_GROUP,
  logLoss,
  policyFromJson,
  rawScoreOf,
  sameCalibrator,
  selectPolicy,
  type Calibrator,
  type SelectionPolicy,
  type TrainingRow,
} from '../eval/nvbench2/core/policy.js';
import type { Features, Scored, Weights } from '../eval/nvbench2/core/types.js';

const BASE_WEIGHTS: Weights = {
  bias: -0.5,
  grounding: 2,
  typeCompat: 1,
  rolePrior: 0.5,
  cueAgreement: 0.25,
  modelSupport: 0.75,
  sourceSwap: 0,
  sourceReplace: 0,
  sourceAggregate: 0,
  sourceTransform: 0,
  sourceMirror: 0,
  sourceCoerce: 0,
  sourceAxis: 0,
  questionSupport: 0.5,
  schemaRoleCompat: 0.5,
};

function featuresOf(partial: Partial<Features> = {}): Features {
  return {
    grounding: 0, typeCompat: 1, rolePrior: 1, cueAgreement: 0.5, modelSupport: 0,
    sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0,
    sourceCoerce: 0, sourceAxis: 0, questionSupport: 0, schemaRoleCompat: 0, ...partial,
  };
}

function makeRows(): TrainingRow[] {
  const rows: TrainingRow[] = [];
  for (let question = 0; question < 20; question += 1) {
    const strong = question % 2 === 0;
    const grounding = (question % 10) / 10;
    const base: Features = featuresOf({ grounding: strong ? 0.8 : 0.2, modelSupport: strong ? 1 : 0.25 });
    rows.push({ question, features: base, hit: strong || grounding > 0.7 });
    rows.push({ question, features: featuresOf({ grounding: 0.1, typeCompat: 0.5, modelSupport: 0.25 }), hit: question % 3 === 0 });
    rows.push({ question, features: featuresOf({ grounding: 0.4, rolePrior: 0.3, modelSupport: 0.5 }), hit: question % 5 === 0 });
  }
  return rows;
}

function scored(
  id: string,
  p: number,
  options: {
    readonly field?: string;
    readonly source?: Scored['candidate']['source'];
    readonly originRank?: number;
    readonly ok?: boolean;
  } = {},
): Scored {
  const field = options.field ?? id;
  return {
    candidate: {
      id,
      source: options.source ?? 'model',
      chart: { mark: 'bar', encoding: { x: { field }, y: { aggregate: 'count' } } },
      signature: `${field}|bar`,
      ...(options.originRank === undefined ? {} : { originRank: options.originRank }),
    },
    p,
    features: featuresOf(),
    verdict: { ok: options.ok ?? true, codes: [], fixes: [], needsModel: false },
  };
}

const POLICY: SelectionPolicy = {
  weights: BASE_WEIGHTS,
  calibrator: { kind: 'platt', slope: 1, intercept: 0 },
  preserveModelOrder: false,
  dropSources: [],
  goldCountPrior: 3,
};

describe('rawScoreOf', () => {
  it('is the weighted sum of the features plus the bias', () => {
    const features = featuresOf({ grounding: 1, typeCompat: 0.5, rolePrior: 0.5, cueAgreement: 1, modelSupport: 0.5 });
    expect(rawScoreOf(features, BASE_WEIGHTS)).toBeCloseTo(
      -0.5 + 2 * 1 + 1 * 0.5 + 0.5 * 0.5 + 0.25 * 1 + 0.75 * 0.5,
      12,
    );
  });
});

describe('fitLogistic', () => {
  it('recovers the sign of a separable feature and is deterministic', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [];
    for (let index = 0; index < 12; index += 1) {
      rows.push({ features: featuresOf({ grounding: index < 6 ? 0.9 : 0.1 }), hit: index < 6 });
    }
    const first = fitLogistic(rows);
    const second = fitLogistic(rows);
    expect(first).toEqual(second);
    expect(first.grounding).toBeGreaterThan(0);
    const positive = rawScoreOf(featuresOf({ grounding: 0.9 }), first);
    const negative = rawScoreOf(featuresOf({ grounding: 0.1 }), first);
    expect(positive).toBeGreaterThan(negative);
  });

  it('stops after the iteration cap when asked to', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [
      { features: featuresOf({ grounding: 1 }), hit: true },
      { features: featuresOf({ grounding: 0 }), hit: false },
    ];
    const oneStep = fitLogistic(rows, { iterations: 1 });
    const converged = fitLogistic(rows);
    expect(oneStep).not.toEqual(converged);
    expect(Number.isFinite(oneStep.grounding)).toBe(true);
  });

  it('refuses empty rows and rows with a single class', () => {
    expect(() => fitLogistic([])).toThrow('policy: training rows need both classes');
    expect(() => fitLogistic([{ features: featuresOf(), hit: true }])).toThrow(
      'policy: training rows need both classes',
    );
  });

  it('refuses a singular design when no ridge is applied', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [
      { features: featuresOf({ grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0 }), hit: true },
      { features: featuresOf({ grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0 }), hit: false },
    ];
    expect(() => fitLogistic(rows, { ridge: 0 })).toThrow('policy: singular system');
  });
});

describe('fitPlatt', () => {
  it('fits a positive slope when higher scores mean more hits', () => {
    const scores = [0, 0, 1, 1, 2, 2, 3, 3];
    const labels = [false, false, false, true, true, true, true, true];
    const calibrator = fitPlatt(scores, labels);
    expect(calibrator.kind).toBe('platt');
    expect(calibrator.slope).toBeGreaterThan(0);
    expect(calibrate(calibrator, 3)).toBeGreaterThan(calibrate(calibrator, 0));
  });

  it('clamps a negative slope to a constant base-rate probability', () => {
    const scores = [0, 0, 1, 1, 2, 2, 3, 3];
    const labels = [true, true, true, false, false, false, false, false];
    const calibrator = fitPlatt(scores, labels);
    expect(calibrator).toEqual({ kind: 'platt', slope: 0, intercept: expect.closeTo(Math.log(3 / 5), 10) });
    expect(calibrate(calibrator, 100)).toBeCloseTo(3 / 8, 10);
  });

  it('refuses empty or misaligned calibration rows', () => {
    expect(() => fitPlatt([], [])).toThrow('policy: training rows need both classes');
    expect(() => fitPlatt([0.1], [true, false])).toThrow('policy: scores and labels must align');
  });
});

describe('fitBeta', () => {
  it('fits positive slopes on the log-score and log-complement features', () => {
    const scores = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6];
    const labels = [false, false, false, false, false, false, true, true, true, true, true, true];
    const calibrator = fitBeta(scores, labels);
    expect(calibrator.kind).toBe('beta');
    if (calibrator.kind !== 'beta') throw new Error('expected a beta calibrator');
    expect(calibrator.scoreSlope).toBeGreaterThan(0);
    expect(calibrator.complementSlope).toBeGreaterThan(0);
    expect(calibrate(calibrator, 4)).toBeGreaterThan(calibrate(calibrator, -4));
  });

  it('evaluates the beta map in log space so extreme logits stay finite', () => {
    // q = sigmoid(a * ln s - b * ln(1 - s) + c) with s = sigmoid(raw); at raw = ln 3, s = 3/4.
    expect(calibrate({ kind: 'beta', scoreSlope: 1, complementSlope: 0, intercept: 0 }, Math.log(3))).toBeCloseTo(3 / 7, 12);
    expect(calibrate({ kind: 'beta', scoreSlope: 0, complementSlope: 1, intercept: 0 }, 0)).toBeCloseTo(2 / 3, 12);
    const wide: Calibrator = { kind: 'beta', scoreSlope: 1, complementSlope: 1, intercept: 1 };
    expect(Number.isFinite(calibrate(wide, 1e6))).toBe(true);
    expect(Number.isFinite(calibrate(wide, -1e6))).toBe(true);
  });

  it('falls back to the source-side Platt map when a fitted slope is negative', () => {
    const decreasing = fitBeta([0, 1, 2, 3, 4, 5, 6, 7], [true, true, true, true, false, false, false, false]);
    expect(decreasing.kind).toBe('platt');
    expect(calibrate(decreasing, 100)).toBeCloseTo(0.5, 12);
  });

  it('refuses empty, misaligned or single-class rows', () => {
    expect(() => fitBeta([], [])).toThrow('policy: training rows need both classes');
    expect(() => fitBeta([0.1], [true, false])).toThrow('policy: scores and labels must align');
    expect(() => fitBeta([0.1, 0.2], [true, true])).toThrow('policy: training rows need both classes');
  });
});

describe('fitIsotonic', () => {
  it('pools adjacent violators into a non-decreasing step map', () => {
    const calibrator = fitIsotonic([0.1, 0.2, 0.3, 0.4], [true, false, false, true]);
    expect(calibrator).toEqual({ kind: 'isotonic', xs: [0.3, 0.4], ys: [1 / 3, 1] });
    expect(calibrate(calibrator, 0.05)).toBeCloseTo(1 / 3, 12);
    expect(calibrate(calibrator, 0.35)).toBeCloseTo(1 / 3, 12);
    expect(calibrate(calibrator, 0.4)).toBe(1);
    expect(calibrate(calibrator, 0.9)).toBe(1);
  });

  it('merges equal scores before the violation pass and keeps increasing labels apart', () => {
    const merged = fitIsotonic([0.5, 0.5], [false, true]);
    expect(merged).toEqual({ kind: 'isotonic', xs: [0.5], ys: [0.5] });
    const increasing = fitIsotonic([0.1, 0.2], [false, true]);
    expect(increasing).toEqual({ kind: 'isotonic', xs: [0.1, 0.2], ys: [0, 1] });
    expect(calibrate(increasing, 0.15)).toBe(0);
  });

  it('refuses empty or misaligned inputs', () => {
    expect(() => fitIsotonic([], [])).toThrow('policy: no calibration rows');
    expect(() => fitIsotonic([0.1], [])).toThrow('policy: scores and labels must align');
  });
});

describe('logLoss', () => {
  it('averages the binary cross-entropy and clamps extreme probabilities', () => {
    expect(logLoss([true, false], [1, 0])).toBeLessThan(1e-12);
    expect(logLoss([true, false], [0, 1])).toBeGreaterThan(34);
    expect(logLoss([true, false], [0, 1])).toBeLessThan(35);
  });

  it('returns zero for no rows and refuses misaligned inputs', () => {
    expect(logLoss([], [])).toBe(0);
    expect(() => logLoss([true], [0.5, 0.5])).toThrow('policy: labels and probabilities must align');
  });
});

describe('chooseCalibrator', () => {
  it('chooses the map with lower out-of-fold log-loss and breaks ties toward Platt', () => {
    expect(chooseCalibrator(0.4, 0.5)).toBe('platt');
    expect(chooseCalibrator(0.4, 0.4)).toBe('platt');
    expect(chooseCalibrator(0.6, 0.5)).toBe('isotonic');
  });
});

describe('chooseSourceCalibrator', () => {
  it('chooses the lowest loss of three and breaks ties toward Platt, then isotonic', () => {
    expect(chooseSourceCalibrator(0.4, 0.5, 0.5)).toBe('platt');
    expect(chooseSourceCalibrator(0.4, 0.4, 0.4)).toBe('platt');
    expect(chooseSourceCalibrator(0.4, 0.3, 0.3)).toBe('isotonic');
    expect(chooseSourceCalibrator(0.5, 0.3, 0.4)).toBe('isotonic');
    expect(chooseSourceCalibrator(0.4, 0.5, 0.3)).toBe('beta');
  });
});

describe('calibrate — ensemble calibrator (round 530)', () => {
  it('averages member probabilities and accepts a single member', () => {
    const ensemble: Calibrator = {
      kind: 'ensemble',
      members: [
        { kind: 'platt', slope: 1, intercept: 0 },
        { kind: 'platt', slope: 0, intercept: 0 },
      ],
    };
    expect(calibrate(ensemble, 0.8)).toBeCloseTo((1 / (1 + Math.exp(-0.8)) + 0.5) / 2, 12);
    const single: Calibrator = { kind: 'ensemble', members: [{ kind: 'platt', slope: 2, intercept: -1 }] };
    expect(calibrate(single, 0.5)).toBeCloseTo(calibrate({ kind: 'platt', slope: 2, intercept: -1 }, 0.5), 12);
  });
});

describe('sameCalibrator (round 531 ensemble dedupe)', () => {
  const platt: Calibrator = { kind: 'platt', slope: 1.5, intercept: -0.25 };
  const isotonic: Calibrator = { kind: 'isotonic', xs: [0, 1], ys: [0, 1] };
  const beta: Calibrator = { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.1 };

  it('compares every calibrator kind structurally', () => {
    expect(sameCalibrator(platt, { kind: 'platt', slope: 1.5, intercept: -0.25 })).toBe(true);
    expect(sameCalibrator(platt, { kind: 'platt', slope: 1.5, intercept: 0 })).toBe(false);
    expect(sameCalibrator(isotonic, { kind: 'isotonic', xs: [0, 1], ys: [0, 1] })).toBe(true);
    expect(sameCalibrator(isotonic, { kind: 'isotonic', xs: [0, 1, 2], ys: [0, 1] })).toBe(false);
    expect(sameCalibrator(isotonic, { kind: 'isotonic', xs: [0, 1], ys: [0, 1, 2] })).toBe(false);
    expect(sameCalibrator(isotonic, { kind: 'isotonic', xs: [0, 2], ys: [0, 1] })).toBe(false);
    expect(sameCalibrator(isotonic, { kind: 'isotonic', xs: [0, 1], ys: [0, 0.5] })).toBe(false);
    expect(sameCalibrator(beta, { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.1 })).toBe(true);
    expect(sameCalibrator(beta, { kind: 'beta', scoreSlope: 1, complementSlope: 0.6, intercept: -0.1 })).toBe(false);
    expect(sameCalibrator(beta, { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: 0 })).toBe(false);
    expect(sameCalibrator(beta, { kind: 'beta', scoreSlope: 2, complementSlope: 0.5, intercept: -0.1 })).toBe(false);
  });

  it('recurses into ensembles and never equates different kinds', () => {
    const nested: Calibrator = { kind: 'ensemble', members: [platt, beta] };
    expect(sameCalibrator(nested, { kind: 'ensemble', members: [platt, beta] })).toBe(true);
    expect(sameCalibrator(nested, { kind: 'ensemble', members: [beta, platt] })).toBe(false);
    expect(sameCalibrator(nested, { kind: 'ensemble', members: [platt] })).toBe(false);
    expect(sameCalibrator(platt, isotonic)).toBe(false);
    expect(sameCalibrator(isotonic, beta)).toBe(false);
  });
});

describe('fitPolicy', () => {
  it('fits weights and a calibrator with out-of-fold log-loss diagnostics', () => {
    const rows = makeRows();
    const policy = fitPolicy(rows, { folds: 5 });
    expect(policy.folds).toBe(5);
    expect(policy.rows).toBe(rows.length);
    expect(policy.positives).toBe(rows.filter((row) => row.hit).length);
    expect(policy.foldWeights).toHaveLength(5);
    expect(policy.calibrator.kind).toBe(policy.chosenCalibrator);
    expect(policy.chosenCalibrator).toBe(
      chooseCalibrator(policy.oofLogLoss.platt, policy.oofLogLoss.isotonic),
    );
    expect(policy.oofLogLoss.platt).toBeGreaterThan(0);
    expect(policy.oofLogLoss.isotonic).toBeGreaterThan(0);
    expect(Number.isFinite(policy.weights.grounding)).toBe(true);
  });

  it('is deterministic and defaults to five folds', () => {
    const rows = makeRows();
    const first = fitPolicy(rows);
    const second = fitPolicy(rows);
    expect(first).toEqual(second);
    expect(first.folds).toBe(5);
  });

  it('refuses empty rows and invalid fold counts', () => {
    expect(() => fitPolicy([])).toThrow('policy: no training rows');
    expect(() => fitPolicy(makeRows(), { folds: 1 })).toThrow('policy: folds must be an integer of at least two');
    expect(() => fitPolicy(makeRows(), { folds: 2.5 })).toThrow('policy: folds must be an integer of at least two');
  });
});

describe('applyPolicy', () => {
  it('replaces each raw score with the calibrated hit probability', () => {
    const calibrator: Calibrator = { kind: 'platt', slope: 2, intercept: 0 };
    const policy: SelectionPolicy = { ...POLICY, calibrator };
    const entry = scored('a', 0.5);
    const [applied] = applyPolicy([entry], policy);
    expect(applied?.p).toBeCloseTo(calibrate(calibrator, rawScoreOf(entry.features, policy.weights)), 12);
    expect(entry.p).toBe(0.5);
  });
});

describe('selectPolicy', () => {
  it('returns nothing for an empty pool, k = 0 or all-rejected candidates', () => {
    expect(selectPolicy([], 3).chosen).toEqual([]);
    expect(selectPolicy([scored('a', 0.9)], 0).chosen).toEqual([]);
    expect(selectPolicy([scored('a', 0.9, { ok: false })], 3).chosen).toEqual([]);
  });

  it('stops adding candidates once the marginal gain cannot raise F1', () => {
    const chosen = selectPolicy([scored('a', 0.9, { field: 'alpha' }), scored('b', 0.1, { field: 'beta' })], 3).chosen;
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['a']);
    // Two confident, distinct candidates both clear the threshold and stop before the third.
    const more = selectPolicy(
      [scored('a', 0.9, { field: 'alpha' }), scored('b', 0.8, { field: 'beta' }), scored('c', 0.2, { field: 'gamma' })],
      3,
    ).chosen;
    expect(more.map((entry) => entry.candidate.id)).toEqual(['a', 'b']);
  });

  it('discounts candidates that overlap an already chosen chart', () => {
    const same = scored('b', 0.8, { field: 'alpha' });
    const chart = { mark: 'bar', encoding: { x: { field: 'alpha' }, y: { aggregate: 'count' } } };
    const first = { ...scored('a', 0.9, { field: 'alpha' }), candidate: { ...scored('a', 0.9, { field: 'alpha' }).candidate, chart } };
    const second = { ...same, candidate: { ...same.candidate, chart } };
    const chosen = selectPolicy([first, second], 3).chosen;
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['a']);
  });

  it('breaks equal-gain ties by higher p and then lower id', () => {
    const chosen = selectPolicy([scored('z', 0.7, { field: 'zeta' }), scored('a', 0.7, { field: 'alpha' })], 3).chosen;
    expect(chosen[0]?.candidate.id).toBe('a');
    const higher = selectPolicy([scored('z', 0.6, { field: 'zeta' }), scored('a', 0.7, { field: 'alpha' })], 3).chosen;
    expect(higher[0]?.candidate.id).toBe('a');
  });

  it('keeps verified model charts first when preserveModelOrder is set', () => {
    const model = scored('m0', 0.4, { field: 'alpha', originRank: 0 });
    const model2 = scored('m1', 0.3, { field: 'beta', originRank: 1 });
    const edit = scored('e1', 0.9, { field: 'gamma', source: 'replace', originRank: 0 });
    const preserved = selectPolicy([edit, model2, model], 3, { preserveModelOrder: true, goldCountPrior: 3 });
    expect(preserved.chosen.map((entry) => entry.candidate.id)).toEqual(['m0', 'm1', 'e1']);
    const full = selectPolicy([edit, model2, model], 3);
    expect(full.chosen[0]?.candidate.id).toBe('e1');
  });

  it('truncates the preserved model charts at k and sorts missing ranks as zero', () => {
    const noRank = scored('m2', 0.9, { field: 'gamma', originRank: undefined });
    const ranked = scored('m0', 0.9, { field: 'alpha', originRank: 1 });
    const top = scored('m1', 0.9, { field: 'beta', originRank: 0 });
    const chosen = selectPolicy([noRank, ranked, top], 2, { preserveModelOrder: true }).chosen;
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['m1', 'm2']);
    const ordered = selectPolicy(
      [scored('b', 0.9, { field: 'beta', originRank: 0 }), scored('a', 0.9, { field: 'alpha', originRank: undefined })],
      2,
      { preserveModelOrder: true },
    ).chosen;
    expect(ordered.map((entry) => entry.candidate.id)).toEqual(['a', 'b']);
  });

  it('drops every listed source from the roster', () => {
    const swap = scored('s', 0.9, { field: 'alpha', source: 'swap' });
    const replace = scored('r', 0.8, { field: 'beta', source: 'replace' });
    const chosen = selectPolicy([swap, replace], 3, { dropSources: ['swap', 'transform'] }).chosen;
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['r']);
  });

  it('uses the default gold-count prior when none is supplied', () => {
    expect(DEFAULT_GOLD_COUNT_PRIOR).toBe(3);
    const pool = [scored('a', 0.9, { field: 'alpha' }), scored('b', 0.23, { field: 'beta' })];
    const defaulted = selectPolicy(pool, 3).chosen.map((entry) => entry.candidate.id);
    const explicit = selectPolicy(pool, 3, { goldCountPrior: 3 }).chosen.map((entry) => entry.candidate.id);
    expect(defaulted).toEqual(explicit);
    expect(defaulted).toEqual(['a']);
  });
});

describe('selectPolicy — probability floor', () => {
  it('admits near-variants down to the floor and stops when no candidate reaches it', () => {
    const pool = [
      scored('a', 0.9, { field: 'alpha' }),
      scored('b', 0.4, { field: 'beta' }),
      scored('c', 0.05, { field: 'gamma' }),
      scored('d', 0.01, { field: 'delta' }),
    ];
    // The round-504 F1 threshold stops after one chart: its overlap-discounted gain is too small.
    expect(selectPolicy(pool, 3).chosen.map((entry) => entry.candidate.id)).toEqual(['a']);
    // A floor of 0.02 keeps the 0.05 near-variant and still refuses the 0.01 chart.
    expect(selectPolicy(pool, 3, { probabilityFloor: 0.02 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b', 'c']);
    // The comparison is inclusive: a candidate exactly at the floor is admitted.
    expect(selectPolicy(pool, 3, { probabilityFloor: 0.05 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b', 'c']);
    // A floor above every probability leaves the pool empty rather than falling back to the reply.
    expect(selectPolicy(pool, 3, { probabilityFloor: 0.95 }).chosen).toEqual([]);
    // A floor of zero fills k whenever k verified candidates exist.
    expect(selectPolicy(pool, 3, { probabilityFloor: 0 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b', 'c']);
  });

  it('still refuses an exact duplicate of a chosen chart and respects k and the drop list', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'alpha' }, y: { aggregate: 'count' } } };
    const first = scored('a', 0.9, { field: 'alpha' });
    const duplicate = scored('b', 0.8, { field: 'alpha' });
    const withChart = (entry: Scored): Scored => ({ ...entry, candidate: { ...entry.candidate, chart } });
    expect(selectPolicy([withChart(first), withChart(duplicate)], 3, { probabilityFloor: 0.01 }).chosen
      .map((entry) => entry.candidate.id)).toEqual(['a']);
    const three = [
      scored('a', 0.9, { field: 'alpha' }),
      scored('b', 0.8, { field: 'beta' }),
      scored('c', 0.7, { field: 'gamma' }),
    ];
    expect(selectPolicy(three, 2, { probabilityFloor: 0.01 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b']);
    expect(selectPolicy([...three, scored('s', 0.6, { field: 'delta', source: 'swap' })], 3, {
      probabilityFloor: 0.01,
      dropSources: ['swap'],
    }).chosen.map((entry) => entry.candidate.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the preserve step independent of the floor and keeps the same tie order', () => {
    const model = scored('m0', 0.001, { field: 'alpha', originRank: 0 });
    const edit = scored('e1', 0.5, { field: 'beta', source: 'replace' });
    const chosen = selectPolicy([edit, model], 3, { preserveModelOrder: true, probabilityFloor: 0.4 }).chosen;
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['m0', 'e1']);
    const tied = selectPolicy([scored('z', 0.5, { field: 'zeta' }), scored('a', 0.5, { field: 'alpha' })], 3, {
      probabilityFloor: 0.01,
    }).chosen;
    expect(tied.map((entry) => entry.candidate.id)).toEqual(['a', 'z']);
  });
});

describe('selectPolicy — expected-F1 cutoff (round 530 arm)', () => {
  it('picks the expected-F1 optimal depth per question without a floor', () => {
    // The paper's worked example: 0.9, 0.8, 0.4, 0.1 give S_total 2.2 and depth 2
    // (F1(1) 0.5625, F1(2) 0.8095, F1(3) 0.8077, F1(4) 0.7097).
    const pool = [
      scored('a', 0.9, { field: 'alpha' }),
      scored('b', 0.8, { field: 'beta' }),
      scored('c', 0.4, { field: 'gamma' }),
      scored('d', 0.1, { field: 'delta' }),
    ];
    const chosen = selectPolicy(pool, 3, { expectedF1Cutoff: true });
    expect(chosen.chosen.map((entry) => entry.candidate.id)).toEqual(['a', 'b']);
    expect(chosen.gains).toHaveLength(2);
    // A second question with flatter probabilities keeps the third chart: with S_total 1.5 the
    // thresholds are 0.5/2.5 = 0.2 and 1.0/3.5 = 0.2857, both below the next probability.
    const flat = [
      scored('a', 0.5, { field: 'alpha' }),
      scored('b', 0.5, { field: 'beta' }),
      scored('c', 0.4, { field: 'gamma' }),
      scored('d', 0.1, { field: 'delta' }),
    ];
    expect(selectPolicy(flat, 3, { expectedF1Cutoff: true }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b', 'c']);
  });

  it('caps at k, orders ties by id, refuses zero probabilities and handles an empty pool', () => {
    const tied = [
      scored('b', 0.6, { field: 'beta' }),
      scored('a', 0.6, { field: 'alpha' }),
      scored('c', 0.6, { field: 'gamma' }),
    ];
    expect(selectPolicy(tied, 2, { expectedF1Cutoff: true }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b']);
    expect(selectPolicy([scored('a', 0, { field: 'alpha' })], 3, { expectedF1Cutoff: true }).chosen).toEqual([]);
    expect(selectPolicy([], 3, { expectedF1Cutoff: true }).chosen).toEqual([]);
    const rejected = { ...scored('x', 0.9, { field: 'x' }), verdict: { ok: false, codes: [], fixes: [], needsModel: false } };
    expect(selectPolicy([rejected], 3, { expectedF1Cutoff: true }).chosen).toEqual([]);
  });

  it('applies the cutoff after the preserved model charts and ignores the floor', () => {
    const model = scored('m0', 0.001, { field: 'alpha', originRank: 0 });
    const edit = scored('e1', 0.5, { field: 'beta', source: 'replace' });
    const chosen = selectPolicy([edit, model], 3, {
      preserveModelOrder: true,
      probabilityFloor: 0.9,
      expectedF1Cutoff: true,
    }).chosen;
    // The floor is not consulted under the cutoff rule; the preserved model chart is kept and the
    // edit clears S / (chosen + S_total) = 0.001 / 1.501.
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['m0', 'e1']);
  });
});

describe('selectPolicy — veto warnings (round 530 arm)', () => {
  const flagged = (id: string, p: number, field: string, code: 'W_AGG_UNGROUNDED' | 'W_UNGROUNDED' = 'W_AGG_UNGROUNDED'): Scored => ({
    ...scored(id, p, { field }),
    verdict: { ok: true, codes: [code], fixes: [], needsModel: false },
  });

  it('drops candidates carrying a vetoed warning before ranking', () => {
    const pool = [
      flagged('a', 0.95, 'alpha'),
      scored('b', 0.4, { field: 'beta' }),
      flagged('c', 0.3, 'gamma', 'W_UNGROUNDED'),
    ];
    expect(selectPolicy(pool, 3, { probabilityFloor: 0.01, vetoWarnings: ['W_AGG_UNGROUNDED'] }).chosen
      .map((entry) => entry.candidate.id)).toEqual(['b', 'c']);
    expect(selectPolicy(pool, 3, { probabilityFloor: 0.01 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b', 'c']);
    // A warning that is not listed as a veto is kept; an empty veto list changes nothing.
    expect(selectPolicy(pool, 3, { probabilityFloor: 0.01, vetoWarnings: ['W_FILTER_UNGROUNDED'] }).chosen
      .map((entry) => entry.candidate.id)).toEqual(['a', 'b', 'c']);
    expect(selectPolicy(pool, 3, { expectedF1Cutoff: true, vetoWarnings: ['W_AGG_UNGROUNDED'] }).chosen
      .map((entry) => entry.candidate.id)).toEqual(['b', 'c']);
    // Every candidate vetoed: the selector returns nothing rather than falling back.
    expect(selectPolicy([flagged('a', 0.95, 'alpha')], 3, {
      probabilityFloor: 0.01,
      vetoWarnings: ['W_AGG_UNGROUNDED'],
    }).chosen).toEqual([]);
  });
});

describe('selectPolicy — graded veto penalties (round 532 arm)', () => {
  const flagged = (id: string, p: number, field: string, codes: ('W_AGG_UNGROUNDED' | 'W_UNGROUNDED' | 'W_FILTER_UNGROUNDED')[]): Scored => ({
    ...scored(id, p, { field }),
    verdict: { ok: true, codes, fixes: [], needsModel: false },
  });

  it('scales the selection probability of penalized carriers and keeps the smallest factor', () => {
    const pool = [
      flagged('a', 0.9, 'alpha', ['W_UNGROUNDED']),
      scored('b', 0.6, { field: 'beta' }),
      flagged('c', 0.8, 'gamma', ['W_UNGROUNDED', 'W_FILTER_UNGROUNDED']),
      flagged('d', 0.7, 'delta', ['W_AGG_UNGROUNDED']),
    ];
    // 0.9 * 0.5 = 0.45; c takes min(0.5, 0.25) = 0.25 so 0.8 * 0.25 = 0.2; d carries an
    // unpenalized code and keeps 0.7; order becomes d (0.7), b (0.6), a (0.45), c (0.2).
    const chosen = selectPolicy(pool, 4, {
      probabilityFloor: 0.01,
      vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 },
    }).chosen;
    expect(chosen.map((entry) => entry.candidate.id)).toEqual(['d', 'b', 'a', 'c']);
    expect(chosen.map((entry) => entry.p)).toEqual([0.7, 0.6, 0.45, 0.2]);
    // The penalty moves the floor: a falls out at 0.45 < 0.5, d stays.
    expect(selectPolicy(pool, 4, {
      probabilityFloor: 0.5,
      vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 },
    }).chosen.map((entry) => entry.candidate.id)).toEqual(['d', 'b']);
    // An unlisted code leaves its carrier untouched, so only c drops to 0.4; an empty map keeps
    // every probability and the order returns to a (0.9), c (0.8), d (0.7), b (0.6).
    expect(selectPolicy(pool, 4, { probabilityFloor: 0.01, vetoPenalties: { W_FILTER_UNGROUNDED: 0.5 } })
      .chosen.map((entry) => entry.candidate.id)).toEqual(['a', 'd', 'b', 'c']);
    expect(selectPolicy(pool, 4, { probabilityFloor: 0.01, vetoPenalties: {} })
      .chosen.map((entry) => entry.candidate.id)).toEqual(['a', 'c', 'd', 'b']);
    // A hard veto still drops the carrier even when a graded penalty is also listed.
    expect(selectPolicy(pool, 4, {
      probabilityFloor: 0.01,
      vetoWarnings: ['W_UNGROUNDED'],
      vetoPenalties: { W_UNGROUNDED: 0.5 },
    }).chosen.map((entry) => entry.candidate.id)).toEqual(['d', 'b']);
  });
});

describe('selectPolicy — overlap exponent (round 526 arm)', () => {
  function nearVariant(): Scored[] {
    const base = scored('a', 0.9, { field: 'alpha' });
    const variant: Scored = {
      ...scored('b', 0.4, { field: 'alpha' }),
      candidate: {
        id: 'b',
        source: 'model',
        chart: { mark: 'bar', encoding: { x: { field: 'alpha' }, y: { aggregate: 'count' }, color: { field: 'beta' } } },
        signature: 'variant',
      },
    };
    const distant = scored('c', 0.2, { field: 'gamma' });
    const distantChart: Scored = {
      ...distant,
      candidate: {
        id: 'c',
        source: 'model',
        chart: { mark: 'point', encoding: { x: { field: 'gamma' }, y: { field: 'beta' } } },
        signature: 'distant',
      },
    };
    return [base, variant, distantChart];
  }

  it('ranks by probability at exponent zero and discounts near-variants at exponent one', () => {
    const pool = nearVariant();
    expect(selectPolicy(pool, 2, { probabilityFloor: 0.01 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'c']);
    expect(selectPolicy(pool, 2, { probabilityFloor: 0.01, overlapExponent: 0 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'b']);
    expect(selectPolicy(pool, 2, { probabilityFloor: 0.01, overlapExponent: 2 }).chosen.map((entry) => entry.candidate.id))
      .toEqual(['a', 'c']);
    // The exponent also shapes the preserve step's expected gain.
    const preserved = selectPolicy(
      [pool[0] as Scored, { ...(pool[1] as Scored), candidate: { ...(pool[1] as Scored).candidate, source: 'replace' } }],
      1,
      { preserveModelOrder: true, probabilityFloor: 0.01, overlapExponent: 0 },
    );
    expect(preserved.chosen.map((entry) => entry.candidate.id)).toEqual(['a']);
  });
});

describe('policyFromJson — ensemble calibrator (round 530)', () => {
  it('round-trips an ensemble calibrator and refuses malformed members', () => {
    const ensemble = {
      kind: 'ensemble',
      members: [
        { kind: 'platt', slope: 1, intercept: 0 },
        { kind: 'beta', scoreSlope: 1, complementSlope: 2, intercept: 0.5 },
      ],
    };
    expect(policyFromJson(JSON.parse(JSON.stringify({ ...POLICY, calibrator: ensemble }))).calibrator)
      .toEqual(ensemble);
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'ensemble' } })).toThrow(
      'policy: calibrator.members must be a non-empty array',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'ensemble', members: [] } })).toThrow(
      'policy: calibrator.members must be a non-empty array',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'ensemble', members: [{ kind: 'other' }] } }))
      .toThrow('policy: calibrator.kind must be platt, isotonic, beta or ensemble');
  });
});

describe('policyFromJson', () => {
  it('round-trips a frozen policy through JSON', () => {
    const parsed = policyFromJson(JSON.parse(JSON.stringify(POLICY)));
    expect(parsed).toEqual(POLICY);
    const isotonic = policyFromJson({
      ...POLICY,
      calibrator: { kind: 'isotonic', xs: [0.2, 0.8], ys: [0.1, 0.9] },
    });
    expect(isotonic.calibrator).toEqual({ kind: 'isotonic', xs: [0.2, 0.8], ys: [0.1, 0.9] });
    const beta = policyFromJson({
      ...POLICY,
      calibrator: { kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.2 },
    });
    expect(beta.calibrator).toEqual({ kind: 'beta', scoreSlope: 1, complementSlope: 0.5, intercept: -0.2 });
  });

  it('refuses malformed policies', () => {
    expect(() => policyFromJson(null)).toThrow('policy: not an object');
    expect(() => policyFromJson([])).toThrow('policy: not an object');
    expect(() => policyFromJson({ ...POLICY, weights: 'x' })).toThrow('policy: weights must be an object');
    expect(() => policyFromJson({ ...POLICY, weights: { ...BASE_WEIGHTS, bias: 'x' } })).toThrow(
      'policy: weights.bias must be a finite number',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: 'x' })).toThrow('policy: calibrator must be an object');
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'other' } })).toThrow('policy: calibrator.kind must be platt, isotonic, beta or ensemble');
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'platt', slope: 'x', intercept: 0 } })).toThrow(
      'policy: calibrator.slope must be a finite number',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'platt', slope: 1, intercept: 'x' } })).toThrow(
      'policy: calibrator.intercept must be a finite number',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'isotonic', xs: [], ys: [] } })).toThrow(
      'policy: calibrator.xs must be a non-empty list of finite numbers',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'isotonic', xs: [0.1], ys: [0.1, 0.2] } })).toThrow(
      'policy: calibrator.xs and ys must align',
    );
    expect(() => policyFromJson({ ...POLICY, calibrator: { kind: 'isotonic', xs: [0.1], ys: ['x'] } })).toThrow(
      'policy: calibrator.ys must be a non-empty list of finite numbers',
    );
    expect(() => policyFromJson({
      ...POLICY,
      calibrator: { kind: 'beta', scoreSlope: 'x', complementSlope: 1, intercept: 0 },
    })).toThrow('policy: calibrator.scoreSlope must be a finite number');
    expect(() => policyFromJson({
      ...POLICY,
      calibrator: { kind: 'beta', scoreSlope: 1, complementSlope: 'x', intercept: 0 },
    })).toThrow('policy: calibrator.complementSlope must be a finite number');
    expect(() => policyFromJson({
      ...POLICY,
      calibrator: { kind: 'beta', scoreSlope: 1, complementSlope: 1, intercept: 'x' },
    })).toThrow('policy: calibrator.intercept must be a finite number');
    expect(() => policyFromJson({ ...POLICY, preserveModelOrder: 'yes' })).toThrow('policy: preserveModelOrder must be a boolean');
    expect(() => policyFromJson({ ...POLICY, dropSources: ['bogus'] })).toThrow('policy: dropSources must list candidate sources');
    expect(() => policyFromJson({ ...POLICY, dropSources: 'swap' })).toThrow('policy: dropSources must list candidate sources');
    expect(() => policyFromJson({ ...POLICY, goldCountPrior: 0 })).toThrow('policy: goldCountPrior must be a positive number');
    expect(() => policyFromJson({ ...POLICY, goldCountPrior: '3' })).toThrow('policy: goldCountPrior must be a positive number');
  });
});

describe('policy — candidate-side weights (round 507)', () => {
  it('fits a positive weight to each edit-family indicator when only that family hits', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [];
    for (let index = 0; index < 40; index += 1) {
      const hit = index % 2 === 0;
      rows.push({ features: featuresOf({ sourceMirror: hit ? 1 : 0 }), hit });
    }
    const weights = fitLogistic(rows);
    expect(weights.sourceMirror).toBeGreaterThan(0);
    // Families that never occur in the rows get no signal beyond the ridge and stay near zero.
    expect(Math.abs(weights.sourceAggregate)).toBeLessThan(0.05);
    expect(rawScoreOf(featuresOf({ sourceMirror: 1 }), weights))
      .toBeGreaterThan(rawScoreOf(featuresOf({ sourceMirror: 0 }), weights));
  });

  it('fits and reads back the question-support and schema-role weights', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [];
    for (let index = 0; index < 40; index += 1) {
      const hit = index % 2 === 0;
      rows.push({
        features: featuresOf({ questionSupport: hit ? 1 : 0, schemaRoleCompat: hit ? 1 : 0 }),
        hit,
      });
    }
    const weights = fitLogistic(rows);
    expect(weights.questionSupport + weights.schemaRoleCompat).toBeGreaterThan(0);
    const roundTripped = policyFromJson({
      ...POLICY,
      weights: JSON.parse(JSON.stringify(weights)),
    });
    expect(roundTripped.weights).toEqual(weights);
    expect(rawScoreOf(featuresOf({ questionSupport: 1, schemaRoleCompat: 1 }), roundTripped.weights))
      .toBeCloseTo(rawScoreOf(featuresOf({ questionSupport: 1, schemaRoleCompat: 1 }), weights), 12);
  });

  it('reads a pre-round-507 policy as zero candidate-side weights and refuses a bad new weight', () => {
    const legacy = {
      bias: -0.5, grounding: 2, typeCompat: 1, rolePrior: 0.5, cueAgreement: 0.25, modelSupport: 0.75,
    };
    const parsed = policyFromJson({ ...POLICY, weights: legacy });
    expect(parsed.weights).toEqual({ ...legacy, sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0, questionSupport: 0, schemaRoleCompat: 0, sourceAxis: 0 });
    const features = featuresOf({ sourceMirror: 1, sourceCoerce: 1, sourceAxis: 1, questionSupport: 1, schemaRoleCompat: 1 });
    expect(rawScoreOf(features, parsed.weights)).toBe(rawScoreOf(features, { ...BASE_WEIGHTS, sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0, questionSupport: 0, schemaRoleCompat: 0, sourceAxis: 0 }));
    expect(() => policyFromJson({ ...POLICY, weights: { ...BASE_WEIGHTS, questionSupport: 'x' } })).toThrow(
      'policy: weights.questionSupport must be a finite number',
    );
    expect(() => policyFromJson({ ...POLICY, weights: { ...BASE_WEIGHTS, sourceMirror: Number.POSITIVE_INFINITY } })).toThrow(
      'policy: weights.sourceMirror must be a finite number',
    );
  });
});

describe('policy — coerce indicator (round 510)', () => {
  it('fits a positive weight to the coerce indicator when only coerced candidates hit', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [];
    for (let index = 0; index < 40; index += 1) {
      const hit = index % 2 === 0;
      rows.push({ features: featuresOf({ sourceCoerce: hit ? 1 : 0 }), hit });
    }
    const weights = fitLogistic(rows);
    expect(weights.sourceCoerce).toBeGreaterThan(0);
    expect(rawScoreOf(featuresOf({ sourceCoerce: 1 }), weights))
      .toBeGreaterThan(rawScoreOf(featuresOf({ sourceCoerce: 0 }), weights));
    const roundTripped = policyFromJson({ ...POLICY, weights: JSON.parse(JSON.stringify(weights)) });
    expect(roundTripped.weights.sourceCoerce).toBe(weights.sourceCoerce);
  });

  it('reads a policy frozen before round 510 with the coerce weight at zero and refuses a bad one', () => {
    const frozen = { ...BASE_WEIGHTS } as Record<string, unknown>;
    delete frozen['sourceCoerce'];
    const parsed = policyFromJson({ ...POLICY, weights: frozen });
    expect(parsed.weights.sourceCoerce).toBe(0);
    expect(() => policyFromJson({ ...POLICY, weights: { ...BASE_WEIGHTS, sourceCoerce: 'x' } })).toThrow(
      'policy: weights.sourceCoerce must be a finite number',
    );
  });
});

describe('policy — axis indicator (round 512)', () => {
  it('fits a positive weight to the axis indicator when only axis candidates hit', () => {
    const rows: Array<{ features: Features; hit: boolean }> = [];
    for (let index = 0; index < 40; index += 1) {
      const hit = index % 2 === 0;
      rows.push({ features: featuresOf({ sourceAxis: hit ? 1 : 0 }), hit });
    }
    const weights = fitLogistic(rows);
    expect(weights.sourceAxis).toBeGreaterThan(0);
    expect(rawScoreOf(featuresOf({ sourceAxis: 1 }), weights))
      .toBeGreaterThan(rawScoreOf(featuresOf({ sourceAxis: 0 }), weights));
    const roundTripped = policyFromJson({ ...POLICY, weights: JSON.parse(JSON.stringify(weights)) });
    expect(roundTripped.weights.sourceAxis).toBe(weights.sourceAxis);
  });

  it('reads a policy frozen before round 512 with the axis weight at zero and refuses a bad one', () => {
    const frozen = { ...BASE_WEIGHTS } as Record<string, unknown>;
    delete frozen['sourceAxis'];
    const parsed = policyFromJson({ ...POLICY, weights: frozen });
    expect(parsed.weights.sourceAxis).toBe(0);
    const features = featuresOf({ sourceAxis: 1 });
    expect(rawScoreOf(features, parsed.weights)).toBe(rawScoreOf(features, { ...BASE_WEIGHTS, sourceAxis: 0 }));
    expect(() => policyFromJson({ ...POLICY, weights: { ...BASE_WEIGHTS, sourceAxis: 'x' } })).toThrow(
      'policy: weights.sourceAxis must be a finite number',
    );
  });
});

describe('policy — numerical stability on a near-separable fit (round 513)', () => {
  // A deterministic generator that mirrors the axis pool's class balance (about 6% positives, most
  // rows edits with modelSupport 0.25). Before the damped Newton step the fit diverged on this
  // shape — the penalised objective at the returned weights was ~5e11 and weights reached 5e8 —
  // while the ridge-regularised optimum exists and every weight is a small number.
  function nearSeparableRows(): Array<{ features: Features; hit: boolean }> {
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const rows: Array<{ features: Features; hit: boolean }> = [];
    for (let question = 0; question < 750; question += 1) {
      for (let rank = 0; rank < 3; rank += 1) {
        const grounding = next() < 0.5 ? 0 : next();
        const support = next() < 0.4 ? 1 - (rank === 0 ? 0 : next() * 0.5) : next() * 0.3;
        rows.push({
          features: featuresOf({
            grounding,
            modelSupport: 1 / (1 + rank),
            questionSupport: support,
            schemaRoleCompat: next() < 0.7 ? 1 : 0.5,
            cueAgreement: 0.5 + next() * 0.5,
          }),
          hit: next() < 0.08 + 0.1 * grounding + (rank === 0 ? 0.25 : 0),
        });
      }
      for (let edit = 0; edit < 10; edit += 1) {
        const source = ['sourceAxis', 'sourceSwap', 'sourceReplace'][Math.floor(next() * 3)] as 'sourceAxis' | 'sourceSwap' | 'sourceReplace';
        rows.push({
          features: featuresOf({
            modelSupport: 0.25,
            grounding: next() < 0.6 ? 0 : next() * 0.4,
            questionSupport: next() * 0.3,
            schemaRoleCompat: next() < 0.5 ? 1 : 0.5,
            [source]: 1,
          }),
          hit: next() < 0.015,
        });
      }
    }
    return rows;
  }

  it('converges to finite moderate weights instead of the diverging Newton step', () => {
    const rows = nearSeparableRows();
    const weights = fitLogistic(rows);
    const values = Object.values(weights) as number[];
    expect(values.every((value) => Number.isFinite(value))).toBe(true);
    expect(Math.max(...values.map((value) => Math.abs(value)))).toBeLessThan(100);
    const scores = rows.map((row) => rawScoreOf(row.features, weights));
    expect(Math.min(...scores)).toBeGreaterThan(-50);
    expect(Math.max(...scores)).toBeLessThan(50);
  });

  it('keeps the weights it had when every trial step is worse than no move', () => {
    // Two rows that agree on every feature but disagree on the label make the penalised optimum
    // the zero-slope model; no trial step can improve the objective, so the fit must stay finite
    // rather than follow the Newton direction into the labels' noise.
    const contradictory: Array<{ features: Features; hit: boolean }> = [
      { features: featuresOf({ grounding: 1 }), hit: true },
      { features: featuresOf({ grounding: 1 }), hit: false },
    ];
    const weights = fitLogistic(contradictory);
    expect(Object.values(weights).every((value) => Number.isFinite(value))).toBe(true);
    expect(weights.grounding).toBeCloseTo(0, 6);
    expect(weights.bias).toBeCloseTo(0, 6);
  });
});

describe('fitWeightVector', () => {
  it('fits a generic design matrix and refuses mismatched or empty inputs', () => {
    const design = Array.from({ length: 20 }, (_, index) => [1, index % 2]);
    const labels = design.map((row) => row[1] === 1);
    const vector = fitWeightVector(design, labels, { iterations: 30 });
    expect(vector).toHaveLength(2);
    expect(vector[1]).toBeGreaterThan(0);
    expect(fitWeightVector([[1, 0], [1, 1]], [false, true], { iterations: 1 })).toHaveLength(2);
    expect(() => fitWeightVector([], [])).toThrow('policy: training rows need both classes');
    expect(() => fitWeightVector([[1, 0]], [])).toThrow('policy: design and labels must align');
    expect(() => fitWeightVector([[]], [true])).toThrow('policy: design rows must be non-empty and equal width');
    expect(() => fitWeightVector([[1, 0], [1]], [true, false])).toThrow('policy: design rows must be non-empty and equal width');
  });
});

describe('selectPolicy — modelOrder score', () => {
  it('orders preserved model charts by probability when modelOrder is score', () => {
    const list = [
      scored('m0', 0.1, { originRank: 0 }),
      scored('m1', 0.9, { originRank: 1 }),
      scored('m2', 0.2, { originRank: 2 }),
      scored('m3', 0.8, { originRank: 3 }),
    ];
    const byScore = selectPolicy(list, 3, { preserveModelOrder: true, modelOrder: 'score', goldCountPrior: 3 });
    expect(byScore.chosen.map((entry) => entry.candidate.id)).toEqual(['m1', 'm3', 'm2']);
    const byOrigin = selectPolicy(list, 3, { preserveModelOrder: true, goldCountPrior: 3 });
    expect(byOrigin.chosen.map((entry) => entry.candidate.id)).toEqual(['m0', 'm1', 'm2']);
    const tie = [
      scored('b', 0.5, { originRank: 1 }),
      scored('a', 0.5, { originRank: 1 }),
      scored('c', 0.5, { originRank: 0 }),
    ];
    expect(selectPolicy(tie, 3, { preserveModelOrder: true, modelOrder: 'score', goldCountPrior: 3 })
      .chosen.map((entry) => entry.candidate.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('policyFromJson — modelOrder', () => {
  it('reads the optional modelOrder and refuses an unknown value', () => {
    const parsed = policyFromJson({ ...POLICY, modelOrder: 'score' });
    expect(parsed.modelOrder).toBe('score');
    expect(policyFromJson(JSON.parse(JSON.stringify({ ...POLICY, modelOrder: 'score' })))).toEqual({
      ...POLICY,
      modelOrder: 'score',
    });
    expect(policyFromJson(POLICY).modelOrder).toBeUndefined();
    expect(() => policyFromJson({ ...POLICY, modelOrder: 'late' })).toThrow('policy: modelOrder must be origin or score');
    expect(() => policyFromJson({ ...POLICY, modelOrder: 1 })).toThrow('policy: modelOrder must be origin or score');
  });
});

describe('fitWeightVectorFor — pairwise and hybrid objectives (round 536)', () => {
  const separable = {
    design: [
      [1, 1, 1], [1, 1, 0], [1, 0, 1], [1, 0, 0],
      [1, 1, 1], [1, 1, 0], [1, 0, 1], [1, 0, 0],
    ],
    labels: [true, false, false, false, true, false, false, false],
    groups: [0, 0, 0, 0, 1, 1, 1, 1],
  };

  it('exposes the pair cap, keeps pointwise byte for byte, and refuses aligned-input violations', () => {
    expect(PAIRWISE_PAIRS_PER_GROUP).toBe(128);
    expect(fitWeightVectorFor(separable.design, separable.labels, separable.groups, 'pointwise', { iterations: 3 }))
      .toEqual(fitWeightVector(separable.design, separable.labels, { iterations: 3 }));
    expect(() => fitWeightVectorFor([[1, 0]], [true], [], 'pointwise')).toThrow(
      'policy: design, labels and groups must align',
    );
    expect(() => fitWeightVectorFor([], [], [], 'pairwise')).toThrow(
      'policy: training rows need both classes',
    );
    expect(() => fitWeightVectorFor([[1, 0], [1, 1]], [true, false], [0], 'hybrid')).toThrow(
      'policy: design, labels and groups must align',
    );
    expect(() => fitWeightVectorFor([[1, 0], [1, 1, 0]], [true, false], [0, 0], 'hybrid')).toThrow(
      'policy: design rows must be non-empty and equal width',
    );
  });

  it('fits pairwise slopes that rank every positive above every negative and keeps the bias at zero', () => {
    const { design, labels, groups } = separable;
    const weights = fitWeightVectorFor(design, labels, groups, 'pairwise', { iterations: 40, ridge: 0.001 });
    expect(weights).toHaveLength(3);
    expect(weights[0]).toBe(0);
    expect(weights[1] as number).toBeGreaterThan(0);
    expect(weights[2] as number).toBeGreaterThan(0);
    const score = (row: readonly number[]): number =>
      row.reduce((sum, value, column) => sum + value * (weights[column] as number), 0);
    for (const negative of [[1, 1, 0], [1, 0, 1], [1, 0, 0]]) {
      expect(score([1, 1, 1])).toBeGreaterThan(score(negative));
    }
  });

  it('caps within-question pairs deterministically, skips single-class groups and refuses a pair-free fit', () => {
    const design: number[][] = [];
    const labels: boolean[] = [];
    const groups: number[] = [];
    for (let index = 0; index < 100; index += 1) {
      design.push(index < 2 ? [1, 1, 0] : [1, 0, index / 100]);
      labels.push(index < 2);
      groups.push(0);
    }
    design.push([1, 0, 0]);
    labels.push(false);
    groups.push(1);
    const first = fitWeightVectorFor(design, labels, groups, 'pairwise', { iterations: 5, ridge: 1 });
    const second = fitWeightVectorFor(design, labels, groups, 'pairwise', { iterations: 5, ridge: 1 });
    expect(first).toEqual(second);
    expect(first).toHaveLength(3);
    expect(first[0]).toBe(0);
    expect(first.every((value) => Number.isFinite(value))).toBe(true);
    const defaults = fitWeightVectorFor(design, labels, groups, 'pairwise');
    expect(defaults).toHaveLength(3);
    expect(defaults[0]).toBe(0);
    expect(() => fitWeightVectorFor([[1, 0, 0]], [false], [0], 'pairwise')).toThrow(
      'policy: pairwise fit needs a positive and a negative in one group',
    );
  });

  it('fits the hybrid objective over the pointwise and pair rows in one convex problem', () => {
    const hybrid = fitWeightVectorFor(separable.design, separable.labels, separable.groups, 'hybrid', {
      iterations: 30,
      ridge: 0.001,
    });
    const pointwise = fitWeightVectorFor(separable.design, separable.labels, separable.groups, 'pointwise', {
      iterations: 30,
      ridge: 0.001,
    });
    expect(hybrid).toHaveLength(3);
    expect(hybrid).not.toEqual(pointwise);
    expect(hybrid[0]).not.toBe(0);
    expect(hybrid.every((value) => Number.isFinite(value))).toBe(true);
    const score = (row: readonly number[]): number =>
      row.reduce((sum, value, column) => sum + value * (hybrid[column] as number), 0);
    expect(score([1, 1, 1])).toBeGreaterThan(score([1, 0, 0]));
    expect(score([1, 1, 1])).toBeGreaterThan(score([1, 1, 0]));
  });
});
