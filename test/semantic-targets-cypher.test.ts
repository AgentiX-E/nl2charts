import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Nl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  compileQuery,
  cypherLiteral,
  deriveGraphMapping,
  escapeCypherString,
  renderCypherPlan,
} from '@agentix-e/nl2charts-core/semantic';
import type {
  AggregateSpec,
  GraphMapping,
  PlanNode,
  ResolvedPredicate,
  SemanticModel,
  WindowSpec,
} from '@agentix-e/nl2charts-core/semantic';
import { IN_PROFILE_QUESTIONS, OUT_OF_PROFILE_QUESTIONS, runSemanticTargetsFor, runTargetsCli, targetModel } from '../eval/semantic-targets.js';
import { rowIriOf, rowsToNodesEdges } from '@agentix-e/nl2charts-devkit';

function errorOf(fn: () => unknown): Nl2ChartsError {
  try {
    fn();
  } catch (error) {
    if (isNl2ChartsError(error)) return error;
    throw error;
  }
  throw new Error('expected an error');
}

const mapping: GraphMapping = deriveGraphMapping(targetModel, { iriBase: 'https://nl2charts.dev/graph/' });

function render(node: PlanNode, columns: readonly string[], model: SemanticModel = targetModel, map: GraphMapping = mapping): string {
  return renderCypherPlan(node, columns, model, map);
}

const readOrders = (overrides: Partial<Extract<PlanNode, { kind: 'read' }>> = {}): Extract<PlanNode, { kind: 'read' }> => ({
  kind: 'read',
  id: 'r1',
  table: 'orders',
  predicates: [],
  outputs: ['order_id', 'amount'],
  ...overrides,
});

describe('cypherLiteral and escaping', () => {
  it('shapes literals from the column type and escapes strings for single quotes', () => {
    expect(cypherLiteral('north', 'string')).toBe("'north'");
    expect(cypherLiteral("a'b\\c\nd\te", 'string')).toBe("'a\\'b\\\\c\\nd\\te'");
    expect(escapeCypherString("a'b")).toBe("a\\'b");
    expect(cypherLiteral(12, 'number')).toBe('12');
    expect(cypherLiteral(12.5, 'number')).toBe('12.5');
    expect(cypherLiteral('3', 'number')).toBe('3');
    expect(cypherLiteral('2026-01-04', 'date')).toBe("'2026-01-04'");
    expect(cypherLiteral('2026-01-04T00:00:00.000Z', 'date')).toBe("'2026-01-04'");
    expect(cypherLiteral(new Date('2026-02-01T00:00:00Z'), 'date')).toBe("'2026-02-01'");
    expect(cypherLiteral(true, 'boolean')).toBe('true');
    expect(cypherLiteral(false, 'boolean')).toBe('false');
    expect(cypherLiteral('true', 'boolean')).toBe('true');
    expect(cypherLiteral('false', 'boolean')).toBe('false');
  });

  it('refuses malformed literals by name', () => {
    expect(errorOf(() => cypherLiteral(Number.NaN, 'number')).details).toMatchObject({ code: 'BAD_LITERAL' });
    expect(errorOf(() => cypherLiteral(Number.POSITIVE_INFINITY, 'number')).details).toMatchObject({ code: 'BAD_LITERAL' });
    expect(errorOf(() => cypherLiteral('not-a-date', 'date')).details).toMatchObject({ code: 'BAD_LITERAL' });
    expect(errorOf(() => cypherLiteral(new Date('nope'), 'date')).details).toMatchObject({ code: 'BAD_LITERAL' });
  });
});

describe('Cypher cross-engine equivalence', () => {
  it('matches SQL on every in-profile question and refuses every out-of-profile one as declared', async () => {
    const report = await runSemanticTargetsFor(['cypher']);
    const cypher = report.targets[0];
    if (cypher === undefined) throw new Error('expected a cypher report');
    expect(cypher.target).toBe('cypher');
    expect(cypher.mismatched).toEqual([]);
    expect(cypher.refusedUnexpectedly).toEqual([]);
    expect(cypher.compiled).toBe(IN_PROFILE_QUESTIONS.length);
    expect(cypher.matched).toBe(IN_PROFILE_QUESTIONS.length);
    expect(cypher.outOfProfile).toBe(OUT_OF_PROFILE_QUESTIONS.length);
    expect(cypher.ok).toBe(true);
    expect(report.ok).toBe(true);
    expect(cypher.questions.every((question) => question.matched && question.sqlRows === question.targetRows)).toBe(true);
  }, 120_000);

  it('renders the expected clauses for joins, semi-joins, having, orders, windows and filtered counts', () => {
    const joined = compileQuery({ metrics: ['gross_sales'], dimensions: ['segment'] }, targetModel, { target: 'cypher' });
    expect(joined.statement).toContain('OPTIONAL MATCH');
    expect(joined.statement).toContain('WHERE');
    expect(joined.statement).toContain('WITH');
    const semi = compileQuery(
      { metrics: ['orders'], filters: [{ column: 'order_items.quantity', op: '>', value: 2 }] },
      targetModel,
      { target: 'cypher' },
    );
    expect(semi.statement).toContain('EXISTS { MATCH');
    expect(semi.statement).toContain('<-[:`ORDER_ITEMS_ORDERS`]-');
    const limited = compileQuery(
      { metrics: ['gross_sales'], dimensions: ['channel'], orderBy: [{ field: 'gross_sales', direction: 'desc' }], limit: 1 },
      targetModel,
      { target: 'cypher' },
    );
    expect(limited.statement).toContain('ORDER BY');
    expect(limited.statement).toContain('DESC');
    expect(limited.statement).toContain('LIMIT 1');
    const share = compileQuery({ metrics: ['sales_share'], dimensions: ['region'] }, targetModel, { target: 'cypher' });
    expect(share.statement).toContain('collect({');
    expect(share.statement).toContain('UNWIND');
    const rate = compileQuery({ metrics: ['paid_rate'], dimensions: ['region'] }, targetModel, { target: 'cypher' });
    expect(rate.statement).toContain('count(CASE WHEN');
    expect(rate.statement).toContain('CAST(');
    const having = compileQuery(
      { metrics: ['gross_sales'], dimensions: ['region'], having: [{ metric: 'gross_sales', op: '>', value: 100 }] },
      targetModel,
      { target: 'cypher' },
    );
    expect(having.statement).toMatch(/WITH .* WHERE /);
  });

  it('refuses a keyless table and an identifier that is not a variable name', () => {
    const keyless: SemanticModel = {
      name: 'keyless',
      tables: [{ name: 'orders', columns: [{ name: 'order_id', type: 'number' }] }],
      relationships: [],
      dimensions: [],
      metrics: [{ kind: 'simple', name: 'c', table: 'orders', aggregation: 'count', column: 'order_id', grain: ['order_id'], additivity: 'additive' }],
    };
    expect(errorOf(() => compileQuery({ metrics: ['c'] }, keyless, { target: 'cypher' })).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 'orders',
    });
    const spaced: SemanticModel = {
      ...keyless,
      tables: [{ name: 'orders', key: ['order-id'], columns: [{ name: 'order-id', type: 'number' }] }],
      metrics: [{ kind: 'simple', name: 'c', table: 'orders', aggregation: 'count', column: 'order-id', grain: ['order-id'], additivity: 'additive' }],
    };
    expect(errorOf(() => compileQuery({ metrics: ['c'] }, spaced, { target: 'cypher' })).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'identifier',
      identifier: 'order-id',
    });
  });
});

describe('Cypher renderer refusals reachable through crafted plans', () => {
  it('refuses an unmapped column and an in-list that is not a list', () => {
    const noProperty: GraphMapping = {
      ...mapping,
      propertyOf: { ...mapping.propertyOf, orders: { order_id: 'order_id' } },
    };
    expect(errorOf(() => render(readOrders(), ['order_id', 'amount'], targetModel, noProperty)).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
    const badIn: ResolvedPredicate = { table: 'orders', column: 'amount', op: 'in', value: 'north' };
    expect(errorOf(() => render(readOrders({ predicates: [badIn] }), ['order_id', 'amount'])).details).toMatchObject({
      code: 'BAD_PREDICATE',
    });
  });

  it('renders exists predicates forward, reversed and over multiple steps', () => {
    const forward: ResolvedPredicate = {
      table: 'orders',
      column: 'amount',
      op: '>',
      value: 0,
      exists: {
        steps: [{ fromTable: 'orders', fromColumn: 'customer_id', toTable: 'customers', toColumn: 'customer_id', relationship: { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' as const } }],
        predicate: { table: 'customers', column: 'segment', op: '=', value: 'smb' },
      },
    };
    const statement = render(readOrders({ predicates: [forward] }), ['order_id', 'amount']);
    expect(statement).toContain('EXISTS { MATCH (r_r1)-[:`ORDERS_CUSTOMERS`]->(r1_x0_s0)');
    expect(statement).toContain('`segment` = \'smb\'');
    const twoStep: ResolvedPredicate = {
      table: 'orders',
      column: 'amount',
      op: '>',
      value: 0,
      exists: {
        steps: [
          { fromTable: 'orders', fromColumn: 'customer_id', toTable: 'customers', toColumn: 'customer_id', relationship: { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' as const } },
          { fromTable: 'customers', fromColumn: 'region', toTable: 'regions', toColumn: 'region_name', relationship: { from: 'customers', to: 'regions', on: { from: 'region', to: 'region_name' }, cardinality: 'many_to_one' as const } },
        ],
        predicate: { table: 'regions', column: 'zone', op: '=', value: 'zone_1' },
      },
    };
    const chained = render(readOrders({ predicates: [twoStep] }), ['order_id', 'amount']);
    expect(chained).toContain('(r1_x0_s0)-[:`CUSTOMERS_REGIONS`]->(r1_x0_s1)');
    expect(chained).toContain('`zone` = \'zone_1\'');
  });

  it('refuses a correlated aggregate predicate, a missing exists path and an unmapped exists column', () => {
    const aggregatePredicate: ResolvedPredicate = {
      table: 'orders',
      column: 'amount',
      op: '>',
      aggregate: {
        aggregation: 'sum',
        table: 'order_items',
        column: 'quantity',
        againstTable: 'orders',
        against: 'amount',
        steps: [],
        op: '>',
        value: 0,
        absolute: false,
      },
    };
    expect(errorOf(() => render(readOrders({ predicates: [aggregatePredicate] }), ['order_id', 'amount'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'aggregatePredicate',
    });
    const unknownStep: ResolvedPredicate = {
      table: 'orders',
      column: 'amount',
      op: '>',
      value: 1,
      exists: {
        steps: [{ fromTable: 'orders', fromColumn: 'customer_id', toTable: 'customers', toColumn: 'segment', relationship: { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' as const } }],
        predicate: { table: 'customers', column: 'segment', op: '=', value: 'smb' },
      },
    };
    expect(errorOf(() => render(readOrders({ predicates: [unknownStep] }), ['order_id', 'amount'])).details).toMatchObject({
      code: 'UNKNOWN_RELATIONSHIP',
    });
    const modelledStep: ResolvedPredicate = {
      table: 'orders',
      column: 'amount',
      op: '>',
      value: 1,
      exists: {
        steps: [{ fromTable: 'orders', fromColumn: 'customer_id', toTable: 'customers', toColumn: 'customer_id', relationship: { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' as const } }],
        predicate: { table: 'customers', column: 'segment', op: '=', value: 'x' },
      },
    };
    const noCustomerProperty: GraphMapping = {
      ...mapping,
      propertyOf: { ...mapping.propertyOf, customers: { customer_id: 'customer_id' } },
    };
    expect(
      errorOf(() => render(readOrders({ predicates: [modelledStep] }), ['order_id', 'amount'], targetModel, noCustomerProperty)).details,
    ).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
  });

  it('refuses a predicate on a column the read does not expose', () => {
    const predicate: ResolvedPredicate = { table: 'orders', column: 'status', op: '=', value: 'completed' };
    const read = readOrders({ predicates: [predicate], columns: [{ column: 'order_id', alias: 'order_id' }], outputs: ['order_id'] });
    expect(errorOf(() => render(read, ['order_id'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
  });

  it('lowers a read without explicit columns and with every predicate operator', () => {
    const read: PlanNode = { kind: 'read', id: 'r1', table: 'orders', predicates: [], outputs: ['order_id', 'amount'] };
    const statement = render(read, ['order_id', 'amount']);
    expect(statement).toContain('MATCH (r_r1:`orders`)');
    expect(statement).toContain('r_r1.`order_id` AS v_r1_order_id');
    const predicates: ResolvedPredicate[] = [
      { table: 'orders', column: 'status', op: '!=', value: 'refunded' },
      { table: 'orders', column: 'amount', op: 'is null' },
      { table: 'orders', column: 'order_id', op: 'is not null' },
      { table: 'orders', column: 'region', op: 'in', value: ['north', 'south'] },
    ];
    const wideRead = readOrders({ outputs: ['order_id', 'amount', 'status', 'region'], predicates });
    const filtered = render(wideRead, ['order_id', 'amount']);
    expect(filtered).toContain('<> \'refunded\'');
    expect(filtered).toContain('IS NULL');
    expect(filtered).toContain('IS NOT NULL');
    expect(filtered).toContain('IN [\'north\', \'south\']');
  });

  it('refuses derived and unbound group expressions', () => {
    const base = readOrders();
    const computed: PlanNode = {
      kind: 'aggregate',
      id: 'a1',
      input: base,
      groupBy: [{ alias: 'bucket', expr: '"amount" * 2' }],
      aggregates: [{ type: 'agg', alias: 'c', fn: 'count', measure: { kind: 'column', column: '*' } }],
      outputs: ['bucket', 'c'],
    };
    expect(errorOf(() => render(computed, ['bucket', 'c'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'groupExpression',
    });
    const unbound: PlanNode = { ...computed, groupBy: [{ alias: 'bucket', expr: '"missing"' }] };
    expect(() => render(unbound, ['bucket', 'c'])).toThrowError(/unbound column/);
    const unboundTrunc: PlanNode = { ...computed, groupBy: [{ alias: 'bucket', expr: 'date_trunc(\'month\', "missing")' }] };
    expect(() => render(unboundTrunc, ['bucket', 'c'])).toThrowError(/unbound column/);
    const badGrain: PlanNode = { ...computed, groupBy: [{ alias: 'bucket', expr: 'date_trunc(\'quarter\', "order_id")' }] };
    expect(errorOf(() => render(badGrain, ['bucket', 'c'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'timeGrain',
    });
  });

  it('truncates dates to day, month and year in the engine function table', () => {
    const aggregateNode = (expr: string): PlanNode => ({
      kind: 'aggregate',
      id: 'a1',
      input: readOrders(),
      groupBy: [{ alias: 'bucket', expr }],
      aggregates: [{ type: 'agg', alias: 'c', fn: 'count', measure: { kind: 'column', column: '*' } }],
      outputs: ['bucket', 'c'],
    });
    expect(render(aggregateNode('date_trunc(\'day\', "amount")'), ['bucket', 'c'])).toMatch(/WITH v_\w+_amount AS v_a1_bucket/);
    expect(render(aggregateNode('date_trunc(\'month\', "amount")'), ['bucket', 'c'])).toMatch(/left\(v_\w+_amount, 7\) \+ '-01'/);
    expect(render(aggregateNode('date_trunc(\'year\', "amount")'), ['bucket', 'c'])).toMatch(/left\(v_\w+_amount, 4\) \+ '-01-01'/);
  });

  const aggregateNode = (aggregates: readonly AggregateSpec[], input: PlanNode = readOrders()): PlanNode => ({
    kind: 'aggregate',
    id: 'a1',
    input,
    groupBy: [],
    aggregates,
    outputs: aggregates.map((spec) => spec.alias),
  });

  it('refuses aggregate shapes outside the profile in the renderer too', () => {
    const filteredSum: AggregateSpec = {
      type: 'agg',
      alias: 's',
      fn: 'sum',
      measure: { kind: 'column', column: 'amount' },
      filter: [{ table: 'orders', column: 'status', op: '=', value: 'completed' }],
    };
    expect(errorOf(() => render(aggregateNode([filteredSum]), ['s'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'filteredAggregate',
    });
    const nestedFilter: AggregateSpec = {
      type: 'agg',
      alias: 's',
      fn: 'count',
      measure: { kind: 'column', column: '*' },
      filter: [
        {
          table: 'orders',
          column: 'amount',
          op: '>',
          exists: { steps: [], predicate: { table: 'orders', column: 'amount', op: '>', value: 0 } },
        },
      ],
    };
    expect(errorOf(() => render(aggregateNode([nestedFilter]), ['s'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'filteredAggregate',
    });
    const unboundFilter: AggregateSpec = {
      type: 'agg',
      alias: 's',
      fn: 'count',
      measure: { kind: 'column', column: '*' },
      filter: [{ table: 'orders', column: 'missing', op: '>', value: 1 }],
    };
    expect(() => render(aggregateNode([unboundFilter]), ['s'])).toThrowError(/unbound column/);
    const median: AggregateSpec = { type: 'agg', alias: 'm', fn: 'median', measure: { kind: 'column', column: 'amount' } };
    expect(errorOf(() => render(aggregateNode([median]), ['m'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'medianAggregate',
    });
    const distinctStar: AggregateSpec = { type: 'agg', alias: 'd', fn: 'count_distinct', measure: { kind: 'column', column: '*' } };
    expect(errorOf(() => render(aggregateNode([distinctStar]), ['d'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'aggregation',
    });
    const unknownFn: AggregateSpec = {
      type: 'agg',
      alias: 'u',
      fn: 'stddev' as AggregateSpec extends { fn: infer F } ? F : never,
      measure: { kind: 'column', column: 'amount' },
    };
    expect(errorOf(() => render(aggregateNode([unknownFn]), ['u'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'aggregation',
    });
    const dated: AggregateSpec = {
      type: 'agg',
      alias: 'x',
      fn: 'avg',
      measure: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'order_date' },
    };
    expect(errorOf(() => render(aggregateNode([dated]), ['x'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'expression',
    });
    const sumColumn: AggregateSpec = { type: 'agg', alias: 'x', fn: 'sum', measure: { kind: 'column', column: 'amount' } };
    const missingSum: AggregateSpec = { type: 'sum', alias: 'sum', source: 'missing' };
    expect(() => render(aggregateNode([sumColumn, missingSum]), ['x', 'sum'])).toThrowError(/unbound column/);
    const missingCount: AggregateSpec = { type: 'agg', alias: 'c', fn: 'count', measure: { kind: 'column', column: 'missing' } };
    expect(() => render(aggregateNode([missingCount]), ['c'])).toThrowError(/unbound column/);
    const missingDistinct: AggregateSpec = { type: 'agg', alias: 'c', fn: 'count_distinct', measure: { kind: 'column', column: 'missing' } };
    expect(() => render(aggregateNode([missingDistinct]), ['c'])).toThrowError(/unbound column/);
  });

  it('renders count, distinct count, min, max, avg and filtered count aggregates', () => {
    const aggregates: AggregateSpec[] = [
      { type: 'agg', alias: 'c', fn: 'count', measure: { kind: 'column', column: '*' } },
      { type: 'agg', alias: 'cd', fn: 'count_distinct', measure: { kind: 'column', column: 'order_id' } },
      { type: 'agg', alias: 'mn', fn: 'min', measure: { kind: 'column', column: 'amount' } },
      { type: 'agg', alias: 'mx', fn: 'max', measure: { kind: 'column', column: 'amount' } },
      { type: 'agg', alias: 'av', fn: 'avg', measure: { kind: 'column', column: 'amount' } },
      {
        type: 'agg',
        alias: 'fc',
        fn: 'count',
        measure: { kind: 'column', column: '*' },
        filter: [
          { table: 'orders', column: 'status', op: '=', value: 'completed' },
          { table: 'orders', column: 'amount', op: '>', value: 1 },
        ],
      },
    ];
    const statement = render(
      aggregateNode(aggregates, readOrders({ outputs: ['order_id', 'amount', 'status'] })),
      aggregates.map((spec) => spec.alias),
    );
    expect(statement).toContain('count(*)');
    expect(statement).toMatch(/count\(DISTINCT v_\w+_order_id\)/);
    expect(statement).toContain('min(');
    expect(statement).toContain('max(');
    expect(statement).toContain('avg(');
    expect(statement).toContain('count(CASE WHEN');
    expect(statement).toContain(' AND ');
  });

  it('refuses windows other than the whole-partition share sum', () => {
    const windowOf = (spec: WindowSpec): PlanNode => ({
      kind: 'window',
      id: 'w1',
      input: readOrders(),
      alias: 'win',
      spec,
      outputs: ['order_id', 'amount', 'win'],
    });
    for (const spec of [
      { fn: 'sum', column: 'amount', partitionBy: ['order_id'] },
      { fn: 'sum', column: 'amount', orderBy: [{ column: 'amount' }] },
      { fn: 'sum', column: 'amount', frame: { mode: 'rows', start: 'unbounded preceding', end: 'current row' } },
      { fn: 'max', column: 'amount' },
      { fn: 'sum' },
    ] as WindowSpec[]) {
      expect(errorOf(() => render(windowOf(spec), ['order_id', 'amount', 'win'])).details).toMatchObject({
        code: 'TARGET_UNSUPPORTED_FEATURE',
        feature: 'window',
      });
    }
    expect(() => render(windowOf({ fn: 'sum', column: 'missing' }), ['order_id', 'amount', 'win'])).toThrowError(/unbound column/);
    const share = render(windowOf({ fn: 'sum', column: 'amount' }), ['order_id', 'amount', 'win']);
    expect(share).toContain('collect({');
    expect(share).toContain('UNWIND');
  });

  it('renders numeric expressions and counts a filter over an integer value', () => {
    const compute: PlanNode = {
      kind: 'compute',
      id: 'c1',
      input: readOrders(),
      alias: 'half',
      expr: { type: 'binary', op: '/', left: { type: 'number', value: 1.5 }, right: { type: 'ref', name: 'amount' } },
      outputs: ['order_id', 'amount', 'half'],
    };
    const computed = render(compute, ['order_id', 'amount', 'half']);
    expect(computed).toContain('CAST(1.5 AS DOUBLE) / CAST(');
    const arithmetic: PlanNode = {
      ...compute,
      alias: 'sum_two',
      expr: {
        type: 'binary',
        op: '+',
        left: { type: 'binary', op: '*', left: { type: 'ref', name: 'amount' }, right: { type: 'number', value: 2 } },
        right: { type: 'ref', name: 'amount' },
      },
    };
    expect(render(arithmetic, ['order_id', 'amount', 'sum_two'])).toContain('* 2) + ');
    const having: PlanNode = {
      kind: 'filter',
      id: 'f1',
      input: readOrders(),
      predicates: [{ column: 'amount', op: '!=', value: 2 }],
      outputs: ['order_id', 'amount'],
    };
    expect(render(having, ['order_id', 'amount'])).toContain('<> 2');
  });

  it('lifts the sort under a limit, flushes nested orders and renders a limit without a sort', () => {
    const limitNoSort: PlanNode = { kind: 'limit', id: 'l1', count: 3, input: readOrders(), outputs: ['order_id', 'amount'] };
    const statement = render(limitNoSort, ['order_id', 'amount']);
    expect(statement).toContain('LIMIT 3');
    expect(statement).not.toContain('ORDER BY');
    const nestedLimit: PlanNode = {
      kind: 'limit',
      id: 'l2',
      count: 1,
      input: limitNoSort,
      outputs: ['order_id', 'amount'],
    };
    expect(render(nestedLimit, ['order_id', 'amount'])).toMatch(/WITH v_\w+, v_\w+ LIMIT 3/);
    const sorted: PlanNode = {
      kind: 'sort',
      id: 's1',
      input: readOrders(),
      keys: [{ column: 'amount', direction: 'desc' }],
      outputs: ['order_id', 'amount'],
    };
    const limited: PlanNode = { kind: 'limit', id: 'l3', count: 2, input: sorted, outputs: ['order_id', 'amount'] };
    const limitedStatement = render(limited, ['order_id', 'amount']);
    expect(limitedStatement).toContain('ORDER BY `amount` DESC');
    expect(limitedStatement).toContain('LIMIT 2');
    const filtered = render(
      { kind: 'filter', id: 'f2', input: limited, predicates: [], outputs: ['order_id', 'amount'] },
      ['order_id', 'amount'],
    );
    expect(filtered).toMatch(/ORDER BY v_\w+_amount DESC SKIP 0 LIMIT 2/);
    const sortOverLimit = render(
      { kind: 'sort', id: 's2', input: limitNoSort, keys: [{ column: 'order_id', direction: 'asc' }], outputs: ['order_id', 'amount'] },
      ['order_id', 'amount'],
    );
    expect(sortOverLimit).toContain('LIMIT 3');
    expect(sortOverLimit).toContain('ORDER BY `order_id` ASC');
    const projectedOrder = render(
      { kind: 'sort', id: 's3', input: readOrders(), keys: [{ column: 'amount', direction: 'desc' }], outputs: ['order_id', 'amount'] },
      ['order_id'],
    );
    expect(projectedOrder).toMatch(/ORDER BY v_\w+_amount DESC/);
  });

  it('refuses expression forms the Cypher target cannot render', () => {
    const compute: PlanNode = {
      kind: 'compute',
      id: 'c1',
      input: readOrders(),
      alias: 'shifted',
      expr: { type: 'date_shift', name: 'order_id', amount: 1, unit: 'month' },
      outputs: ['order_id', 'amount', 'shifted'],
    };
    expect(errorOf(() => render(compute, ['order_id', 'amount', 'shifted'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'expression',
    });
    const unbound: PlanNode = { ...compute, expr: { type: 'ref', name: 'missing' } };
    expect(() => render(unbound, ['order_id', 'amount', 'shifted'])).toThrowError(/unbound column/);
  });

  it('refuses projects, filters and sorts that name a column the input does not bind', () => {
    const project: PlanNode = { kind: 'project', id: 'p1', input: readOrders(), columns: [{ alias: 'x', source: 'missing' }], outputs: ['x'] };
    expect(() => render(project, ['x'])).toThrowError(/unbound column/);
    const filter: PlanNode = {
      kind: 'filter',
      id: 'f1',
      input: readOrders(),
      predicates: [{ column: 'missing', op: '>', value: 1 }],
      outputs: ['order_id', 'amount'],
    };
    expect(() => render(filter, ['order_id', 'amount'])).toThrowError(/unbound column/);
    const sort: PlanNode = { kind: 'sort', id: 's1', input: readOrders(), keys: [{ column: 'missing', direction: 'desc' }], outputs: ['order_id', 'amount'] };
    expect(() => render(sort, ['order_id', 'amount'])).toThrowError(/unbound column/);
    const limit: PlanNode = {
      kind: 'limit',
      id: 'l1',
      count: 1,
      input: { ...sort, keys: [{ column: 'missing', direction: 'asc' }] },
      outputs: ['order_id', 'amount'],
    };
    expect(() => render(limit, ['order_id', 'amount'])).toThrowError(/unbound column/);
    const compute = {
      kind: 'compute' as const,
      id: 'c1',
      input: { ...readOrders(), columns: [{ column: 'order_id', alias: 'order_id' }], outputs: ['order_id', 'ghost'] },
      alias: 'x',
      expr: { type: 'ref' as const, name: 'order_id' },
      outputs: ['order_id', 'ghost', 'x'],
    };
    expect(() => render(compute, ['order_id', 'x'])).toThrowError(/compute input names unbound column/);
    const window = {
      kind: 'window' as const,
      id: 'w1',
      input: { ...readOrders(), columns: [{ column: 'order_id', alias: 'order_id' }], outputs: ['order_id', 'ghost'] },
      alias: 'win',
      spec: { fn: 'sum' as const, column: 'order_id' },
      outputs: ['order_id', 'ghost', 'win'],
    };
    expect(() => render(window, ['order_id', 'win'])).toThrowError(/window input names unbound column/);
  });

  it('renders an identity project, a filter without predicates and a sort with asc keys', () => {
    const identity: PlanNode = {
      kind: 'project',
      id: 'p1',
      input: readOrders(),
      columns: [
        { alias: 'order_id', source: 'order_id' },
        { alias: 'amount', source: 'amount' },
      ],
      outputs: ['order_id', 'amount'],
    };
    const statement = render(
      {
        kind: 'sort',
        id: 's1',
        input: { kind: 'filter', id: 'f1', input: identity, predicates: [], outputs: ['order_id', 'amount'] },
        keys: [{ column: 'order_id', direction: 'asc' }],
        outputs: ['order_id', 'amount'],
      },
      ['order_id', 'amount'],
    );
    expect(statement).toContain('ORDER BY `order_id` ASC');
    expect(statement).toMatch(/WITH .* AS v_\w+_order_id/);
  });

  it('refuses set operations other than union, nested set operations and mismatched arity, and renders union', () => {
    const left: PlanNode = { kind: 'read', id: 'x1', table: 'orders', predicates: [], outputs: ['order_id'] };
    const right: PlanNode = { kind: 'read', id: 'x2', table: 'orders', predicates: [], outputs: ['order_id'] };
    expect(
      errorOf(() =>
        render({ kind: 'setOp', id: 'u1', op: 'except', all: false, left, right, outputs: ['order_id'] }, ['order_id']),
      ).details,
    ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
    const wide: PlanNode = { kind: 'read', id: 'x3', table: 'orders', predicates: [], outputs: ['order_id', 'amount'] };
    expect(
      errorOf(() => render({ kind: 'setOp', id: 'u2', op: 'union', all: false, left, right: wide, outputs: ['order_id'] }, ['order_id'])).details,
    ).toMatchObject({ code: 'SET_OP_ARITY' });
    const union = render({ kind: 'setOp', id: 'u3', op: 'union', all: false, left, right, outputs: ['order_id'] }, ['order_id']);
    expect(union).toContain('UNION\n');
    expect(union).toContain('RETURN v_Ux1_x1_order_id AS `order_id`');
    const unionAll = render({ kind: 'setOp', id: 'u4', op: 'union', all: true, left, right, outputs: ['order_id'] }, ['order_id']);
    expect(unionAll).toContain('UNION ALL');
    expect(() => render({ kind: 'setOp', id: 'u5', op: 'union', all: false, left, right, outputs: ['order_id'] }, ['other'])).toThrowError(
      /does not project column/,
    );
    const mismatchedOutputs: PlanNode = {
      kind: 'setOp',
      id: 'u6',
      op: 'union',
      all: false,
      left: { ...left, outputs: ['order_id', 'amount'] },
      right: { ...right, outputs: ['order_id', 'amount'] },
      outputs: ['order_id'],
    };
    expect(() => render(mismatchedOutputs, ['order_id'])).toThrowError(/branch arity/);
    const aliasLeft: PlanNode = {
      kind: 'read',
      id: 'x4',
      table: 'orders',
      predicates: [],
      columns: [{ column: 'order_id', alias: 'oid' }],
      outputs: ['order_id'],
    };
    expect(() =>
      render({ kind: 'setOp', id: 'u7', op: 'union', all: false, left: aliasLeft, right, outputs: ['order_id'] }, ['order_id']),
    ).toThrowError(/unbound column/);
    const nested: PlanNode = {
      kind: 'setOp',
      id: 'u8',
      op: 'union',
      all: false,
      left: { kind: 'setOp', id: 'u9', op: 'union', all: false, left, right, outputs: ['order_id'] },
      right,
      outputs: ['order_id'],
    };
    expect(errorOf(() => render(nested, ['order_id'])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
    const wrapped: PlanNode = {
      kind: 'aggregate',
      id: 'a1',
      input: { kind: 'setOp', id: 'u10', op: 'union', all: false, left, right, outputs: ['order_id'] },
      groupBy: [],
      aggregates: [{ type: 'agg', alias: 'c', fn: 'count', measure: { kind: 'column', column: 'order_id' } }],
      outputs: ['c'],
    };
    expect(errorOf(() => render(wrapped, ['c'])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
    const unionAsJoinLeft: PlanNode = {
      kind: 'join',
      id: 'j1',
      left: { kind: 'setOp', id: 'u11', op: 'union', all: false, left, right, outputs: ['order_id'] },
      right: { kind: 'read', id: 'x5', table: 'orders', predicates: [], outputs: ['order_id'] },
      pairs: [{ left: 'order_id', right: 'order_id' }],
      joinType: 'inner',
      outputs: ['order_id'],
    };
    expect(errorOf(() => render(unionAsJoinLeft, ['order_id'])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
  });

  it('refuses a join pair that names an unbound column, a nested join branch and an unknown plan node', () => {
    const left: PlanNode = { kind: 'read', id: 'j1', table: 'orders', predicates: [], outputs: ['order_id'] };
    const right: PlanNode = { kind: 'read', id: 'j2', table: 'orders', predicates: [], outputs: ['order_id'] };
    const badPair: PlanNode = {
      kind: 'join',
      id: 'j3',
      left,
      right,
      pairs: [{ left: 'missing', right: 'order_id' }],
      joinType: 'inner',
      outputs: ['order_id'],
    };
    expect(() => render(badPair, ['order_id'])).toThrowError(/unbound column/);
    const badRightPair: PlanNode = {
      kind: 'join',
      id: 'j4',
      left,
      right,
      pairs: [{ left: 'order_id', right: 'missing' }],
      joinType: 'inner',
      outputs: ['order_id'],
    };
    expect(() => render(badRightPair, ['order_id'])).toThrowError(/unbound column/);
    const inner = render({ ...badPair, pairs: [{ left: 'order_id', right: 'order_id' }], outputs: ['order_id'] }, ['order_id']);
    expect(inner).toMatch(/MATCH \(r_Rj2_j2:`orders`\) WHERE r_Rj2_j2\.`order_id` = v_Lj1_j1_order_id/);
    const cross = render({ ...badPair, pairs: [], joinType: 'left', outputs: ['order_id'] }, ['order_id']);
    expect(cross).toMatch(/OPTIONAL MATCH \(r_Rj2_j2:`orders`\)/);
    const badOutput: PlanNode = { ...badPair, pairs: [{ left: 'order_id', right: 'order_id' }], outputs: ['ghost'] };
    expect(() => render(badOutput, ['ghost'])).toThrowError(/unbound column/);
    const nestedRight: PlanNode = {
      kind: 'join',
      id: 'j5',
      left,
      right: { kind: 'join', id: 'j6', left: right, right, pairs: [], joinType: 'inner', outputs: ['order_id'] },
      pairs: [],
      joinType: 'left',
      outputs: ['order_id'],
    };
    expect(errorOf(() => render(nestedRight, ['order_id'])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'join' });
    const unknown = { kind: 'bogus', id: 'z', outputs: [] } as unknown as PlanNode;
    expect(errorOf(() => render(unknown, [])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'planNode' });
  });

  it('resolves right join keys through aggregates, computes, projects, windows, filters, sorts and limits', () => {
    const left: PlanNode = { kind: 'read', id: 'l1', table: 'orders', predicates: [], outputs: ['customer_id'] };
    const customers: PlanNode = {
      kind: 'read',
      id: 'c1',
      table: 'customers',
      predicates: [],
      outputs: ['customer_id', 'segment'],
    };
    const aggregateRight: PlanNode = {
      kind: 'aggregate',
      id: 'a1',
      input: customers,
      groupBy: [{ alias: 'seg', expr: '"segment"' }],
      aggregates: [{ type: 'agg', alias: 'n', fn: 'count', measure: { kind: 'column', column: '*' } }],
      outputs: ['seg', 'n'],
    };
    const aggJoin: PlanNode = {
      kind: 'join',
      id: 'j1',
      left,
      right: aggregateRight,
      pairs: [{ left: 'customer_id', right: 'seg' }],
      joinType: 'inner',
      outputs: ['customer_id', 'seg', 'n'],
    };
    const aggregated = render(aggJoin, ['customer_id', 'seg', 'n']);
    expect(aggregated).toMatch(/MATCH \(r_Ra1_ic1_c1:`customers`\) WHERE r_Ra1_ic1_c1\.`segment` = v_Ll1_l1_customer_id/);
    expect(aggregated).toMatch(/count\(\*\) AS v_\w+_n/);
    const computedRight: PlanNode = {
      kind: 'compute',
      id: 'c2',
      input: customers,
      alias: 'upper',
      expr: { type: 'ref', name: 'segment' },
      outputs: ['customer_id', 'segment', 'upper'],
    };
    const computeJoin: PlanNode = {
      kind: 'join',
      id: 'j2',
      left,
      right: computedRight,
      pairs: [{ left: 'customer_id', right: 'segment' }],
      joinType: 'inner',
      outputs: ['customer_id', 'segment', 'upper'],
    };
    expect(render(computeJoin, ['customer_id', 'segment', 'upper'])).toMatch(/`segment` = v_Ll1_l1_customer_id/);
    const projectedRight: PlanNode = {
      kind: 'project',
      id: 'p1',
      input: customers,
      columns: [{ alias: 'seg', source: 'segment' }],
      outputs: ['seg'],
    };
    const projectJoin: PlanNode = {
      kind: 'join',
      id: 'j3',
      left,
      right: projectedRight,
      pairs: [{ left: 'customer_id', right: 'seg' }],
      joinType: 'inner',
      outputs: ['customer_id', 'seg'],
    };
    expect(render(projectJoin, ['customer_id', 'seg'])).toMatch(/`segment` = v_Ll1_l1_customer_id/);
    const windowsRight: PlanNode = {
      kind: 'window',
      id: 'w1',
      input: { kind: 'project', id: 'p2', input: customers, columns: [{ alias: 'segment', source: 'segment' }], outputs: ['segment'] },
      alias: 'win',
      spec: { fn: 'sum', column: 'segment' },
      outputs: ['segment', 'win'],
    };
    const windowJoin: PlanNode = {
      kind: 'join',
      id: 'j4',
      left,
      right: windowsRight,
      pairs: [{ left: 'customer_id', right: 'segment' }],
      joinType: 'inner',
      outputs: ['customer_id', 'segment', 'win'],
    };
    expect(render(windowJoin, ['customer_id', 'segment', 'win'])).toMatch(/`segment` = v_Ll1_l1_customer_id/);
    const filteredRight: PlanNode = {
      kind: 'filter',
      id: 'f1',
      input: customers,
      predicates: [],
      outputs: ['customer_id', 'segment'],
    };
    const filteredJoin: PlanNode = {
      kind: 'join',
      id: 'j5',
      left,
      right: { kind: 'limit', id: 'lm1', count: 5, input: { kind: 'sort', id: 's1', input: filteredRight, keys: [{ column: 'segment', direction: 'asc' }], outputs: ['customer_id', 'segment'] }, outputs: ['customer_id', 'segment'] },
      pairs: [{ left: 'customer_id', right: 'segment' }],
      joinType: 'left',
      outputs: ['customer_id', 'segment'],
    };
    expect(render(filteredJoin, ['customer_id', 'segment'])).toContain('OPTIONAL MATCH');
    const computedAliasBad: PlanNode = {
      kind: 'join',
      id: 'j6',
      left,
      right: computedRight,
      pairs: [{ left: 'customer_id', right: 'upper' }],
      joinType: 'inner',
      outputs: ['customer_id'],
    };
    expect(() => render(computedAliasBad, ['customer_id'])).toThrowError(/unbound column/);
    const derivedGroup: PlanNode = {
      kind: 'aggregate',
      id: 'a2',
      input: customers,
      groupBy: [{ alias: 'seg', expr: '"segment" || "x"' }],
      aggregates: [{ type: 'agg', alias: 'n', fn: 'count', measure: { kind: 'column', column: '*' } }],
      outputs: ['seg', 'n'],
    };
    const derivedJoin: PlanNode = {
      kind: 'join',
      id: 'j7',
      left,
      right: derivedGroup,
      pairs: [{ left: 'customer_id', right: 'seg' }],
      joinType: 'inner',
      outputs: ['customer_id', 'seg', 'n'],
    };
    expect(() => render(derivedJoin, ['customer_id', 'seg', 'n'])).toThrowError(/unbound column/);
    const windowAliasBad: PlanNode = {
      kind: 'join',
      id: 'j8',
      left,
      right: windowsRight,
      pairs: [{ left: 'customer_id', right: 'win' }],
      joinType: 'inner',
      outputs: ['customer_id'],
    };
    expect(() => render(windowAliasBad, ['customer_id'])).toThrowError(/unbound column/);
    const projectMissing: PlanNode = {
      kind: 'join',
      id: 'j9',
      left,
      right: { kind: 'project', id: 'p3', input: customers, columns: [{ alias: 'seg', source: 'segment' }], outputs: ['seg'] },
      pairs: [{ left: 'customer_id', right: 'customer_id' }],
      joinType: 'inner',
      outputs: ['customer_id'],
    };
    expect(() => render(projectMissing, ['customer_id'])).toThrowError(/unbound column/);
    const aggregateMissing: PlanNode = {
      kind: 'join',
      id: 'j10',
      left,
      right: aggregateRight,
      pairs: [{ left: 'customer_id', right: 'n' }],
      joinType: 'inner',
      outputs: ['customer_id'],
    };
    expect(() => render(aggregateMissing, ['customer_id'])).toThrowError(/unbound column/);
  });

  it('refuses a union nested under every unary node and under a join branch', () => {
    const left: PlanNode = { kind: 'read', id: 'x1', table: 'orders', predicates: [], outputs: ['order_id'] };
    const right: PlanNode = { kind: 'read', id: 'x2', table: 'orders', predicates: [], outputs: ['order_id'] };
    const union: PlanNode = { kind: 'setOp', id: 'u1', op: 'union', all: false, left, right, outputs: ['order_id'] };
    const wrapped: PlanNode[] = [
      { kind: 'project', id: 'p1', input: union, columns: [{ alias: 'order_id', source: 'order_id' }], outputs: ['order_id'] },
      { kind: 'compute', id: 'c1', input: union, alias: 'x', expr: { type: 'number', value: 1 }, outputs: ['order_id', 'x'] },
      { kind: 'window', id: 'w1', input: union, alias: 'win', spec: { fn: 'sum', column: 'order_id' }, outputs: ['order_id', 'win'] },
      { kind: 'filter', id: 'f1', input: union, predicates: [], outputs: ['order_id'] },
      { kind: 'sort', id: 's1', input: union, keys: [{ column: 'order_id', direction: 'asc' }], outputs: ['order_id'] },
      { kind: 'limit', id: 'l1', input: union, count: 1, outputs: ['order_id'] },
    ];
    for (const node of wrapped) {
      expect(errorOf(() => render(node, ['order_id'])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
    }
    const joinRightUnion: PlanNode = {
      kind: 'join',
      id: 'j1',
      left,
      right: union,
      pairs: [],
      joinType: 'left',
      outputs: ['order_id'],
    };
    expect(errorOf(() => render(joinRightUnion, ['order_id'])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
    const emptyLeft: PlanNode = { kind: 'read', id: 'x3', table: 'orders', predicates: [], columns: [], outputs: [] };
    const joinEmptyLeftUnion: PlanNode = {
      kind: 'join',
      id: 'j2',
      left: emptyLeft,
      right: union,
      pairs: [],
      joinType: 'left',
      outputs: [],
    };
    expect(errorOf(() => render(joinEmptyLeftUnion, [])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'setOp' });
    const unionRightKey: PlanNode = {
      kind: 'join',
      id: 'j3',
      left,
      right: union,
      pairs: [{ left: 'order_id', right: 'order_id' }],
      joinType: 'inner',
      outputs: ['order_id'],
    };
    expect(() => render(unionRightKey, ['order_id'])).toThrowError(/unbound column/);
  });

  it('refuses a plan that does not project the declared columns', () => {
    expect(() => render(readOrders({ outputs: ['order_id'] }), ['other'])).toThrowError(/does not project column/);
  });
});

describe('rowsToNodesEdges — materialising rows under the graph mapping', () => {
  const rowsModel: SemanticModel = {
    name: 'rows-test',
    tables: [
      {
        name: 'orders',
        key: ['order_id'],
        columns: [
          { name: 'order_id', type: 'number' },
          { name: 'customer_id', type: 'number' },
          { name: 'amount', type: 'number' },
          { name: 'order_date', type: 'date' },
          { name: 'secret', type: 'string', masked: true },
        ],
      },
      { name: 'customers', key: ['customer_id'], columns: [{ name: 'customer_id', type: 'number' }, { name: 'name', type: 'string' }] },
      { name: 'keyless', columns: [{ name: 'id', type: 'number' }] },
    ],
    relationships: [{ from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' }],
    dimensions: [],
    metrics: [],
  };
  const rowsMap: GraphMapping = deriveGraphMapping(rowsModel, { iriBase: 'https://example.test/graph/' });

  it('emits labelled nodes with readable non-null properties and typed edges', () => {
    const graph = rowsToNodesEdges(
      rowsModel,
      {
        orders: [
          { order_id: 1n, customer_id: 10, amount: 12, order_date: new Date('2026-01-04T00:00:00Z'), secret: 'hidden' },
          { order_id: 2n, customer_id: 10, amount: null, order_date: '2026-02-05T12:00:00' },
        ],
        customers: [{ customer_id: 10, name: 'ann' }],
      },
      rowsMap,
    );
    expect(graph.nodes).toEqual([
      {
        id: 'https://example.test/graph/orders/order_id=1',
        labels: ['orders'],
        props: { order_id: 1, customer_id: 10, amount: 12, order_date: '2026-01-04' },
      },
      {
        id: 'https://example.test/graph/orders/order_id=2',
        labels: ['orders'],
        props: { order_id: 2, customer_id: 10, order_date: '2026-02-05' },
      },
      { id: 'https://example.test/graph/customers/customer_id=10', labels: ['customers'], props: { customer_id: 10, name: 'ann' } },
    ]);
    expect(graph.edges).toEqual([
      {
        from: 'https://example.test/graph/orders/order_id=1',
        to: 'https://example.test/graph/customers/customer_id=10',
        type: 'ORDERS_CUSTOMERS',
      },
      {
        from: 'https://example.test/graph/orders/order_id=2',
        to: 'https://example.test/graph/customers/customer_id=10',
        type: 'ORDERS_CUSTOMERS',
      },
    ]);
    expect(rowIriOf(rowsMap, 'orders', { order_id: 1 })).toBe('https://example.test/graph/orders/order_id=1');
  });

  it('skips relationships with no edge type or an unknown table and handles empty fixtures', () => {
    expect(rowsToNodesEdges(rowsModel, {}, rowsMap)).toEqual({ nodes: [], edges: [] });
    const noRel = { ...rowsMap, relationshipOf: {} };
    const noRelGraph = rowsToNodesEdges(rowsModel, { orders: [{ order_id: 1, customer_id: 10 }], customers: [{ customer_id: 10 }] }, noRel);
    expect(noRelGraph.edges).toEqual([]);
    const ghostModel: SemanticModel = {
      ...rowsModel,
      relationships: [
        ...rowsModel.relationships,
        { from: 'ghost', to: 'orders', on: { from: 'id', to: 'order_id' }, cardinality: 'many_to_one' },
      ],
    };
    const ghost = rowsToNodesEdges(ghostModel, { orders: [{ order_id: 1 }] }, rowsMap);
    expect(ghost.nodes).toHaveLength(1);
    expect(ghost.edges).toEqual([]);
  });

  it('refuses a row in a table with no key and a column with no property mapping', () => {
    const missingKey = { ...rowsMap, keys: { ...rowsMap.keys } };
    delete (missingKey.keys as Record<string, readonly string[]>).orders;
    expect(errorOf(() => rowsToNodesEdges(rowsModel, { orders: [{ order_id: 1 }] }, missingKey)).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 'orders',
    });
    const emptyKey = { ...rowsMap, keys: { ...rowsMap.keys, orders: [] } };
    expect(errorOf(() => rowsToNodesEdges(rowsModel, { orders: [{ order_id: 1 }] }, emptyKey)).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
    });
    const missingProperty = { ...rowsMap, propertyOf: { ...rowsMap.propertyOf, orders: { order_id: 'order_id' } } };
    expect(errorOf(() => rowsToNodesEdges(rowsModel, { orders: [{ order_id: 1, amount: 2 }] }, missingProperty)).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
  });
});

describe('semantic targets CLI', () => {
  it('writes the report and exits zero when every target agrees', async () => {
    expect(await runTargetsCli()).toBe(0);
  });
});
