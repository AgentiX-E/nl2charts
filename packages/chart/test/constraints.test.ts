import { describe, expect, it } from 'vitest';
import {
  CHART_CONSTRAINTS,
  CHART_CONSTRAINT_IDS,
  SHIPPED_CHART_CONSTRAINTS,
  applyChartConstraints,
  chartConstraint,
  countGroupColor,
  filterLiteralCoercion,
  markFromEncoding,
  questionColumn,
  type ChartConstraintId,
  type DraftChart,
  type DraftFieldTypes,
} from '../src/constraints.js';

const TYPES: DraftFieldTypes = {
  cat: 'category',
  grp: 'category',
  num: 'quantitative',
  score: 'quantitative',
  when: 'temporal',
};

describe('questionColumn', () => {
  it('matches the best-scoring field token and breaks ties alphabetically', () => {
    expect(questionColumn(['cat', 'grp', 'other'], 'Show totals by grp')).toBe('grp');
    expect(questionColumn(['zz_grp', 'aa_grp'], 'by grp')).toBe('aa_grp');
    expect(questionColumn(['orders_code', 'cat'], 'orders and cat')).toBe('cat');
  });

  it('matches a trailing-s stem and ignores short tokens', () => {
    expect(questionColumn(['orders_code'], 'the order count')).toBeUndefined();
    expect(questionColumn(['id'], 'id')).toBeUndefined();
    expect(questionColumn([], 'question')).toBeUndefined();
  });

  it('prefers a column whose tokens all match', () => {
    expect(questionColumn(['order_id', 'order'], 'order total')).toBe('order');
  });
});

describe('countGroupColor', () => {
  it('adds the question-named unused column as color on a bar count chart', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } };
    expect(countGroupColor(chart, 'count per grp', TYPES)).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } },
    });
  });

  it('ignores non-record encoding slots when collecting used fields', () => {
    const chart = {
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, size: 'num' },
    };
    expect(countGroupColor(chart, 'count per grp', TYPES)).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, size: 'num', color: { field: 'grp' } },
    });
  });

  it('does not fire on other marks, encodings, measures, colored charts or unnamed columns', () => {
    expect(countGroupColor({ mark: 'line', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }, 'grp', TYPES)).toBeUndefined();
    expect(countGroupColor({ mark: 'bar' }, 'grp', TYPES)).toBeUndefined();
    expect(countGroupColor({ mark: 'bar', encoding: 'x' }, 'grp', TYPES)).toBeUndefined();
    expect(countGroupColor({ mark: 'bar', encoding: { y: { aggregate: 'count' } } }, 'grp', TYPES)).toBeUndefined();
    expect(countGroupColor({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }, 'grp', TYPES)).toBeUndefined();
    expect(countGroupColor({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'num' } },
    }, 'grp', TYPES)).toBeUndefined();
    expect(countGroupColor({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } },
    }, 'the total', TYPES)).toBeUndefined();
  });
});

describe('filterLiteralCoercion', () => {
  it('parses scalar and array numeric string literals across filter operators', () => {
    const chart = {
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } },
      transform: [
        { filter: { field: 'num', gte: '2' } },
        { filter: { field: 'num', oneOf: ['1', 2, '3.5', '-4'] } },
        { filter: { field: 'num', range: ['1', '4'] } },
        { filter: { field: 'cat', equal: 'a' } },
      ],
    };
    expect(filterLiteralCoercion(chart)).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } },
      transform: [
        { filter: { field: 'num', gte: 2 } },
        { filter: { field: 'num', oneOf: [1, 2, 3.5, -4] } },
        { filter: { field: 'num', range: [1, 4] } },
        { filter: { field: 'cat', equal: 'a' } },
      ],
    });
  });

  it('returns undefined when nothing changes or the chart has no transforms', () => {
    expect(filterLiteralCoercion({ mark: 'bar' })).toBeUndefined();
    expect(filterLiteralCoercion({ mark: 'bar', transform: 'x' })).toBeUndefined();
    expect(filterLiteralCoercion({
      mark: 'bar',
      transform: [null, { noFilter: true }, { filter: { field: 'num', oneOf: ['a', 'b'] } }],
    })).toBeUndefined();
    expect(filterLiteralCoercion({
      mark: 'bar',
      transform: [{ filter: { field: 'num', lt: ' 1.5 ' } }],
    })).toEqual({ mark: 'bar', transform: [{ filter: { field: 'num', lt: 1.5 } }] });
  });
});

describe('markFromEncoding', () => {
  const rewrite = (chart: DraftChart) => markFromEncoding(chart, TYPES);

  it('reads theta, count-color, temporal-x and quantitative-pair contracts', () => {
    expect(rewrite({ mark: 'bar', encoding: { theta: { field: 'num' } } })?.mark).toBe('arc');
    expect(rewrite({
      mark: 'point',
      encoding: { x: { field: 'cat' }, y: { field: 'grp' }, color: { aggregate: 'count' } },
    })?.mark).toBe('rect');
    expect(rewrite({
      mark: 'point',
      encoding: { x: { field: 'when' }, y: { aggregate: 'count' } },
    })?.mark).toBe('line');
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'when' }, y: { field: 'num' } },
    })?.mark).toBe('line');
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num' }, y: { field: 'score' } },
    })?.mark).toBe('point');
  });

  it('returns undefined when the mark already agrees or no rule applies', () => {
    expect(rewrite({ mark: 'bar' })).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: 'x' })).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } })).toBeUndefined();
    expect(rewrite({ mark: 'point', encoding: { x: { field: 'when' } } })).toBeUndefined();
    expect(rewrite({
      mark: 'point',
      encoding: { x: { field: 'when' }, y: { field: 'num' } },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'point',
      encoding: { x: { field: 'when' }, y: 'num' },
    })).toBeUndefined();
    expect(rewrite({ mark: 'arc', encoding: { theta: { field: 'num' } } })).toBeUndefined();
    expect(rewrite({
      mark: 'point',
      encoding: { x: { field: 'num' }, y: { field: 'score' } },
    })).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { y: { field: 'num' }, color: { aggregate: 'count' } } })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: {}, y: { field: 'num' }, color: { aggregate: 'count' } },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num' }, y: {}, color: { aggregate: 'count' } },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num', aggregate: 'mean' }, y: { field: 'score' } },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num' }, y: {} },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num' }, y: { field: 'cat' } },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num' }, y: { field: 'score', aggregate: 'sum' } },
    })).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: {}, y: { field: 'score' } },
    })).toBeUndefined();
  });
});

describe('the constraint registry', () => {
  it('exposes three constraints in a fixed order and ships only count-group-color', () => {
    expect(CHART_CONSTRAINT_IDS).toEqual(['count-group-color', 'filter-literal-coercion', 'mark-from-encoding']);
    expect(CHART_CONSTRAINTS.map((entry) => entry.id)).toEqual([...CHART_CONSTRAINT_IDS]);
    expect(SHIPPED_CHART_CONSTRAINTS).toEqual(['count-group-color']);
    expect(chartConstraint('filter-literal-coercion').apply({ mark: 'bar' }, 'q', TYPES)).toBeUndefined();
    expect(() => chartConstraint('nope' as ChartConstraintId)).toThrow(/unknown chart constraint nope/);
  });

  it('applies the requested constraints in order and reports which changed the chart', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } };
    const shipped = applyChartConstraints(chart, 'count per grp', TYPES);
    expect(shipped.applied).toEqual(['count-group-color']);
    expect(shipped.chart).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } },
    });
    const none = applyChartConstraints(chart, 'count per grp', TYPES, []);
    expect(none).toEqual({ chart, applied: [] });
    const noTrigger = applyChartConstraints({ mark: 'bar' }, 'q', TYPES, ['count-group-color']);
    expect(noTrigger).toEqual({ chart: { mark: 'bar' }, applied: [] });
    const both = applyChartConstraints(
      { mark: 'point', encoding: { theta: { field: 'num' } }, transform: [{ filter: { field: 'num', gte: '1' } }] },
      'q',
      TYPES,
      ['filter-literal-coercion', 'mark-from-encoding'],
    );
    expect(both.applied).toEqual(['filter-literal-coercion', 'mark-from-encoding']);
    expect(both.chart['mark']).toBe('arc');
    expect(both.chart['transform']).toEqual([{ filter: { field: 'num', gte: 1 } }]);
  });
});
