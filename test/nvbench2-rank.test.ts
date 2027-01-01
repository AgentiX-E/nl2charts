import { describe, expect, it } from 'vitest';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { featuresOf, rolePriorOf, schemaRoleOf, scoreCandidates, scoreOf, selectScored } from '../eval/nvbench2/core/rank.js';
import { similarityOf } from '../eval/nvbench2/core/signature.js';
import type { ChartCandidate, GroundingMap, SchemaView, Scored, Verdict } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales'],
  types: { region: 'category', product: 'category', sales: 'quantitative' },
};

const QUESTION = 'Show average sales by region and product';
const GROUNDING: GroundingMap = groundingOf(QUESTION, SCHEMA);
const EMPTY: GroundingMap = groundingOf('nothing at all', SCHEMA);

function candidate(id: string, chart: Record<string, unknown>, source: ChartCandidate['source'] = 'model', originRank?: number): ChartCandidate {
  return { id, source, chart, signature: id, ...(originRank === undefined ? {} : { originRank }) };
}

const OK: Verdict = { ok: true, codes: [], fixes: [], needsModel: false };

function scored(id: string, p: number, chart: Record<string, unknown>, verdict: Verdict = OK): Scored {
  const entry = candidate(id, chart);
  return {
    candidate: entry,
    p,
    features: {
      grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0,
      sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0,
      sourceAxis: 0,
      questionSupport: 0, schemaRoleCompat: 0,
    },
    verdict,
  };
}

describe('rank — channel role priors', () => {
  it('reads the census prior for every channel branch', () => {
    expect(rolePriorOf('x', { field: 'region' }, SCHEMA)).toBe(1);
    expect(rolePriorOf('x', { field: 'region', aggregate: 'count' }, SCHEMA)).toBe(0);
    expect(rolePriorOf('color', { field: 'region' }, SCHEMA)).toBe(1);
    expect(rolePriorOf('color', {}, SCHEMA)).toBe(1);
    expect(rolePriorOf('color', { field: 'sales' }, SCHEMA)).toBe(0.2);
    expect(rolePriorOf('color', { field: 'region', aggregate: 'count' }, SCHEMA)).toBe(0.2);
    expect(rolePriorOf('theta', { field: 'sales' }, SCHEMA)).toBe(0.9);
    expect(rolePriorOf('theta', {}, SCHEMA)).toBe(0.9);
    expect(rolePriorOf('theta', { field: 'region' }, SCHEMA)).toBe(0.3);
    expect(rolePriorOf('theta', { field: 'region', aggregate: 'count' }, SCHEMA)).toBe(1);
    expect(rolePriorOf('size', { field: 'sales' }, SCHEMA)).toBe(1);
    expect(rolePriorOf('size', {}, SCHEMA)).toBe(1);
    expect(rolePriorOf('size', { field: 'region' }, SCHEMA)).toBe(0.3);
    expect(rolePriorOf('y', { field: 'sales', aggregate: 'mean' }, SCHEMA)).toBe(1);
    expect(rolePriorOf('y', { field: 'region' }, SCHEMA)).toBe(0.7);
    expect(rolePriorOf('y', { field: 'sales' }, SCHEMA)).toBe(0.6);
    expect(rolePriorOf('y', {}, SCHEMA)).toBe(0.6);
  });
});

describe('rank — features', () => {
  it('returns a neutral vector for a chart without encodings', () => {
    const features = featuresOf(candidate('a', { mark: 'bar' }, 'replace'), SCHEMA, GROUNDING);
    expect(features).toEqual({
      grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0.5, modelSupport: 0.25,
      sourceSwap: 0, sourceReplace: 1, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0,
      sourceAxis: 0,
      questionSupport: 0, schemaRoleCompat: 0,
    });
  });

  it('scores grounding, type compatibility and role prior over the encoded channels', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } };
    const features = featuresOf(candidate('a', chart, 'model', 0), SCHEMA, GROUNDING);
    expect(features.grounding).toBe(1);
    expect(features.typeCompat).toBe(1);
    expect(features.rolePrior).toBe(1);
    expect(features.modelSupport).toBe(1);
    expect(features.cueAgreement).toBe(1);
    const wrong = { mark: 'bar', encoding: { color: { field: 'sales' }, y: { aggregate: 'count' } } };
    const bad = featuresOf(candidate('b', wrong, 'model', 1), SCHEMA, EMPTY);
    expect(bad.typeCompat).toBe(0.5);
    expect(bad.grounding).toBe(0);
    expect(bad.modelSupport).toBe(0.5);
  });

  it('handles a bare string channel, an unknown field type and theta/size compatibility', () => {
    const bare = featuresOf(candidate('g', { mark: 'bar', encoding: { x: 'region' } }), SCHEMA, GROUNDING);
    expect(bare.grounding).toBe(1);
    expect(bare.typeCompat).toBe(1);
    const ghost = featuresOf(candidate('h', { mark: 'bar', encoding: { x: { field: 'ghost' } } }), SCHEMA, GROUNDING);
    expect(ghost.typeCompat).toBe(1);
    const thetaSize = featuresOf(candidate('i', { mark: 'point', encoding: { theta: { field: 'sales' }, size: { field: 'sales' } } }), SCHEMA, EMPTY);
    expect(thetaSize.typeCompat).toBe(1);
    const wrongTheta = featuresOf(candidate('j', { mark: 'point', encoding: { theta: { field: 'region' }, size: { field: 'region' } } }), SCHEMA, EMPTY);
    expect(wrongTheta.typeCompat).toBe(0);
  });

  it('counts cues that disagree and a chart mark that is missing', () => {
    const chart = { encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const grounding: GroundingMap = {
      mentions: [],
      byField: GROUNDING.byField,
      cues: { aggregates: ['mean'], marks: ['line'], bin: true, groupBy: true, filters: [{ op: 'gt', value: 1 }] },
    };
    const features = featuresOf(candidate('c', chart, 'model', 2), SCHEMA, grounding);
    expect(features.cueAgreement).toBe(0);
    expect(features.modelSupport).toBeCloseTo(1 / 3, 10);
  });

  it('awards cues that agree: mark, bin, group-by and filter', () => {
    const chart = {
      mark: 'line',
      encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { field: 'sales' } },
      transform: [{ filter: { field: 'sales', gt: 1 } }],
    };
    const grounding: GroundingMap = {
      mentions: [],
      byField: GROUNDING.byField,
      cues: { aggregates: [], marks: ['line'], bin: true, groupBy: true, filters: [{ op: 'gt', value: 1 }] },
    };
    const features = featuresOf(candidate('d', chart), SCHEMA, grounding);
    expect(features.cueAgreement).toBe(1);
    const noFilter = { mark: 'line', encoding: chart.encoding, transform: 'x' };
    expect(featuresOf(candidate('e', noFilter), SCHEMA, grounding).cueAgreement).toBe(0.75);
    const oneField = { mark: 'line', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { aggregate: 'count' } }, transform: chart.transform };
    expect(featuresOf(candidate('f', oneField), SCHEMA, grounding).cueAgreement).toBe(0.75);
  });
});

describe('rank — scores', () => {
  it('is a logistic of the features, with defaults and with supplied weights', () => {
    const zero = {
      sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0,
      sourceAxis: 0,
      questionSupport: 0, schemaRoleCompat: 0,
    };
    const features = { grounding: 1, typeCompat: 1, rolePrior: 1, cueAgreement: 1, modelSupport: 1, ...zero };
    expect(scoreOf(features)).toBeGreaterThan(0.5);
    expect(scoreOf(features, {
      bias: 0, grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0, ...zero,
    })).toBe(0.5);
    expect(scoreOf(features)).toBeCloseTo(1 / (1 + Math.exp(-4.3)), 10);
    const weighted = {
      bias: 0, grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0,
      sourceSwap: 1, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: -1, sourceCoerce: 0,
      sourceAxis: 0, questionSupport: 2, schemaRoleCompat: -2,
    };
    expect(scoreOf({ ...features, sourceSwap: 1, sourceMirror: 0, questionSupport: 0.5, schemaRoleCompat: 0.25 }, weighted))
      .toBeCloseTo(1 / (1 + Math.exp(-(1 + 1 - 0.5))), 10);
    // The coerce indicator is one more weight in the logit: 14 weights, not 13.
    expect(scoreOf({ ...features, sourceCoerce: 1 }, { ...weighted, sourceCoerce: 2 }))
      .toBeCloseTo(1 / (1 + Math.exp(-2)), 10);
    // Round 512 adds the axis indicator: 15 weights including the bias.
    expect(scoreOf({ ...features, sourceAxis: 1 }, { ...weighted, sourceAxis: 3 }))
      .toBeCloseTo(1 / (1 + Math.exp(-3)), 10);
    expect(scoreOf({ ...features, sourceAxis: 1 })).toBeCloseTo(scoreOf(features), 12);
  });

  it('scores candidates and attaches their verdicts', () => {
    const good = candidate('good', { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } }, 'model', 0);
    const bad = candidate('bad', { mark: 'bar', encoding: { x: { field: 'nope' } } }, 'model', 1);
    const result = scoreCandidates([good, bad], SCHEMA, GROUNDING);
    expect(result).toHaveLength(2);
    expect(result[0]?.verdict.ok).toBe(true);
    expect(result[1]?.verdict.ok).toBe(false);
    expect(result[0]?.p).toBeGreaterThan(result[1]?.p ?? 0);
    expect(scoreCandidates([good], SCHEMA, GROUNDING, {
      bias: 0, grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport: 0,
      sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0,
      sourceAxis: 0, questionSupport: 0, schemaRoleCompat: 0,
    })[0]?.p).toBe(0.5);
  });
});

describe('rank — greedy selection', () => {
  const chartA = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
  const chartB = { mark: 'bar', encoding: { x: { field: 'product' }, y: { aggregate: 'count' } } };
  const chartC = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };

  it('returns an empty selection for no input, no valid candidate or zero width', () => {
    expect(selectScored([], 3)).toEqual({ chosen: [], gains: [] });
    expect(selectScored([scored('bad', 0.9, chartA, { ok: false, codes: ['E_UNKNOWN_FIELD'], fixes: [], needsModel: true })], 3).chosen).toEqual([]);
    expect(selectScored([scored('a', 0.9, chartA)], 0).chosen).toEqual([]);
  });

  it('orders by probability and discounts a similar candidate', () => {
    const result = selectScored([
      scored('low', 0.2, chartB),
      scored('high', 0.8, chartA),
      scored('near', 0.7, { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' }, color: { field: 'sales' } } }),
      scored('other', 0.4, chartC),
    ], 3);
    expect(result.chosen.map((entry) => entry.candidate.id)).toEqual(['high', 'other', 'near']);
    expect(result.gains[0]).toBeCloseTo(0.8, 10);
    expect(result.gains).toHaveLength(3);
    expect(result.gains[2] ?? 0).toBeLessThan(0.7);
  });

  it('breaks a gain tie by higher probability and then by lower id', () => {
    const anchor = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };
    const halfSimilar = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
    const disjoint = { mark: 'arc', encoding: { theta: { field: 'sales' } } };
    expect(similarityOf(anchor, halfSimilar)).toBe(0.5);
    expect(similarityOf(anchor, disjoint)).toBe(0);
    const tieP = selectScored([
      scored('anchor', 0.9, anchor),
      scored('similar', 0.8, halfSimilar),
      scored('dissimilar', 0.4, disjoint),
    ], 2);
    expect(tieP.chosen.map((entry) => entry.candidate.id)).toEqual(['anchor', 'similar']);
    expect(tieP.gains[1]).toBe(0.4);
    const tieId = selectScored([scored('b', 0.5, chartB), scored('a', 0.5, chartC)], 2);
    expect(tieId.chosen.map((entry) => entry.candidate.id)).toEqual(['a', 'b']);
    const underFull = selectScored([scored('a', 0.5, chartC)], 3);
    expect(underFull.chosen).toHaveLength(1);
  });
});

describe('rank — candidate-side features (round 507)', () => {
  // The schema names a quantitative sales column, a temporal month and a category region, so one
  // chart can exercise every declared-type preference at once.
  const TYPED: SchemaView = {
    columns: ['region', 'sales', 'order_month', 'note'],
    types: { region: 'category', sales: 'quantitative', order_month: 'temporal' },
  };
  const TYPED_GROUNDING: GroundingMap = groundingOf('average sales by region over order month', TYPED);
  const chart = { mark: 'bar', encoding: { x: { field: 'order_month' }, y: { field: 'sales', aggregate: 'mean' }, color: { field: 'region' } } };

  it('sets exactly one source indicator for each edit family and none for model and add-channel', () => {
    const sources = ['swap', 'replace', 'aggregate', 'transform', 'mirror', 'coerce', 'axis'] as const;
    const keys = ['sourceSwap', 'sourceReplace', 'sourceAggregate', 'sourceTransform', 'sourceMirror', 'sourceCoerce', 'sourceAxis'] as const;
    sources.forEach((source, index) => {
      const features = featuresOf(candidate('c', chart, source), TYPED, TYPED_GROUNDING, 'sales by region');
      keys.forEach((key, keyIndex) => expect(features[key]).toBe(keyIndex === index ? 1 : 0));
    });
    for (const source of ['model', 'add-channel', 'filter'] as const) {
      const features = featuresOf(candidate('c', chart, source), TYPED, TYPED_GROUNDING, 'sales by region');
      for (const key of keys) expect(features[key]).toBe(0);
    }
  });

  it('measures question support as the mean share of each encoded field name the question names', () => {
    // region: 1/1 in the question, sales: 1/1, order_month: order + month both named.
    const full = featuresOf(candidate('c', chart), TYPED, TYPED_GROUNDING, 'average sales by region over order month');
    expect(full.questionSupport).toBeCloseTo(1, 12);
    // Only "sales" is named: one of three fields fully covered, the other two not at all.
    const partial = featuresOf(candidate('c', chart), TYPED, TYPED_GROUNDING, 'plot sales please');
    expect(partial.questionSupport).toBeCloseTo(1 / 3, 12);
    // "order" covers one of order_month's two tokens; region, sales untouched -> (0 + 0 + 0.5) / 3.
    const half = featuresOf(candidate('c', chart), TYPED, TYPED_GROUNDING, 'order');
    expect(half.questionSupport).toBeCloseTo(0.5 / 3, 12);
    // An empty question or a chart with no field yields zero rather than NaN.
    expect(featuresOf(candidate('c', chart), TYPED, TYPED_GROUNDING).questionSupport).toBe(0);
    const noField = { mark: 'bar', encoding: { y: { aggregate: 'count' } } };
    expect(featuresOf(candidate('c', noField), TYPED, TYPED_GROUNDING, 'sales').questionSupport).toBe(0);
    // A field whose own tokens are all single characters contributes nothing.
    const single: SchemaView = { columns: ['a'], types: { a: 'category' } };
    expect(featuresOf(candidate('c', { mark: 'bar', encoding: { x: { field: 'a' } } }), single, groundingOf('a', single), 'a').questionSupport).toBe(0);
  });

  it('scores schema-role compatibility from the declared type and the channel', () => {
    // x temporal 1, y quantitative 1, color category 1 -> mean 1.
    expect(featuresOf(candidate('c', chart), TYPED, TYPED_GROUNDING, 'sales').schemaRoleCompat).toBeCloseTo(1, 12);
    expect(schemaRoleOf('x', 'quantitative')).toBe(0.5);
    expect(schemaRoleOf('y', 'quantitative')).toBe(1);
    expect(schemaRoleOf('theta', 'quantitative')).toBe(1);
    expect(schemaRoleOf('size', 'quantitative')).toBe(1);
    expect(schemaRoleOf('color', 'quantitative')).toBe(0);
    expect(schemaRoleOf('y', 'temporal')).toBe(0);
    expect(schemaRoleOf('x', 'temporal')).toBe(1);
    expect(schemaRoleOf('y', 'category')).toBe(0.5);
    expect(schemaRoleOf('theta', 'category')).toBe(0.5);
    expect(schemaRoleOf('size', 'category')).toBe(0.5);
    expect(schemaRoleOf('x', 'category')).toBe(1);
    expect(schemaRoleOf('color', 'category')).toBe(1);
    expect(schemaRoleOf('x', undefined)).toBe(0);
    // Unknown declared type: neutral 0; a fieldless channel contributes nothing to the mean.
    const untyped: SchemaView = { columns: ['mystery'], types: {} };
    const mixed = { mark: 'bar', encoding: { x: { field: 'mystery' }, y: { aggregate: 'count' } } };
    expect(featuresOf(candidate('c', mixed), untyped, groundingOf('mystery', untyped), 'mystery').schemaRoleCompat).toBe(0);
    // No encoded field at all leaves all seven new features at a defined zero.
    const fieldless = featuresOf(candidate('c', { mark: 'bar', encoding: { y: { aggregate: 'count' } } }), TYPED, TYPED_GROUNDING, 'sales');
    expect(fieldless.questionSupport).toBe(0);
    expect(fieldless.schemaRoleCompat).toBe(0);
  });

  it('leaves every new feature defined for a chart with no encoding', () => {
    const features = featuresOf(candidate('c', { mark: 'bar' }, 'swap'), TYPED, TYPED_GROUNDING, 'sales');
    expect(features).toMatchObject({
      grounding: 0, typeCompat: 0, rolePrior: 0, cueAgreement: 0.5, modelSupport: 0.25,
      sourceSwap: 1, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0,
      sourceAxis: 0,
      questionSupport: 0, schemaRoleCompat: 0,
    });
  });

  it('passes the question through scoreCandidates so the new features reach the score', () => {
    const entry = candidate('good', chart, 'model', 0);
    const withQuestion = scoreCandidates([entry], TYPED, TYPED_GROUNDING, undefined, 'sales by region over order month');
    const without = scoreCandidates([entry], TYPED, TYPED_GROUNDING);
    expect(withQuestion[0]?.features.questionSupport).toBeCloseTo(1, 12);
    expect(without[0]?.features.questionSupport).toBe(0);
    expect(withQuestion[0]?.features.schemaRoleCompat).toBeGreaterThan(0);
  });
});
