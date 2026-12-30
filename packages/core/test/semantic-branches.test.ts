import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { componentsOf, compileQuery, parseMetricExpr, refsOf, relationshipBetween, renderSemanticGuide, resolveColumn, resolvePredicate } from '../src/semantic/index.js';
import type { MetricDef, SemanticModel } from '../src/semantic/index.js';
import { salesModel } from '../../../eval/fixtures/semantic-model.js';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isNl2ChartsError(error) ? String(error.details.code) : 'NOT_CONTRACT';
  }
};

const withMetrics = (extra: readonly MetricDef[]): SemanticModel => ({ ...salesModel, metrics: [...salesModel.metrics, ...extra] });

describe('reference edge cases', () => {
  it('rejects empty and malformed references', () => {
    expect(codeOf(() => resolveColumn(salesModel, ''))).toBe('UNKNOWN_COLUMN');
    expect(codeOf(() => resolveColumn(salesModel, '.amount'))).toBe('UNKNOWN_COLUMN');
  });

  it('resolves a predicate without a value', () => {
    expect(resolvePredicate(salesModel, { column: 'orders.status', op: 'is not null' })).toEqual({
      table: 'orders',
      column: 'status',
      op: 'is not null',
    });
    expect(resolvePredicate(salesModel, { column: 'status', op: '=', value: 'completed' })).toEqual({
      table: 'orders',
      column: 'status',
      op: '=',
      value: 'completed',
    });
  });

  it('finds a relationship in either direction', () => {
    expect(relationshipBetween(salesModel, 'customers', 'orders').from).toBe('orders');
  });
});

describe('component expansion', () => {
  it('returns no components for simple and conversion metrics', () => {
    const simple = salesModel.metrics.find((metric) => metric.name === 'revenue') as MetricDef;
    const conversion = salesModel.metrics.find((metric) => metric.name === 'paid_rate') as MetricDef;
    expect(componentsOf(salesModel, simple)).toEqual([]);
    expect(componentsOf(salesModel, conversion)).toEqual([]);
  });

  it('deduplicates repeated references in a derived metric', () => {
    const model = withMetrics([{ kind: 'derived', name: 'double_revenue', expr: 'revenue + revenue' }]);
    const metric = model.metrics.find((candidate) => candidate.name === 'double_revenue') as MetricDef;
    expect(componentsOf(model, metric)).toHaveLength(1);
  });

  it('rejects a derived metric that references no metric at all', () => {
    const model = withMetrics([{ kind: 'derived', name: 'constant', expr: '1 + 2' }]);
    expect(codeOf(() => compileQuery({ metrics: ['constant'] }, model))).toBe('NO_METRIC_REFS');
  });
});

describe('dimension attachment across tables', () => {
  it('attaches a remote dimension to a non-additive measure', () => {
    const compiled = compileQuery({ metrics: ['avg_order'], dimensions: ['segment'] }, salesModel);
    expect(compiled.sql).toContain('LEFT JOIN "');
    expect(compiled.sql).toContain('avg("amount")');
    expect(compiled.sql).not.toContain('sum("avg_order")');
  });

  it('attaches a remote dimension to a conversion metric', () => {
    const compiled = compileQuery({ metrics: ['paid_rate'], dimensions: ['segment'] }, salesModel);
    expect(compiled.sql).toContain('LEFT JOIN "');
    expect(compiled.sql).toContain('count(*)');
  });

  it('renders a conversion metric with empty predicate lists as an unfiltered ratio', () => {
    const model = withMetrics([
      { kind: 'conversion', name: 'all_rate', table: 'orders', numerator: [], denominator: [], grain: ['order_id'] },
    ]);
    const compiled = compileQuery({ metrics: ['all_rate'] }, model);
    expect(compiled.sql).not.toContain('FILTER (WHERE )');
    expect(compiled.sql).toContain('count(*) AS "all_rate__n"');
    expect(compiled.sql).toContain('count(*) AS "all_rate__d"');
  });

  it('supports a metric on the other side of a relationship', () => {
    const model = withMetrics([
      {
        kind: 'simple',
        name: 'customer_count',
        table: 'customers',
        aggregation: 'count',
        column: 'customer_id',
        grain: ['customer_id'],
        additivity: 'additive',
      },
    ]);
    const compiled = compileQuery({ metrics: ['customer_count'], dimensions: ['region'] }, model);
    // customers -> orders is the reverse direction of the declared relationship.
    expect(compiled.sql).toContain('LEFT JOIN "');
    expect(compiled.sql).toContain('"region"');
  });

  it('renders count_distinct', () => {
    const model = withMetrics([
      {
        kind: 'simple',
        name: 'unique_orders',
        table: 'orders',
        aggregation: 'count_distinct',
        column: 'order_id',
        grain: ['order_id'],
        additivity: 'non_additive',
      },
    ]);
    const compiled = compileQuery({ metrics: ['unique_orders'] }, model);
    expect(compiled.sql).toContain('count(distinct "order_id")');
  });
});

describe('row-level security variants', () => {
  it('accepts a qualified column and a valueless predicate', () => {
    const secure: SemanticModel = {
      ...salesModel,
      tables: salesModel.tables.map((table) =>
        table.name === 'orders' ? { ...table, rls: [{ column: 'orders.region', op: 'is not null' as const }] } : table,
      ),
    };
    const compiled = compileQuery({ metrics: ['revenue'] }, secure);
    expect(compiled.sql).toContain('"region" IS NOT NULL');
  });
});

describe('expression edge cases', () => {
  it('reports a mismatched closing token', () => {
    expect(() => parseMetricExpr('(a b)')).toThrow(/closing parenthesis/);
  });

  it('returns no references for a number node', () => {
    expect(refsOf({ type: 'number', value: 3 })).toEqual([]);
  });
});

describe('component expansion for nested kinds', () => {
  it('lists direct dependencies of a ratio and a cumulative metric', () => {
    const ratio = salesModel.metrics.find((metric) => metric.name === 'aov') as MetricDef;
    const cumulative = salesModel.metrics.find((metric) => metric.name === 'ytd_revenue') as MetricDef;
    expect(componentsOf(salesModel, ratio).map((component) => component.metric.name)).toEqual(['revenue', 'orders']);
    expect(componentsOf(salesModel, cumulative).map((component) => component.metric.name)).toEqual(['revenue']);
  });

  it('reports a derived metric with no references or a malformed expression', () => {
    const noRefs = withMetrics([{ kind: 'derived', name: 'constant', expr: '1 + 2' }]).metrics.at(-1) as MetricDef;
    expect(codeOf(() => componentsOf(withMetrics([{ kind: 'derived', name: 'constant', expr: '1 + 2' }]), noRefs))).toBe('NO_METRIC_REFS');
    const bad = { kind: 'derived' as const, name: 'bad', expr: 'a @ b' };
    expect(codeOf(() => componentsOf(withMetrics([bad]), bad))).toBe('BAD_EXPRESSION');
  });
});

describe('more compiler branches', () => {
  it('accepts a qualified aggregate filter column', () => {
    const model = withMetrics([
      {
        kind: 'simple',
        name: 'qualified_revenue',
        table: 'orders',
        aggregation: 'sum',
        column: 'amount',
        filter: [{ column: 'orders.status', op: '=', value: 'completed' }],
        grain: ['order_id'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'filtered_avg',
        table: 'orders',
        aggregation: 'avg',
        column: 'amount',
        filter: [{ column: 'status', op: '=', value: 'completed' }],
        grain: ['order_id'],
        additivity: 'non_additive',
      },
    ]);
    expect(compileQuery({ metrics: ['qualified_revenue'] }, model).sql).toContain('FILTER (WHERE "status" = \'completed\')');
    expect(compileQuery({ metrics: ['filtered_avg'] }, model).sql).toContain('FILTER (WHERE "status" = \'completed\')');
  });

  it('partitions a cumulative window by the dimensions that are not the order', () => {
    const compiled = compileQuery({ metrics: ['ytd_revenue'], dimensions: ['month', 'region'] }, salesModel);
    expect(compiled.sql).toContain('partition by "region" order by "month"');
  });

  it('rewrites a numeric literal inside a derived expression', () => {
    const model = withMetrics([{ kind: 'derived', name: 'double_revenue', expr: 'revenue * 2' }]);
    expect(compileQuery({ metrics: ['double_revenue'], dimensions: ['region'] }, model).sql).toContain('2');
  });

  it('aggregates a filtered semi-additive snapshot', () => {
    const model: SemanticModel = {
      name: 'balances',
      tables: [
        {
          name: 'balances',
          columns: [
            { name: 'account_id', type: 'number' },
            { name: 'snapshot_date', type: 'date' },
            { name: 'balance', type: 'number' },
            { name: 'region', type: 'string' },
          ],
        },
      ],
      relationships: [],
      dimensions: [{ name: 'month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' }],
      metrics: [
        {
          kind: 'simple',
          name: 'north_balance',
          table: 'balances',
          aggregation: 'sum',
          column: 'balance',
          filter: [{ column: 'region', op: '=', value: 'north' }],
          grain: ['account_id', 'snapshot_date'],
          additivity: 'semi_additive',
          timeDimension: 'month',
        },
      ],
    };
    expect(compileQuery({ metrics: ['north_balance'], dimensions: ['month'] }, model).sql).toContain("FILTER (WHERE \"region\" = 'north')");
  });
});

describe('guide edge cases', () => {
  it('renders predicate operators, missing grains, empty sections and time-ordered metrics', () => {
    const model: SemanticModel = {
      name: 'edge',
      tables: [
        {
          name: 'facts',
          columns: [
            { name: 'id', type: 'number' },
            { name: 'day', type: 'date' },
            { name: 'amount', type: 'number' },
            { name: 'label', type: 'string' },
          ],
          rls: [
            { column: 'label', op: 'is null' },
            { column: 'label', op: '!=', value: "O'Brien" },
            { column: 'id', op: 'in', value: [1, 2] },
          ],
        },
      ],
      relationships: [],
      dimensions: [],
      metrics: [
        {
          kind: 'simple',
          name: 'snapshot',
          table: 'facts',
          aggregation: 'sum',
          column: 'amount',
          grain: ['id'],
          additivity: 'semi_additive',
          timeDimension: 'day',
        },
        { kind: 'cumulative', name: 'tail', input: 'snapshot', orderBy: 'day', frame: 'trailing' },
      ],
    };
    const guide = renderSemanticGuide(model);
    expect(guide).toContain("rls: label is null and label <> 'O''Brien' and id in (1, 2)");
    expect(guide).toContain('Relationships:\n- none');
    expect(guide).toContain('Dimensions:\n- none');
    expect(guide).toContain('ordered by day');
    expect(guide).toContain('cumulative snapshot over day (trailing 0)');
    expect(renderSemanticGuide({ ...model, metrics: [], dimensions: [] })).toContain('Metrics:\n- none');
  });

  it('renders a time dimension without a grain as day', () => {
    const model: SemanticModel = {
      name: 'time',
      tables: [{ name: 'events', columns: [{ name: 'at', type: 'date' }] }],
      relationships: [],
      dimensions: [{ name: 'at', table: 'events', column: 'at', kind: 'time' }],
      metrics: [],
    };
    expect(renderSemanticGuide(model)).toContain("at = date_trunc('day', events.at) (time)");
  });
});

describe('segments, grains and join fan-out edges', () => {
  it('keeps an unoverridden selected dimension at its declared grain', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['month', 'region'], timeGrain: { month: 'year' } },
      salesModel,
    );
    expect(compiled.sql).toContain(`date_trunc('year', "order_date")`);
    expect(compiled.sql).toContain('GROUP BY');
  });

  it('treats one-to-one and safe reverse one-to-many paths as non-multiplying', () => {
    const oneToOne: SemanticModel = {
      ...salesModel,
      relationships: salesModel.relationships.map((relationship) =>
        relationship.from === 'orders' && relationship.to === 'customers'
          ? { ...relationship, cardinality: 'one_to_one' as const }
          : relationship,
      ),
    };
    expect(
      compileQuery({ metrics: ['revenue'], filters: [{ column: 'customers.segment', op: '=', value: 'smb' }] }, oneToOne).sql,
    ).toContain('INNER JOIN');
    const safeReverse: SemanticModel = {
      ...salesModel,
      relationships: [
        ...salesModel.relationships.filter((relationship) => relationship.from !== 'order_items'),
        { from: 'orders', to: 'order_items', on: { from: 'order_id', to: 'order_id' }, cardinality: 'one_to_many' },
      ],
      metrics: [
        ...salesModel.metrics,
        { kind: 'simple', name: 'items', table: 'order_items', aggregation: 'count', column: 'item_id', grain: ['item_id'], additivity: 'additive' },
      ],
    };
    expect(
      compileQuery({ metrics: ['items'], filters: [{ column: 'orders.region', op: '=', value: 'north' }] }, safeReverse).sql,
    ).toContain('INNER JOIN');
  });

  it('omits a segment whose bare predicate names a masked column and accepts an empty predicate list', () => {
    const model: SemanticModel = {
      ...salesModel,
      segments: [
        { name: 'bare-leak', predicates: [{ column: 'email', op: '!=', value: 'x' }] },
        { name: 'empty', predicates: [] },
        { name: 'visible', predicates: [{ column: 'orders.region', op: '=', value: 'north' }] },
      ],
    };
    const guide = renderSemanticGuide(model);
    expect(guide).not.toContain('bare-leak');
    expect(guide).not.toContain('empty');
    expect(guide).not.toContain('email');
    expect(guide).toContain('visible');
  });
});
