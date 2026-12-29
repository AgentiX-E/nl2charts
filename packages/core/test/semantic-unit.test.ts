import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  buildContext,
  buildPlan,
  compileQuery,
  componentsOf,
  dimensionOf,
  explainQuery,
  joinPath,
  lowerPlan,
  metricOf,
  optimizePlan,
  parseMetricExpr,
  refsOf,
  relationshipBetween,
  renderExpr,
  renderSemanticGuide,
  renderPredicate,
  renderSqlPlan,
  resolveColumn,
  tableOf,
} from '../src/semantic/index.js';
import type { PlanNode, SemanticModel } from '../src/semantic/index.js';
import { salesModel, secureModel } from '../../../eval/fixtures/semantic-model.js';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isNl2ChartsError(error) ? String(error.details.code) : 'NOT_CONTRACT';
  }
};

const readNodes = (node: PlanNode, seen: Extract<PlanNode, { kind: 'read' }>[] = []): Extract<PlanNode, { kind: 'read' }>[] => {
  if (node.kind === 'read') {
    seen.push(node);
  } else if (node.kind === 'join' || node.kind === 'setOp') {
    readNodes(node.left, seen);
    readNodes(node.right, seen);
  } else {
    readNodes(node.input, seen);
  }
  return seen;
};

const kinds = (node: PlanNode, seen: string[] = []): string[] => {
  seen.push(node.kind);
  if (node.kind === 'join' || node.kind === 'setOp') {
    kinds(node.left, seen);
    kinds(node.right, seen);
  } else if (node.kind !== 'read') {
    kinds(node.input, seen);
  }
  return seen;
};

describe('model resolution', () => {
  it('resolves tables, columns, metrics and dimensions', () => {
    expect(tableOf(salesModel, 'orders').name).toBe('orders');
    expect(resolveColumn(salesModel, 'orders.amount')).toEqual({ table: 'orders', column: 'amount' });
    expect(resolveColumn(salesModel, 'status')).toEqual({ table: 'orders', column: 'status' });
    expect(metricOf(salesModel, 'revenue').kind).toBe('simple');
    expect(metricOf(salesModel, 'sales').name).toBe('revenue');
    expect(dimensionOf(salesModel, 'month')).toMatchObject({ table: 'orders', grain: 'month' });
  });

  it('refuses unknown names with a stable code', () => {
    expect(codeOf(() => tableOf(salesModel, 'ghost'))).toBe('UNKNOWN_TABLE');
    expect(codeOf(() => resolveColumn(salesModel, 'nope'))).toBe('UNKNOWN_COLUMN');
    expect(codeOf(() => metricOf(salesModel, 'nope'))).toBe('UNKNOWN_METRIC');
    expect(codeOf(() => dimensionOf(salesModel, 'nope'))).toBe('UNKNOWN_DIMENSION');
    expect(codeOf(() => resolveColumn(salesModel, 'orders.nope'))).toBe('UNKNOWN_COLUMN');
  });

  it('refuses an ambiguous unqualified column and lists the owners', () => {
    try {
      resolveColumn(salesModel, 'region');
      throw new Error('expected a rejection');
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      if (isNl2ChartsError(error)) {
        expect(error.details.code).toBe('AMBIGUOUS_COLUMN');
        expect(error.details.candidates).toEqual(['orders', 'customers']);
      }
    }
  });

  it('refuses a masked column everywhere it could leak', () => {
    expect(codeOf(() => resolveColumn(salesModel, 'customers.email'))).toBe('MASKED_COLUMN');
    expect(codeOf(() => dimensionOf(salesModel, 'email'))).toBe('MASKED_COLUMN');
  });

  it('refuses a missing or ambiguous join path with candidates', () => {
    expect(codeOf(() => relationshipBetween(salesModel, 'orders', 'unknown_table'))).toBe('NO_JOIN_PATH');
    const ambiguous: SemanticModel = {
      ...salesModel,
      relationships: [
        ...salesModel.relationships,
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
      ],
    };
    try {
      relationshipBetween(ambiguous, 'orders', 'customers');
      throw new Error('expected a rejection');
    } catch (error) {
      expect(isNl2ChartsError(error) && error.details.code).toBe('AMBIGUOUS_JOIN');
      if (isNl2ChartsError(error)) expect((error.details.candidates as string[]).length).toBe(2);
    }
  });

  it('refuses an ambiguous metric alias', () => {
    const conflicting: SemanticModel = {
      ...salesModel,
      metrics: salesModel.metrics.map((metric) =>
        metric.name === 'tax' ? { ...metric, aliases: ['sales'] } : metric,
      ),
    };
    expect(codeOf(() => metricOf(conflicting, 'sales'))).toBe('AMBIGUOUS_METRIC');
  });

  it('requires at least one metric', () => {
    expect(codeOf(() => buildContext({ metrics: [] }, salesModel))).toBe('EMPTY_QUERY');
  });
});

describe('expressions', () => {
  it('parses precedence and parentheses', () => {
    expect(parseMetricExpr('revenue - tax * 2')).toEqual({
      type: 'binary',
      op: '-',
      left: { type: 'ref', name: 'revenue' },
      right: { type: 'binary', op: '*', left: { type: 'ref', name: 'tax' }, right: { type: 'number', value: 2 } },
    });
    expect(parseMetricExpr('(a + b) / 2')).toMatchObject({ op: '/', left: { op: '+' } });
    expect(refsOf(parseMetricExpr('a + b * a'))).toEqual(['a', 'b', 'a']);
  });

  it('rejects malformed expressions', () => {
    expect(() => parseMetricExpr('a @ b')).toThrow(/unexpected character/);
    expect(() => parseMetricExpr('(a + b')).toThrow(/end of expression|closing parenthesis/);
    expect(() => parseMetricExpr('a b')).toThrow(/trailing/);
    expect(() => parseMetricExpr('')).toThrow(/end of expression/);
    expect(() => parseMetricExpr('1..2')).toThrow(/bad number/);
    expect(() => parseMetricExpr('* 2')).toThrow(/unexpected token/);
  });
});

describe('compilation stages', () => {
  it('compiles revenue by region and exposes the plan', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'] }, salesModel);
    expect(compiled.columns).toEqual(['region', 'revenue']);
    expect(compiled.sql.startsWith('WITH')).toBe(true);
    expect(compiled.sql).toContain('"region"');
    expect(compiled.sql).toContain('FILTER (WHERE "status" = \'completed\')');
    expect(kinds(compiled.optimizedPlan)).toContain('aggregate');
    expect(explainQuery({ metrics: ['revenue'], dimensions: ['region'] }, salesModel).kind).toBe('aggregate');
  });

  it('compiles a global aggregate without dimensions', () => {
    const compiled = compileQuery({ metrics: ['revenue'] }, salesModel);
    expect(compiled.columns).toEqual(['revenue']);
    expect(compiled.sql).toContain('GROUP BY "order_id"');
    expect(compiled.sql).not.toContain('LEFT JOIN');
  });

  it('joins a dimension from another table and keeps its filters', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['segment'], filters: [{ column: 'orders.status', op: '=', value: 'completed' }] },
      salesModel,
    );
    expect(compiled.sql).toContain('"customers"');
    expect(compiled.sql).toContain('LEFT JOIN');
    expect(compiled.sql).toContain('"segment"');
  });

  it('computes a ratio from separately aggregated components', () => {
    const compiled = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, salesModel);
    expect(compiled.sql).toContain('nullif');
    expect(kinds(compiled.optimizedPlan)).toContain('compute');
  });

  it('computes a derived metric over two components', () => {
    const compiled = compileQuery({ metrics: ['net_revenue'], dimensions: ['region'] }, salesModel);
    expect(compiled.sql).toContain('"__c0"');
    expect(compiled.sql).toContain('"__c1"');
  });

  it('computes a cumulative metric with an explicit window frame', () => {
    const compiled = compileQuery({ metrics: ['ytd_revenue'], dimensions: ['month'] }, salesModel);
    expect(compiled.sql).toContain('over (order by "month" rows between unbounded preceding and current row)');
  });

  it('refuses a cumulative metric without its order dimension', () => {
    expect(codeOf(() => compileQuery({ metrics: ['ytd_revenue'], dimensions: ['region'] }, salesModel))).toBe('MISSING_WINDOW_ORDER');
  });

  it('computes a conversion rate from two conditional counts', () => {
    const compiled = compileQuery({ metrics: ['paid_rate'], dimensions: ['region'] }, salesModel);
    expect(compiled.sql).toContain('FILTER (WHERE "status" = \'completed\')');
    expect(compiled.sql).toContain('FILTER (WHERE "order_id" IS NOT NULL)');
  });

  it('aggregates a non-additive measure once, at the requested grain', () => {
    const compiled = compileQuery({ metrics: ['avg_order'], dimensions: ['region'] }, salesModel);
    expect(compiled.sql).toContain('avg("amount")');
    expect(compiled.sql).not.toContain('sum("avg_order")');
  });

  it('supports several metrics in one query', () => {
    const compiled = compileQuery({ metrics: ['revenue', 'orders'], dimensions: ['region'] }, salesModel);
    expect(compiled.columns).toEqual(['region', 'revenue', 'orders']);
    expect(kinds(compiled.optimizedPlan).filter((kind) => kind === 'join').length).toBeGreaterThan(0);
  });

  it('applies a limit as the last node', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'], limit: 5 }, salesModel);
    expect(compiled.sql).toContain('LIMIT 5');
    expect(compiled.optimizedPlan.kind).toBe('limit');
  });

  it('rejects unknown metrics, dimensions and filters at compile time', () => {
    expect(codeOf(() => compileQuery({ metrics: ['ghost'] }, salesModel))).toBe('UNKNOWN_METRIC');
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['ghost'] }, salesModel))).toBe('UNKNOWN_DIMENSION');
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], filters: [{ column: 'ghost', op: '=', value: 1 }] }, salesModel))).toBe('UNKNOWN_COLUMN');
  });

  it('routes each predicate only to the read of its own table', () => {
    // `predicatesFor` filters the context by table, so the planner contracts that no read ever
    // receives a predicate for another table. A filter on `customers.segment` is attached to the
    // joined customers read and never to the orders read the metric sits on.
    const ctx = buildContext(
      {
        metrics: ['revenue'],
        dimensions: ['segment'],
        filters: [{ column: 'customers.segment', op: '=', value: 'smb' }],
      },
      salesModel,
    );
    const reads = readNodes(buildPlan({ metrics: [] }, ctx).root);
    const orders = reads.find((node) => node.table === 'orders') as Extract<PlanNode, { kind: 'read' }>;
    const customers = reads.find((node) => node.table === 'customers') as Extract<PlanNode, { kind: 'read' }>;
    expect(orders.predicates).toEqual([]);
    expect(customers.predicates).toEqual([{ table: 'customers', column: 'segment', op: '=', value: 'smb' }]);
  });

  it('joins a related table named only by a context predicate', () => {
    const base = buildContext({ metrics: ['revenue'] }, salesModel);
    const plan = buildPlan({ metrics: [] }, {
      ...base,
      predicates: [{ table: 'customers', column: 'segment', op: '=', value: 'smb' }],
    });
    const reads = readNodes(plan.root);
    expect(reads.map((read) => read.table).sort()).toEqual(['customers', 'orders']);
    expect(reads.find((read) => read.table === 'customers')?.predicates).toEqual([
      { table: 'customers', column: 'segment', op: '=', value: 'smb' },
    ]);
  });

  it('filters through a many-to-one relationship and a semi-join through a multiplying one', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], filters: [{ column: 'customers.segment', op: '=', value: 'enterprise' }] },
      salesModel,
    );
    expect(compiled.sql).toContain('INNER JOIN');
    expect(compiled.sql).toContain(`"segment" = 'enterprise'`);
    const exists = compileQuery(
      { metrics: ['revenue'], filters: [{ column: 'order_items.quantity', op: '>', value: 1 }] },
      salesModel,
    );
    expect(exists.sql).toContain(
      `EXISTS (SELECT 1 FROM "order_items" WHERE "order_items"."order_id" = "orders"."order_id" AND "order_items"."quantity" > 1)`,
    );
    expect(exists.sql).not.toContain('JOIN "order_items"');
    const reversed: SemanticModel = {
      ...salesModel,
      relationships: salesModel.relationships.map((relationship) =>
        relationship.from === 'orders' && relationship.to === 'customers'
          ? { ...relationship, cardinality: 'one_to_many' as const }
          : relationship,
      ),
    };
    const reversible = compileQuery(
      { metrics: ['revenue'], filters: [{ column: 'customers.segment', op: '=', value: 'enterprise' }] },
      reversed,
    );
    expect(reversible.sql).toContain(
      `EXISTS (SELECT 1 FROM "customers" WHERE "customers"."customer_id" = "orders"."customer_id" AND "customers"."segment" = 'enterprise')`,
    );
  });

  it('semi-joins a multi-step path and keeps the filter correlated to the base table', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'customers_count',
          table: 'customers',
          aggregation: 'count',
          column: 'customer_id',
          grain: ['customer_id'],
          additivity: 'additive',
        },
      ],
    };
    const compiled = compileQuery(
      { metrics: ['customers_count'], filters: [{ column: 'order_items.quantity', op: '>', value: 1 }] },
      model,
    );
    expect(compiled.sql).toContain(
      `EXISTS (SELECT 1 FROM "orders" JOIN "order_items" ON "orders"."order_id" = "order_items"."order_id" WHERE "orders"."customer_id" = "customers"."customer_id" AND "order_items"."quantity" > 1)`,
    );
    expect(compiled.sql).not.toContain('JOIN "order_items" ON "orders"."order_id" = "order_items"."order_id" WHERE "order_items"');
  });

  it('aggregates a simple metric with median', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'median_order',
          table: 'orders',
          aggregation: 'median',
          column: 'amount',
          grain: ['order_id'],
          additivity: 'non_additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['median_order'], dimensions: ['region'] }, model);
    expect(compiled.sql).toContain('median("amount")');
    expect(renderSemanticGuide(model)).toContain('- median_order = median(amount) on orders');
  });

  it('nests a ratio over another ratio and a derived metric over a ratio', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'ratio', name: 'aov_per_order', numerator: 'aov', denominator: 'orders' },
        { kind: 'derived', name: 'aov_plus_tax', expr: 'aov + tax' },
      ],
    };
    const nested = compileQuery({ metrics: ['aov_per_order'], dimensions: ['region'] }, model);
    expect(nested.sql).toContain('"aov_per_order__n__n"');
    expect(nested.sql).toContain('"aov_per_order__n__d"');
    const derived = compileQuery({ metrics: ['aov_plus_tax'], dimensions: ['region'] }, model);
    expect(derived.sql).toContain('"__c0"');
    expect(derived.sql).toContain('"__c1"');
    expect(derived.sql).toContain('"__c0__n"');
    expect(derived.sql).toContain('"__c0__d"');
  });

  it('rejects a dependency cycle with the path that closes it', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'derived', name: 'loop_a', expr: 'loop_b + 1' },
        { kind: 'derived', name: 'loop_b', expr: 'loop_a + 1' },
        { kind: 'derived', name: 'self_loop', expr: 'self_loop + 1' },
      ],
    };
    try {
      compileQuery({ metrics: ['loop_a'] }, model);
      throw new Error('expected a rejection');
    } catch (error) {
      expect(isNl2ChartsError(error) && error.details.code).toBe('METRIC_CYCLE');
      if (isNl2ChartsError(error)) expect(error.details.path).toEqual(['loop_a', 'loop_b', 'loop_a']);
    }
    expect(codeOf(() => compileQuery({ metrics: ['self_loop'] }, model))).toBe('METRIC_CYCLE');
  });

  it('keeps a cumulative metric restricted to a simple input', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'cumulative', name: 'bad_running', input: 'aov', orderBy: 'month', frame: 'unbounded' }],
    };
    expect(codeOf(() => compileQuery({ metrics: ['bad_running'], dimensions: ['month'] }, model))).toBe('METRIC_KIND_MISMATCH');
  });

  it('renders a trailing cumulative frame as a bounded row window', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'cumulative', name: 'rolling_revenue', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 3 },
        { kind: 'cumulative', name: 'current_revenue', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 1 },
        { kind: 'cumulative', name: 'no_width', input: 'revenue', orderBy: 'month', frame: 'trailing' },
        { kind: 'cumulative', name: 'zero_width', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 0 },
        { kind: 'cumulative', name: 'fractional', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 2.5 },
        { kind: 'cumulative', name: 'unbounded_width', input: 'revenue', orderBy: 'month', frame: 'unbounded', window: 3 },
      ],
    };
    const rolling = compileQuery({ metrics: ['rolling_revenue'], dimensions: ['month'] }, model);
    expect(rolling.sql).toContain('rows between 2 preceding and current row');
    expect(compileQuery({ metrics: ['current_revenue'], dimensions: ['month'] }, model).sql).toContain(
      'rows between 0 preceding and current row',
    );
    expect(codeOf(() => compileQuery({ metrics: ['no_width'], dimensions: ['month'] }, model))).toBe('MISSING_WINDOW_SIZE');
    expect(codeOf(() => compileQuery({ metrics: ['zero_width'], dimensions: ['month'] }, model))).toBe('BAD_WINDOW_SIZE');
    expect(codeOf(() => compileQuery({ metrics: ['fractional'], dimensions: ['month'] }, model))).toBe('BAD_WINDOW_SIZE');
    expect(codeOf(() => compileQuery({ metrics: ['unbounded_width'], dimensions: ['month'] }, model))).toBe('BAD_WINDOW_SIZE');
  });

  it('rejects a derived metric that references an unknown name', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'derived', name: 'broken', expr: 'revenue - ghost' }],
    };
    expect(codeOf(() => compileQuery({ metrics: ['broken'] }, model))).toBe('UNKNOWN_METRIC');
  });

  it('rejects a derived metric with an unparsable expression', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'derived', name: 'broken', expr: 'revenue @ tax' }],
    };
    expect(codeOf(() => compileQuery({ metrics: ['broken'] }, model))).toBe('BAD_EXPRESSION');
  });
});

describe('optimizer', () => {
  it('deduplicates identical reads across ratio components', () => {
    const withoutOptimize = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, salesModel, { optimize: false });
    const withOptimize = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, salesModel);
    expect(withoutOptimize.sqlPlan.ctes.length).toBeGreaterThan(withOptimize.sqlPlan.ctes.length);
    expect(withoutOptimize.sql).not.toBe(withOptimize.sql);
  });

  it('collapses a limit over a limit to the smaller cap', () => {
    const compiled = compileQuery({ metrics: ['revenue'], limit: 9 }, salesModel);
    const outer = { kind: 'limit' as const, id: 'x', input: compiled.optimizedPlan, count: 4, outputs: compiled.optimizedPlan.outputs };
    const optimized = optimizePlan(outer);
    expect(optimized).toMatchObject({ kind: 'limit', count: 4 });
  });

  it('composes nested projections and drops the identity projection', () => {
    const filtered = compileQuery({ metrics: ['revenue'] }, salesModel);
    const inner = { kind: 'project' as const, id: 'p1', input: filtered.optimizedPlan, columns: [{ alias: 'revenue', source: 'revenue' }], outputs: ['revenue'] };
    const outer = { kind: 'project' as const, id: 'p2', input: inner, columns: [{ alias: 'renamed', source: 'revenue' }], outputs: ['renamed'] };
    const optimized = optimizePlan(outer);
    expect(optimized).toMatchObject({ kind: 'project', columns: [{ alias: 'renamed', source: 'revenue' }] });
  });

  it('is idempotent on its own output', () => {
    const once = compileQuery({ metrics: ['net_revenue'], dimensions: ['region'] }, salesModel).optimizedPlan;
    expect(optimizePlan(once)).toEqual(once);
  });
});

describe('rendering', () => {
  const predicateBase = { table: 'orders', column: 'amount' } as const;

  it('renders every predicate operator', () => {
    expect(renderPredicate({ ...predicateBase, op: '=', value: 1 })).toBe('"amount" = 1');
    expect(renderPredicate({ ...predicateBase, op: '!=', value: 'x' })).toBe('"amount" <> \'x\'');
    expect(renderPredicate({ ...predicateBase, op: '>', value: 2 })).toBe('"amount" > 2');
    expect(renderPredicate({ ...predicateBase, op: 'is null' })).toBe('"amount" IS NULL');
    expect(renderPredicate({ ...predicateBase, op: 'is not null' })).toBe('"amount" IS NOT NULL');
    expect(renderPredicate({ ...predicateBase, op: 'in', value: ['a', 2] })).toBe('"amount" IN (\'a\', 2)');
    expect(renderPredicate({ ...predicateBase, op: '=', value: true })).toBe('"amount" = TRUE');
    expect(renderPredicate({ ...predicateBase, op: '=', value: false })).toBe('"amount" = FALSE');
    expect(renderPredicate({ ...predicateBase, op: '=', value: null as never })).toBe('"amount" = NULL');
    expect(renderPredicate({ ...predicateBase, op: '=', value: Number.POSITIVE_INFINITY })).toBe('"amount" = NULL');
  });

  it('escapes quotes and refuses a non-list IN', () => {
    expect(renderPredicate({ ...predicateBase, op: '=', value: "it's" })).toBe('"amount" = \'it\'\'s\'');
    expect(() => renderPredicate({ ...predicateBase, op: 'in', value: 1 })).toThrow(/requires a list/);
  });

  it('renders arithmetic with a null-safe division', () => {
    expect(renderExpr(parseMetricExpr('a / b'))).toBe('("a" / nullif("b", 0))');
    expect(renderExpr(parseMetricExpr('a + 2 * b'))).toBe('("a" + (2 * "b"))');
    expect(renderExpr({ type: 'number', value: 3 })).toBe('3');
  });

  it('renders a lowered plan with one CTE per node', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'] }, salesModel);
    expect(compiled.sqlPlan.ctes.length).toBeLessThanOrEqual(compiled.plan.nodeCount);
    expect(renderSqlPlan(compiled.sqlPlan)).toBe(compiled.sql);
    expect(compiled.sql).toContain('WITH');
    expect(compiled.sql).toContain('FROM "');
  });

  it('quotes identifiers with embedded quotes', () => {
    const plan = lowerPlan(
      { kind: 'read', id: 'r1', table: 'we"ird', predicates: [], outputs: ['a"b'] },
      ['a"b'],
    );
    const sql = renderSqlPlan(plan);
    expect(sql).toContain('"we""ird"');
    expect(sql).toContain('"a""b"');
  });
});

describe('join paths and column qualification', () => {
  it('finds a shortest path across several relationships', () => {
    const steps = joinPath(salesModel, 'order_items', 'regions');
    expect(steps.map((step) => step.toTable)).toEqual(['orders', 'customers', 'regions']);
    expect(steps[0]).toMatchObject({ fromTable: 'order_items', fromColumn: 'order_id', toColumn: 'order_id' });
    expect(steps[2]).toMatchObject({ fromTable: 'customers', fromColumn: 'region', toColumn: 'region_name' });
    expect(joinPath(salesModel, 'regions', 'orders').map((step) => step.toTable)).toEqual(['customers', 'orders']);
    expect(joinPath(salesModel, 'orders', 'orders')).toEqual([]);
  });

  it('reports a missing path and an ambiguous one with candidates', () => {
    const graph: SemanticModel = {
      name: 'graph',
      tables: ['a', 'b', 'c', 'd'].map((name) => ({ name, columns: [{ name: 'id', type: 'number' as const }] })),
      relationships: [
        { from: 'a', to: 'b', on: { from: 'id', to: 'id' }, cardinality: 'many_to_one' },
        { from: 'a', to: 'c', on: { from: 'id', to: 'id' }, cardinality: 'many_to_one' },
        { from: 'b', to: 'd', on: { from: 'id', to: 'id' }, cardinality: 'many_to_one' },
        { from: 'c', to: 'd', on: { from: 'id', to: 'id' }, cardinality: 'many_to_one' },
      ],
      dimensions: [],
      metrics: [],
    };
    expect(codeOf(() => joinPath(graph, 'a', 'missing'))).toBe('NO_JOIN_PATH');
    try {
      joinPath(graph, 'a', 'd');
      throw new Error('expected a rejection');
    } catch (error) {
      expect(isNl2ChartsError(error) && error.details.code).toBe('AMBIGUOUS_JOIN');
      if (isNl2ChartsError(error)) expect(error.details.candidates).toHaveLength(2);
    }
  });

  it('quotes prefixed aliases so a remote column cannot be shadowed by a local one', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['customer_region'] }, salesModel);
    expect(compiled.sql).toContain('"region" AS "customers__region"');
    expect(compiled.sql).toContain('GROUP BY "customers__region"');
    expect(compiled.sql).toContain('"n2"."customer_id" = "n3"."customers__customer_id"');
  });

  it('joins two remote tables on a shared intermediate once', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['segment', 'zone'] }, salesModel);
    expect(compiled.sql.match(/FROM "customers"/g) ?? []).toHaveLength(1);
    expect(compiled.sql).toContain('"n4"."customers__region" = "n5"."regions__region_name"');
    expect(compiled.sql).toContain('"regions__zone" AS "zone"');
  });

  it('keeps the optimized plan free of duplicate reads after prefixed joins', () => {
    const compiled = compileQuery({ metrics: ['revenue', 'tax'], dimensions: ['zone'] }, salesModel);
    const reads = readNodes(compiled.optimizedPlan);
    expect(new Set(reads.filter((node) => node.table === 'regions').map((node) => node.id)).size).toBe(1);
    expect(reads.every((node) => node.outputs.every((name) => !name.includes(' ')))).toBe(true);
  });

  it('keeps the local alias when the model has no remote dimension', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'] }, salesModel);
    expect(compiled.sql).not.toContain('customers__region');
  });

  it('reads a qualified column into the inner-side read CTE', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['zone'], filters: [{ column: 'regions.zone', op: '=', value: 'zone_1' }] },
      salesModel,
    );
    expect(compiled.sql).toContain('INNER JOIN');
    expect(compiled.sql).toContain('"zone" = \'zone_1\'');
  });
});

describe('semi-additive snapshots', () => {
  const base: SemanticModel = {
    name: 'balances',
    tables: [
      {
        name: 'balances',
        columns: [
          { name: 'account_id', type: 'number' },
          { name: 'snapshot_date', type: 'date' },
          { name: 'balance', type: 'number' },
        ],
      },
      {
        name: 'accounts',
        columns: [
          { name: 'account_id', type: 'number' },
          { name: 'tier', type: 'string' },
        ],
      },
    ],
    relationships: [{ from: 'balances', to: 'accounts', on: { from: 'account_id', to: 'account_id' }, cardinality: 'many_to_one' }],
    dimensions: [
      { name: 'month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' },
      { name: 'tier', table: 'accounts', column: 'tier', kind: 'categorical' },
    ],
    metrics: [
      {
        kind: 'simple',
        name: 'balance',
        table: 'balances',
        aggregation: 'sum',
        column: 'balance',
        grain: ['account_id', 'snapshot_date'],
        additivity: 'semi_additive',
        timeDimension: 'month',
      },
      {
        kind: 'simple',
        name: 'untimed',
        table: 'balances',
        aggregation: 'sum',
        column: 'balance',
        grain: ['account_id', 'snapshot_date'],
        additivity: 'semi_additive',
      },
      {
        kind: 'simple',
        name: 'bad_time',
        table: 'balances',
        aggregation: 'sum',
        column: 'balance',
        grain: ['account_id', 'snapshot_date'],
        additivity: 'semi_additive',
        timeDimension: 'tier',
      },
      {
        kind: 'simple',
        name: 'remote_time',
        table: 'balances',
        aggregation: 'sum',
        column: 'balance',
        grain: ['account_id', 'snapshot_date'],
        additivity: 'semi_additive',
        timeDimension: 'month',
      },
    ],
  };

  it('takes the last snapshot within a period through a window and a max restore', () => {
    const compiled = compileQuery({ metrics: ['balance'], dimensions: ['month'] }, base);
    expect(compiled.sql).toContain('last_value("balance__period") over (partition by "month" order by "__semi_time" rows between unbounded preceding and unbounded following)');
    expect(compiled.sql).toContain('max("balance__snapshot") AS "balance"');
    expect(compiled.sql).toContain('GROUP BY "month"');
  });

  it('takes the last snapshot overall when no time dimension is requested', () => {
    const compiled = compileQuery({ metrics: ['balance'], dimensions: ['tier'] }, base);
    expect(compiled.sql).toContain('partition by "tier" order by "__semi_time"');
    expect(compiled.sql).toContain('LEFT JOIN');
  });

  it('refuses a semi-additive metric without a usable time dimension', () => {
    expect(codeOf(() => compileQuery({ metrics: ['untimed'] }, base))).toBe('MISSING_TIME_DIMENSION');
    expect(codeOf(() => compileQuery({ metrics: ['bad_time'] }, base))).toBe('BAD_TIME_DIMENSION');
    const crossTable: SemanticModel = {
      ...base,
      dimensions: [...base.dimensions, { name: 'remote_month', table: 'accounts', column: 'account_id', kind: 'time', grain: 'month' }],
      metrics: base.metrics.map((metric) =>
        metric.name === 'remote_time' ? { ...metric, timeDimension: 'remote_month' } : metric,
      ),
    };
    expect(codeOf(() => compileQuery({ metrics: ['remote_time'] }, crossTable))).toBe('BAD_TIME_DIMENSION');
    expect(codeOf(() => compileQuery({ metrics: ['untimed'] }, { ...base, metrics: base.metrics.map((m) => m.name === 'untimed' ? { ...m, timeDimension: 'ghost' } as never : m) }))).toBe('UNKNOWN_DIMENSION');
  });
});

describe('semantic guide', () => {
  it('renders every metric kind, relationships, dimensions and rules deterministically', () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'cumulative', name: 'rolling_revenue', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 3 },
      ],
    };
    const guide = renderSemanticGuide(model);
    expect(guide).toContain('# Semantic model: sales');
    expect(guide).toContain('Tables:');
    expect(guide).toContain('- orders (order_id: number');
    expect(guide).toContain('Relationships:');
    expect(guide).toContain('- orders.customer_id -> customers.customer_id (many_to_one)');
    expect(guide).toContain('Dimensions:');
    expect(guide).toContain('- month = date_trunc(\'month\', orders.order_date) (time)');
    expect(guide).toContain('Metrics:');
    expect(guide).toContain('- revenue (aliases: sales)');
    expect(guide).toContain('aov = revenue / orders');
    expect(guide).toContain('net_revenue = revenue - tax');
    expect(guide).toContain('ytd_revenue = cumulative revenue over month (unbounded)');
    expect(guide).toContain('rolling_revenue = cumulative revenue over month (trailing 3)');
    expect(guide).toContain('paid_rate = conversion on orders');
    expect(guide).toContain('Rules:');
    expect(guide).not.toContain('email');
    expect(renderSemanticGuide(model)).toBe(guide);
  });

  it('renders row-level security and leaves out masked columns', () => {
    const guide = renderSemanticGuide(secureModel);
    expect(guide).toContain("rls: region = 'north'");
    expect(guide).not.toContain('email');
  });
});

describe('ordering and post-aggregation having', () => {
  it('sorts by a metric before applying the limit', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'revenue', direction: 'desc' }], limit: 3 },
      salesModel,
    );
    expect(compiled.sql).toContain('ORDER BY "revenue" DESC');
    expect(compiled.sql.indexOf('ORDER BY "revenue" DESC')).toBeLessThan(compiled.sql.indexOf('LIMIT 3'));
    expect(compiled.optimizedPlan.kind).toBe('limit');
    expect(kinds(compiled.optimizedPlan)).toContain('sort');
  });

  it('defaults the direction to ascending and accepts a dimension key', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'region' }] },
      salesModel,
    );
    expect(compiled.sql).toContain('ORDER BY "region" ASC');
    expect(compiled.optimizedPlan.kind).toBe('sort');
  });

  it('resolves a metric alias in the order key to its canonical name', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'sales', direction: 'desc' }] },
      salesModel,
    );
    expect(compiled.sql).toContain('ORDER BY "revenue" DESC');
  });

  it('filters aggregated metrics with having and orders the surviving rows', () => {
    const compiled = compileQuery(
      {
        metrics: ['aov'],
        dimensions: ['segment'],
        having: [{ metric: 'aov', op: '>', value: 7 }],
        orderBy: [{ field: 'aov', direction: 'desc' }],
        limit: 2,
      },
      salesModel,
    );
    expect(compiled.sql).toContain('WHERE "aov" > 7');
    expect(compiled.sql).toContain('ORDER BY "aov" DESC');
    expect(compiled.sql.indexOf('WHERE "aov" > 7')).toBeLessThan(compiled.sql.indexOf('ORDER BY "aov" DESC'));
    expect(compiled.sql.indexOf('ORDER BY "aov" DESC')).toBeLessThan(compiled.sql.indexOf('LIMIT 2'));
    expect(kinds(compiled.optimizedPlan)).toContain('filter');
  });

  it('renders every having operator and rejects malformed ones', () => {
    const eq = compileQuery({ metrics: ['revenue'], dimensions: ['region'], having: [{ metric: 'revenue', op: '!=', value: 0 }] }, salesModel);
    expect(eq.sql).toContain('WHERE "revenue" <> 0');
    expect(
      codeOf(() =>
        compileQuery(
          { metrics: ['revenue'], having: [{ metric: 'revenue', op: '~' as '=', value: 1 }] },
          salesModel,
        ),
      ),
    ).toBe('BAD_HAVING_OP');
    expect(
      codeOf(() =>
        compileQuery(
          { metrics: ['revenue'], having: [{ metric: 'revenue', op: '>', value: Number.NaN }] },
          salesModel,
        ),
      ),
    ).toBe('BAD_HAVING_VALUE');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], having: [{ metric: 'ghost', op: '>', value: 1 }] }, salesModel)),
    ).toBe('UNKNOWN_METRIC');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], having: [{ metric: 'tax', op: '>', value: 1 }] }, salesModel)),
    ).toBe('HAVING_METRIC_NOT_SELECTED');
  });

  it('rejects unknown, unselected and malformed order keys', () => {
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], orderBy: [{ field: 'ghost' }] }, salesModel)),
    ).toBe('UNKNOWN_ORDER_FIELD');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], orderBy: [{ field: 'tax' }] }, salesModel)),
    ).toBe('ORDER_FIELD_NOT_SELECTED');
    expect(
      codeOf(() =>
        compileQuery(
          { metrics: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'region', direction: 'up' as 'asc' }] },
          salesModel,
        ),
      ),
    ).toBe('BAD_ORDER_DIRECTION');
  });

  it('orders a limited query by every projected column ascending when no key is given', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'], limit: 5 }, salesModel);
    expect(compiled.sql).toContain('ORDER BY "region" ASC, "revenue" ASC');
  });

  it('resolves having and order keys through the query context', () => {
    const ctx = buildContext(
      {
        metrics: ['aov'],
        dimensions: ['segment'],
        having: [{ metric: 'aov', op: '>=', value: 5 }],
        orderBy: [{ field: 'aov', direction: 'asc' }],
      },
      salesModel,
    );
    expect(ctx.having).toEqual([{ metric: 'aov', op: '>=', value: 5 }]);
    expect(ctx.orderBy).toEqual([{ field: 'aov', direction: 'asc' }]);
  });

  it('refuses an ambiguous metric alias in an order or having key', () => {
    const ambiguous: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'derived', name: 'other_revenue', expr: 'revenue - tax', aliases: ['sales'] }],
    };
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'sales' }] }, ambiguous)),
    ).toBe('AMBIGUOUS_METRIC');
  });
});

describe('query-time time grains', () => {
  it('re-grains a selected time dimension per query', () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } },
      salesModel,
    );
    expect(compiled.sql).toContain(`date_trunc('quarter', "order_date")`);
    const ctx = buildContext({ metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } }, salesModel);
    expect(ctx.dimensions[0]?.grain).toBe('quarter');
  });

  it('accepts every supported grain and applies it to cumulative partitions', () => {
    for (const grain of ['day', 'week', 'month', 'quarter', 'year'] as const) {
      const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: grain } }, salesModel);
      expect(compiled.sql).toContain(`date_trunc('${grain}', "order_date")`);
    }
    const compiled = compileQuery(
      { metrics: ['ytd_revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } },
      salesModel,
    );
    expect(compiled.sql).toContain(`date_trunc('quarter', "order_date")`);
    expect(compiled.sql).toContain('order by "month"');
  });

  it('rejects malformed, unknown, non-time and unselected grains', () => {
    expect(
      codeOf(() =>
        buildContext(
          { metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'hour' as 'day' } },
          salesModel,
        ),
      ),
    ).toBe('BAD_TIME_GRAIN');
    expect(
      codeOf(() => buildContext({ metrics: ['revenue'], dimensions: ['month'], timeGrain: { ghost: 'month' } }, salesModel)),
    ).toBe('UNKNOWN_DIMENSION');
    expect(
      codeOf(() => buildContext({ metrics: ['revenue'], dimensions: ['region'], timeGrain: { region: 'month' } }, salesModel)),
    ).toBe('NOT_TIME_DIMENSION');
    expect(
      codeOf(() => buildContext({ metrics: ['revenue'], dimensions: ['region'], timeGrain: { month: 'quarter' } }, salesModel)),
    ).toBe('TIME_GRAIN_NOT_SELECTED');
  });
});

describe('named segments', () => {
  const segmented: SemanticModel = {
    ...salesModel,
    segments: [
      { name: 'fulfilled', description: 'completed orders', predicates: [{ column: 'orders.status', op: '=', value: 'completed' }] },
      { name: 'web', predicates: [{ column: 'channel', op: '=', value: 'web' }] },
    ],
  };

  it('appends segment predicates after explicit filters', () => {
    const ctx = buildContext(
      {
        metrics: ['revenue'],
        dimensions: ['channel'],
        filters: [{ column: 'orders.region', op: '=', value: 'north' }],
        segments: ['web'],
      },
      segmented,
    );
    expect(ctx.segments.map((segment) => segment.name)).toEqual(['web']);
    expect(ctx.predicates).toEqual([
      { table: 'orders', column: 'region', op: '=', value: 'north' },
      { table: 'orders', column: 'channel', op: '=', value: 'web' },
    ]);
  });

  it('compiles a segment into the where clause', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['channel'], segments: ['fulfilled'] }, segmented);
    expect(compiled.sql).toContain(`"status" = 'completed'`);
    expect(compiled.sql).toContain(`GROUP BY "channel"`);
  });

  it('joins a remote table named only by a segment', () => {
    const remote: SemanticModel = {
      ...salesModel,
      segments: [{ name: 'enterprise', predicates: [{ column: 'customers.segment', op: '=', value: 'enterprise' }] }],
    };
    const compiled = compileQuery({ metrics: ['revenue'], segments: ['enterprise'] }, remote);
    expect(compiled.sql).toContain('INNER JOIN');
    expect(compiled.sql).toContain(`FROM "customers" WHERE "segment" = 'enterprise'`);
    expect(compiled.sql).toContain(`"segment" = 'enterprise'`);
  });

  it('refuses an unknown segment and a model without segments', () => {
    expect(codeOf(() => buildContext({ metrics: ['revenue'], segments: ['ghost'] }, segmented))).toBe('UNKNOWN_SEGMENT');
    expect(codeOf(() => buildContext({ metrics: ['revenue'], segments: ['web'] }, salesModel))).toBe('UNKNOWN_SEGMENT');
  });

  it('renders segments in the guide and omits one that touches a masked column', () => {
    const guide = renderSemanticGuide(segmented);
    expect(guide).toContain('Segments:');
    expect(guide).toContain("- fulfilled = orders.status = 'completed' (completed orders)");
    expect(guide).toContain("- web = channel = 'web'");
    const leaking: SemanticModel = {
      ...salesModel,
      segments: [
        { name: 'leak', predicates: [{ column: 'customers.email', op: '=', value: 'a@b.c' }] },
        { name: 'ok', predicates: [{ column: 'orders.region', op: '=', value: 'north' }] },
      ],
    };
    const safe = renderSemanticGuide(leaking);
    expect(safe).not.toContain('leak');
    expect(safe).not.toContain('email');
    expect(safe).toContain('ok');
    expect(renderSemanticGuide({ ...salesModel }).includes('Segments:')).toBe(false);
  });
});

describe('metric filters on related tables', () => {
  const enterprise: SemanticModel = {
    ...salesModel,
    metrics: [
      ...salesModel.metrics,
      {
        kind: 'simple',
        name: 'enterprise_revenue',
        table: 'orders',
        aggregation: 'sum',
        column: 'amount',
        filter: [
          { column: 'status', op: '=', value: 'completed' },
          { column: 'customers.segment', op: '=', value: 'enterprise' },
        ],
        grain: ['order_id'],
        additivity: 'additive',
      },
    ],
  };

  it('joins the related table named only by a metric filter', () => {
    const compiled = compileQuery({ metrics: ['enterprise_revenue'] }, enterprise);
    expect(compiled.sql).toContain('INNER JOIN');
    expect(compiled.sql).toContain(`FROM "customers" WHERE "segment" = 'enterprise'`);
    expect(compiled.sql).toContain(`FILTER (WHERE "status" = 'completed')`);
  });

  it('keeps a metric filter on the metric table local', () => {
    const compiled = compileQuery({ metrics: ['revenue'] }, enterprise);
    expect(compiled.sql).not.toContain('customers');
    expect(compiled.sql).toContain(`FILTER (WHERE "status" = 'completed')`);
  });

  it('turns a metric filter whose path would multiply rows into an existence filter on the read', () => {
    const multiplying: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'large_item_revenue',
          table: 'orders',
          aggregation: 'sum',
          column: 'amount',
          filter: [{ column: 'order_items.quantity', op: '>', value: 1 }],
          grain: ['order_id'],
          additivity: 'additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['large_item_revenue'] }, multiplying);
    expect(compiled.sql).toContain(
      `FROM "orders" WHERE EXISTS (SELECT 1 FROM "order_items" WHERE "order_items"."order_id" = "orders"."order_id" AND "order_items"."quantity" > 1)`,
    );
    expect(compiled.sql).not.toContain('JOIN "order_items"');
    const reads = readNodes(buildPlan({ metrics: ['large_item_revenue'] }, buildContext({ metrics: ['large_item_revenue'] }, multiplying)).root);
    const orders = reads.find((node) => node.table === 'orders') as Extract<PlanNode, { kind: 'read' }>;
    expect(orders.predicates[0]?.exists?.steps).toHaveLength(1);
  });

  it('resolves a metric filter column and refuses unknown or masked columns', () => {
    const withBadColumn = (column: string): SemanticModel => ({
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'bad_filter',
          table: 'orders',
          aggregation: 'sum',
          column: 'amount',
          filter: [{ column, op: '=', value: 'x' }],
          grain: ['order_id'],
          additivity: 'additive',
        },
      ],
    });
    expect(codeOf(() => compileQuery({ metrics: ['bad_filter'] }, withBadColumn('customers.nope')))).toBe('UNKNOWN_COLUMN');
    expect(codeOf(() => compileQuery({ metrics: ['bad_filter'] }, withBadColumn('customers.email')))).toBe('MASKED_COLUMN');
  });
});

describe('expression metrics', () => {
  const ticketModel = (metric: Partial<SemanticModel['metrics'][number] & { kind: 'expression' }> = {}): SemanticModel => ({
    name: 'support',
    tables: [
      {
        name: 'tickets',
        columns: [
          { name: 'ticket_id', type: 'number' },
          { name: 'team_id', type: 'number' },
          { name: 'opened_date', type: 'date' },
          { name: 'closed_date', type: 'date' },
          { name: 'subject', type: 'string', masked: true },
        ],
      },
      { name: 'teams', columns: [{ name: 'team_id', type: 'number' }, { name: 'team_name', type: 'string' }] },
    ],
    relationships: [{ from: 'tickets', to: 'teams', on: { from: 'team_id', to: 'team_id' }, cardinality: 'many_to_one' }],
    dimensions: [{ name: 'team', table: 'teams', column: 'team_name', kind: 'categorical' }],
    metrics: [
      {
        kind: 'expression',
        name: 'average_resolution_days',
        table: 'tickets',
        aggregation: 'avg',
        expression: { kind: 'date_diff', unit: 'day', from: 'opened_date', to: 'closed_date' },
        grain: ['ticket_id'],
        additivity: 'non_additive',
        ...metric,
      },
    ],
  });

  it('aggregates a date difference row by row', () => {
    const compiled = compileQuery({ metrics: ['average_resolution_days'] }, ticketModel());
    expect(compiled.sql).toContain(`avg(date_diff('day', "opened_date", "closed_date"))`);
  });

  it('joins a remote dimension for an expression metric', () => {
    const portable: SemanticModel = {
      ...ticketModel(),
      metrics: [
        {
          kind: 'expression',
          name: 'total_resolution_hours',
          table: 'tickets',
          aggregation: 'sum',
          expression: { kind: 'date_diff', unit: 'hour', from: 'opened_date', to: 'closed_date' },
          grain: ['ticket_id'],
          additivity: 'additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['total_resolution_hours'], dimensions: ['team'] }, portable);
    expect(compiled.sql).toContain(`sum(date_diff('hour', "opened_date", "closed_date"))`);
    expect(compiled.sql).toContain('LEFT JOIN');
    expect(compiled.sql).toContain('FROM "teams"');
  });

  it('keeps an expression metric filter as an aggregate filter', () => {
    const compiled = compileQuery(
      { metrics: ['average_resolution_days'] },
      ticketModel({ filter: [{ column: 'closed_date', op: 'is not null' }] }),
    );
    expect(compiled.sql).toContain(`FILTER (WHERE "closed_date" IS NOT NULL)`);
  });

  it('refuses unknown, masked and non-date expression columns', () => {
    const withExpression = (expression: { kind: 'date_diff'; unit: 'day'; from: string; to: string }): SemanticModel =>
      ticketModel({ expression });
    expect(codeOf(() => compileQuery({ metrics: ['average_resolution_days'] }, withExpression({ kind: 'date_diff', unit: 'day', from: 'opened_at', to: 'closed_date' })))).toBe('UNKNOWN_COLUMN');
    expect(codeOf(() => compileQuery({ metrics: ['average_resolution_days'] }, withExpression({ kind: 'date_diff', unit: 'day', from: 'subject', to: 'closed_date' })))).toBe('MASKED_COLUMN');
    expect(codeOf(() => compileQuery({ metrics: ['average_resolution_days'] }, withExpression({ kind: 'date_diff', unit: 'day', from: 'ticket_id', to: 'closed_date' })))).toBe('BAD_EXPRESSION');
  });

  it('refuses a duration unit it cannot render', () => {
    const broken: SemanticModel = ticketModel({
      expression: { kind: 'date_diff', unit: 'fortnight' as never, from: 'opened_date', to: 'closed_date' },
    });
    expect(codeOf(() => compileQuery({ metrics: ['average_resolution_days'] }, broken))).toBe('BAD_EXPRESSION');
  });

  it('renders an expression metric in the guide', () => {
    const guide = renderSemanticGuide(ticketModel());
    expect(guide).toContain(`- average_resolution_days = avg(date_diff('day', opened_date, closed_date)) on tickets; grain ticket_id; non_additive`);
  });
});

describe('offset metrics', () => {
  const modelWith = (extra: readonly Record<string, unknown>[]): SemanticModel => ({
    ...salesModel,
    metrics: [
      ...salesModel.metrics,
      { kind: 'offset', name: 'revenue_prev', input: 'revenue', orderBy: 'month', offset: -1 },
      ...(extra as never),
    ],
  });

  it('computes an earlier period with lag ordered by the time dimension', () => {
    const compiled = compileQuery({ metrics: ['revenue_prev'], dimensions: ['month'] }, modelWith([]));
    expect(compiled.sql).toContain('lag("revenue_prev__in", 1) over (order by "month")');
  });

  it('partitions the shift by the other selected dimensions and looks forward for a positive offset', () => {
    const model = modelWith([{ kind: 'offset', name: 'revenue_ahead', input: 'revenue', orderBy: 'month', offset: 2 }]);
    const compiled = compileQuery({ metrics: ['revenue_ahead'], dimensions: ['month', 'channel'] }, model);
    expect(compiled.sql).toContain('lead("revenue_ahead__in", 2) over (partition by "channel" order by "month")');
  });

  it('feeds a derived metric from a prior-period component', () => {
    const model = modelWith([{ kind: 'derived', name: 'revenue_growth', expr: '(revenue - revenue_prev) / revenue_prev' }]);
    const compiled = compileQuery({ metrics: ['revenue_growth'], dimensions: ['month'] }, model);
    expect(compiled.sql).toContain('lag("__c1__in", 1) over (order by "month")');
    expect(compiled.sql).toContain('/ nullif(');
  });

  it('accepts an expression metric as its input', () => {
    const model: SemanticModel = {
      name: 'tickets',
      tables: [
        {
          name: 'tickets',
          columns: [
            { name: 'ticket_id', type: 'number' },
            { name: 'opened_date', type: 'date' },
            { name: 'closed_date', type: 'date' },
          ],
        },
      ],
      relationships: [],
      dimensions: [{ name: 'month', table: 'tickets', column: 'opened_date', kind: 'time', grain: 'month' }],
      metrics: [
        {
          kind: 'expression',
          name: 'avg_resolution',
          table: 'tickets',
          aggregation: 'avg',
          expression: { kind: 'date_diff', unit: 'day', from: 'opened_date', to: 'closed_date' },
          grain: ['ticket_id'],
          additivity: 'non_additive',
        },
        { kind: 'offset', name: 'previous_resolution', input: 'avg_resolution', orderBy: 'month', offset: -1 },
      ],
    };
    const compiled = compileQuery({ metrics: ['previous_resolution'], dimensions: ['month'] }, model);
    expect(compiled.sql).toContain('lag("previous_resolution__in", 1) over (order by "month")');
    expect(compiled.sql).toContain("avg(date_diff('day', \"opened_date\", \"closed_date\"))");
  });

  it('refuses a missing order dimension, a zero or fractional offset and a non-measure input', () => {
    expect(codeOf(() => compileQuery({ metrics: ['revenue_prev'], dimensions: ['region'] }, modelWith([])))).toBe(
      'MISSING_WINDOW_ORDER',
    );
    for (const offset of [0, 1.5]) {
      const model = modelWith([{ kind: 'offset', name: 'bad_shift', input: 'revenue', orderBy: 'month', offset }]);
      expect(codeOf(() => compileQuery({ metrics: ['bad_shift'], dimensions: ['month'] }, model))).toBe('BAD_OFFSET');
    }
    const overRatio = modelWith([{ kind: 'offset', name: 'bad_input', input: 'aov', orderBy: 'month', offset: -1 }]);
    expect(codeOf(() => compileQuery({ metrics: ['bad_input'], dimensions: ['month'] }, overRatio))).toBe(
      'METRIC_KIND_MISMATCH',
    );
  });

  it('exposes the input metric as the offset metric dependency', () => {
    const [dependency] = componentsOf(modelWith([]), metricOf(modelWith([]), 'revenue_prev'));
    expect(dependency?.metric.name).toBe('revenue');
  });

  it('renders an offset metric and its rule in the guide', () => {
    const guide = renderSemanticGuide(modelWith([]));
    expect(guide).toContain('- revenue_prev = offset -1 of revenue along month (negative is earlier)');
    expect(guide).toContain('An offset metric is the value of its input shifted along its dimension');
  });
});

describe('share metrics and aggregate predicates', () => {
  const model: SemanticModel = {
    name: 'orders_payments',
    tables: [
      {
        name: 'orders',
        columns: [
          { name: 'order_id', type: 'number' },
          { name: 'status', type: 'string' },
          { name: 'amount', type: 'number' },
        ],
      },
      {
        name: 'payments',
        columns: [
          { name: 'payment_id', type: 'number' },
          { name: 'order_id', type: 'number' },
          { name: 'amount', type: 'number' },
          { name: 'method', type: 'string' },
        ],
      },
    ],
    relationships: [
      { from: 'payments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
    ],
    dimensions: [
      { name: 'method', table: 'payments', column: 'method', kind: 'categorical' },
      { name: 'status', table: 'orders', column: 'status', kind: 'categorical' },
    ],
    metrics: [
      {
        kind: 'simple',
        name: 'order_revenue',
        table: 'orders',
        aggregation: 'sum',
        column: 'amount',
        grain: ['order_id'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'payment_volume',
        table: 'payments',
        aggregation: 'sum',
        column: 'amount',
        grain: ['payment_id'],
        additivity: 'additive',
      },
      { kind: 'ratio', name: 'payment_ratio', numerator: 'payment_volume', denominator: 'order_revenue' },
      { kind: 'share', name: 'payment_share', input: 'payment_volume' },
      { kind: 'share', name: 'bad_share', input: 'payment_ratio' },
      {
        kind: 'simple',
        name: 'mismatched_orders',
        table: 'orders',
        aggregation: 'count',
        column: 'order_id',
        filter: [
          { column: 'payments.order_id', op: 'is not null' },
          {
            kind: 'aggregate',
            aggregation: 'sum',
            column: 'payments.amount',
            against: 'orders.amount',
            op: '>',
            value: 0.01,
            absolute: true,
          },
        ],
        grain: ['order_id'],
        additivity: 'additive',
      },
    ],
  };

  it('divides a share by the window total of its input', () => {
    const compiled = compileQuery({ metrics: ['payment_share'], dimensions: ['method'] }, model);
    expect(compiled.sql).toContain('sum("payment_share__in") over ()');
    expect(compiled.sql).toContain('nullif("payment_share__total", 0)');
    expect(compiled.sql).toContain('FROM "payments"');
  });

  it('refuses a share of a metric that is not a measure', () => {
    expect(codeOf(() => compileQuery({ metrics: ['bad_share'] }, model))).toBe('METRIC_KIND_MISMATCH');
  });

  it('exposes the share input and renders the share formula and rule', () => {
    const badShare = metricOf(model, 'bad_share') as never;
    expect(componentsOf(model, badShare)[0]?.metric.name).toBe('payment_ratio');
    const guide = renderSemanticGuide(model);
    expect(guide).toContain('- payment_share = share of payment_volume');
    expect(guide).toContain('A share metric divides its input by that input\'s total across the query');
  });

  it('turns an aggregate predicate into a correlated subquery on the base read', () => {
    const compiled = compileQuery({ metrics: ['mismatched_orders'] }, model);
    expect(compiled.sql).toContain(
      'abs((SELECT sum("payments"."amount") FROM "payments" WHERE "payments"."order_id" = "orders"."order_id") - "orders"."amount") > 0.01',
    );
    expect(compiled.sql).not.toContain('FILTER (WHERE abs');
  });

  it('applies an aggregate predicate from a query filter', () => {
    const compiled = compileQuery(
      {
        metrics: ['order_revenue'],
        dimensions: ['status'],
        filters: [{ kind: 'aggregate', aggregation: 'sum', column: 'payments.amount', against: 'orders.amount', op: '>', value: 0.01 }],
      },
      model,
    );
    expect(compiled.sql).toContain(
      '((SELECT sum("payments"."amount") FROM "payments" WHERE "payments"."order_id" = "orders"."order_id") - "orders"."amount") > 0.01',
    );
    expect(compiled.sql).not.toContain('abs(');
  });

  it('renders an aggregate predicate with count distinct and an inequality', () => {
    const compiled = compileQuery(
      {
        metrics: ['order_revenue'],
        filters: [
          {
            kind: 'aggregate',
            aggregation: 'count_distinct',
            column: 'payments.method',
            against: 'orders.amount',
            op: '!=',
            value: 1,
          },
        ],
      },
      model,
    );
    expect(compiled.sql).toContain(
      '((SELECT count(distinct "payments"."method") FROM "payments" WHERE "payments"."order_id" = "orders"."order_id") - "orders"."amount") <> 1',
    );
    expect(renderSemanticGuide(model)).toContain('abs(sum(payments.amount) - orders.amount) > 0.01');
  });

  it('rejects malformed aggregate predicates', () => {
    const base = { kind: 'aggregate', aggregation: 'sum', column: 'payments.amount', against: 'orders.amount', op: '>' } as const;
    expect(codeOf(() => compileQuery({ metrics: ['order_revenue'], filters: [{ ...base, value: Number.NaN }] }, model))).toBe(
      'BAD_PREDICATE',
    );
    expect(codeOf(() => compileQuery({ metrics: ['order_revenue'], filters: [{ ...base, op: 'in', value: 1 } as never] }, model))).toBe(
      'BAD_PREDICATE',
    );
    expect(
      codeOf(() => compileQuery({ metrics: ['order_revenue'], filters: [{ ...base, column: 'orders.amount', value: 1 }] }, model)),
    ).toBe('BAD_PREDICATE');
    expect(
      codeOf(() =>
        compileQuery({ metrics: ['order_revenue'], filters: [{ ...base, aggregation: 'bogus', value: 1 } as never] }, model),
      ),
    ).toBe('BAD_PREDICATE');
    expect(codeOf(() => compileQuery({ metrics: ['payment_volume'], filters: [{ ...base, value: 1 }] }, model))).toBe(
      'BAD_PREDICATE',
    );
  });

  it('renders the aggregate predicate inside the metric formula in the guide', () => {
    expect(renderSemanticGuide(model)).toContain(
      '- mismatched_orders = count(order_id) filter payments.order_id is not null and abs(sum(payments.amount) - orders.amount) > 0.01 on orders',
    );
  });

  it('joins a multi-step path in a correlated aggregate and compares it with the signed difference', () => {
    const chained: SemanticModel = {
      name: 'billing',
      tables: [
        { name: 'orders', columns: [{ name: 'order_id', type: 'number' }, { name: 'customer_id', type: 'number' }, { name: 'amount', type: 'number' }] },
        { name: 'customers', columns: [{ name: 'customer_id', type: 'number' }, { name: 'email', type: 'string', masked: true }] },
        {
          name: 'invoices',
          columns: [
            { name: 'invoice_id', type: 'number' },
            { name: 'customer_id', type: 'number' },
            { name: 'amount', type: 'number' },
          ],
        },
      ],
      relationships: [
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
        { from: 'invoices', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
      ],
      dimensions: [],
      segments: [
        {
          name: 'hidden_masked_aggregate',
          predicates: [
            { kind: 'aggregate', aggregation: 'sum', column: 'customers.email', against: 'orders.amount', op: '<', value: 1 },
          ],
        },
        {
          name: 'hidden_masked_against',
          predicates: [
            { kind: 'aggregate', aggregation: 'sum', column: 'invoices.amount', against: 'customers.email', op: '<', value: 1 },
          ],
        },
        { name: 'visible_subset', predicates: [{ column: 'orders.order_id', op: 'is not null' }] },
      ],
      metrics: [
        {
          kind: 'simple',
          name: 'under_billed',
          table: 'orders',
          aggregation: 'count',
          column: 'order_id',
          filter: [{ kind: 'aggregate', aggregation: 'sum', column: 'invoices.amount', against: 'orders.amount', op: '>', value: 5 }],
          grain: ['order_id'],
          additivity: 'additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['under_billed'] }, chained);
    expect(compiled.sql).toContain(
      '((SELECT sum("invoices"."amount") FROM "customers" JOIN "invoices" ON "customers"."customer_id" = "invoices"."customer_id" WHERE "customers"."customer_id" = "orders"."customer_id") - "orders"."amount") > 5',
    );
    const guide = renderSemanticGuide(chained);
    expect(guide).toContain('visible_subset');
    expect(guide).not.toContain('hidden_masked_aggregate');
    expect(guide).not.toContain('hidden_masked_against');
  });

  it('refuses an aggregate metric filter whose compared table is not the metric table', () => {
    const offBase: SemanticModel = {
      ...model,
      metrics: [
        ...model.metrics,
        {
          kind: 'simple',
          name: 'payment_mismatch',
          table: 'payments',
          aggregation: 'count',
          column: 'payment_id',
          filter: [{ kind: 'aggregate', aggregation: 'sum', column: 'payments.amount', against: 'orders.amount', op: '>', value: 1 }],
          grain: ['payment_id'],
          additivity: 'additive',
        },
      ],
    };
    expect(codeOf(() => compileQuery({ metrics: ['payment_mismatch'] }, offBase))).toBe('BAD_PREDICATE');
  });
});

describe('compact semantic guide', () => {
  it('renders every declaration in less text while keeping names, formulas and rules', () => {
    const full = renderSemanticGuide(salesModel);
    const compact = renderSemanticGuide(salesModel, { compact: true });
    expect(compact.length).toBeLessThan(full.length);
    expect(compact).toContain('# Semantic model: sales');
    // Table lines keep column names and drop the scalar types.
    expect(compact).toContain('- orders (order_id, customer_id, order_date, region, channel, amount, tax, status)');
    expect(compact).not.toContain('order_id: number');
    // Every dimension, metric and segment name still appears; formulas keep their meaning.
    for (const name of ['region', 'month', 'segment', 'zone', 'revenue', 'aov', 'net_revenue', 'ytd_revenue', 'paid_rate', 'avg_order']) {
      expect(compact).toContain(name);
    }
    expect(compact).toContain(`- revenue (aliases: sales) = sum(amount) filter status = 'completed' on orders`);
    expect(compact).not.toContain('rationale: completed orders only');
    expect(compact).toContain(`date_trunc('month', orders.order_date)`);
    expect(compact).not.toContain('(time)');
    expect(compact).not.toContain('(categorical)');
    // Segments keep their predicates.
    expect(compact).toContain(`paid_rate = conversion on orders`);
    // Compact rules still declare the four behaviours the compiler depends on.
    expect(compact).toContain('never invent an aggregation, join or filter');
    expect(compact).toContain('timeGrain is day, week, month, quarter or year on a selected time dimension');
    expect(compact).toContain('An offset metric reads its input shifted along its dimension');
    expect(compact.split('\n').length).toBeLessThan(full.split('\n').length);
  });

  it('hides masked columns in both forms', () => {
    for (const options of [undefined, { compact: true } as const]) {
      const guide = renderSemanticGuide(secureModel, options);
      expect(guide).not.toContain('email');
    }
  });

  it('names week as a supported grain', () => {
    expect(renderSemanticGuide(salesModel)).toContain('timeGrain: day, week, month, quarter or year');
  });

  it('keeps the guide identical when no options are passed', () => {
    expect(renderSemanticGuide(salesModel)).toBe(renderSemanticGuide(salesModel, {}));
  });
});
