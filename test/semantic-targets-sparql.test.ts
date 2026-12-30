import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Nl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  compileQuery,
  deriveGraphMapping,
  escapeLiteral,
  renderSparqlPlan,
  sparqlLiteral,
} from '@agentix-e/nl2charts-core/semantic';
import type {
  AggregateSpec,
  GraphMapping,
  PlanNode,
  ResolvedPredicate,
  SemanticModel,
  WindowSpec,
} from '@agentix-e/nl2charts-core/semantic';
import { IN_PROFILE_QUESTIONS, OUT_OF_PROFILE_QUESTIONS, runSemanticTargets, targetModel } from '../eval/semantic-targets.js';
import { rowIriOf, rowsToTriples } from '@agentix-e/nl2charts-devkit';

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
  return renderSparqlPlan(node, columns, model, map);
}

const readOrders = (overrides: Partial<Extract<PlanNode, { kind: 'read' }>> = {}): Extract<PlanNode, { kind: 'read' }> => ({
  kind: 'read',
  id: 'r1',
  table: 'orders',
  predicates: [],
  outputs: ['order_id', 'amount'],
  ...overrides,
});

describe('sparqlLiteral and escaping', () => {
  it('types literals from the column type and matches N-Triples escaping', () => {
    expect(sparqlLiteral('north', 'string')).toBe('"north"');
    expect(sparqlLiteral('a"b\\c\nd\te', 'string')).toBe('"a\\"b\\\\c\\nd\\te"');
    expect(escapeLiteral('a"b')).toBe('a\\"b');
    expect(sparqlLiteral(12, 'number')).toBe(`"12"^^<${XSD_NAMESPACE}decimal>`);
    expect(sparqlLiteral(12.5, 'number')).toBe(`"12.5"^^<${XSD_NAMESPACE}decimal>`);
    expect(sparqlLiteral('3', 'number')).toBe(`"3"^^<${XSD_NAMESPACE}decimal>`);
    expect(sparqlLiteral(1e-7, 'number')).toBe(`"0.0000001"^^<${XSD_NAMESPACE}decimal>`);
    expect(sparqlLiteral('2026-01-04', 'date')).toBe(`"2026-01-04"^^<${XSD_NAMESPACE}date>`);
    expect(sparqlLiteral('2026-01-04T00:00:00.000Z', 'date')).toBe(`"2026-01-04"^^<${XSD_NAMESPACE}date>`);
    expect(sparqlLiteral(new Date('2026-02-01T00:00:00Z'), 'date')).toBe(`"2026-02-01"^^<${XSD_NAMESPACE}date>`);
    expect(sparqlLiteral(true, 'boolean')).toBe('true');
    expect(sparqlLiteral(false, 'boolean')).toBe('false');
    expect(sparqlLiteral('true', 'boolean')).toBe('true');
    expect(RDF_TYPE_IRI).toBe('http://www.w3.org/1999/02/22-rdf-syntax-ns#type');
  });

  it('refuses malformed literals by name', () => {
    expect(errorOf(() => sparqlLiteral(Number.NaN, 'number')).details).toMatchObject({ code: 'BAD_LITERAL' });
    expect(errorOf(() => sparqlLiteral('not-a-date', 'date')).details).toMatchObject({ code: 'BAD_LITERAL' });
    expect(errorOf(() => sparqlLiteral(new Date('nope'), 'date')).details).toMatchObject({ code: 'BAD_LITERAL' });
  });
});

describe('SPARQL cross-engine equivalence', () => {
  it('matches SQL on every in-profile question and refuses every out-of-profile one as declared', async () => {
    const report = await runSemanticTargets();
    const sparql = report.targets.find((entry) => entry.target === 'sparql');
    if (sparql === undefined) throw new Error('expected a sparql report');
    expect(sparql.mismatched).toEqual([]);
    expect(sparql.refusedUnexpectedly).toEqual([]);
    expect(sparql.compiled).toBe(IN_PROFILE_QUESTIONS.length);
    expect(sparql.matched).toBe(IN_PROFILE_QUESTIONS.length);
    expect(sparql.outOfProfile).toBe(OUT_OF_PROFILE_QUESTIONS.length);
    expect(report.ok).toBe(true);
    expect(sparql.questions.every((question) => question.matched && question.sqlRows === question.targetRows)).toBe(true);
  }, 120_000);

  it('renders the expected clauses for joins, semi-joins, having and limits', () => {
    const joined = compileQuery({ metrics: ['gross_sales'], dimensions: ['segment'] }, targetModel, { target: 'sparql' });
    expect(joined.statement).toContain('OPTIONAL {');
    expect(joined.statement).toContain('FILTER(?');
    expect(joined.statement).toContain('GROUP BY ?');
    const semi = compileQuery(
      { metrics: ['orders'], filters: [{ column: 'order_items.quantity', op: '>', value: 2 }] },
      targetModel,
      { target: 'sparql' },
    );
    expect(semi.statement).toContain('FILTER EXISTS {');
    expect(semi.statement).toContain('^<https://nl2charts.dev/graph/rel/order_items_orders_order_id_order_id>');
    const limited = compileQuery(
      { metrics: ['gross_sales'], dimensions: ['channel'], orderBy: [{ field: 'gross_sales', direction: 'desc' }], limit: 1 },
      targetModel,
      { target: 'sparql' },
    );
    expect(limited.statement).toContain('ORDER BY DESC(');
    expect(limited.statement).toContain('LIMIT 1');
    const share = compileQuery({ metrics: ['sales_share'], dimensions: ['region'] }, targetModel, { target: 'sparql' });
    expect(share.statement).toContain('SUM(?');
    expect(share.statement).toContain('__total');
  });

  it('refuses a keyless table and an identifier that is not a variable name', () => {
    const keyless: SemanticModel = {
      name: 'keyless',
      tables: [{ name: 'orders', columns: [{ name: 'order_id', type: 'number' }] }],
      relationships: [],
      dimensions: [],
      metrics: [{ kind: 'simple', name: 'c', table: 'orders', aggregation: 'count', column: 'order_id', grain: ['order_id'], additivity: 'additive' }],
    };
    expect(errorOf(() => compileQuery({ metrics: ['c'] }, keyless, { target: 'sparql' })).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 'orders',
    });
    const spaced: SemanticModel = {
      ...keyless,
      tables: [{ name: 'orders', key: ['order-id'], columns: [{ name: 'order-id', type: 'number' }] }],
      metrics: [{ kind: 'simple', name: 'c', table: 'orders', aggregation: 'count', column: 'order-id', grain: ['order-id'], additivity: 'additive' }],
    };
    expect(errorOf(() => compileQuery({ metrics: ['c'] }, spaced, { target: 'sparql' })).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'identifier',
      identifier: 'order-id',
    });
  });
});

describe('SPARQL renderer refusals reachable through crafted plans', () => {
  const ordersModel = targetModel;

  it('refuses an unmapped column and an in-list that is not a list', () => {
    const noProperty: GraphMapping = {
      ...mapping,
      propertyOf: { ...mapping.propertyOf, orders: { order_id: 'order_id' } },
    };
    expect(errorOf(() => render(readOrders(), ['order_id', 'amount'], ordersModel, noProperty)).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
    const badIn: ResolvedPredicate = { table: 'orders', column: 'amount', op: 'in', value: 'north' };
    expect(
      errorOf(() =>
        render(readOrders({ predicates: [badIn] }), ['order_id', 'amount']),
      ).details,
    ).toMatchObject({ code: 'BAD_PREDICATE' });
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

  it('refuses a predicate or exists on a column the read does not expose', () => {
    const predicate: ResolvedPredicate = { table: 'orders', column: 'status', op: '=', value: 'completed' };
    const read = readOrders({ predicates: [predicate], columns: [{ column: 'order_id', alias: 'order_id' }], outputs: ['order_id'] });
    expect(errorOf(() => render(read, ['order_id'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
    const exists: ResolvedPredicate = {
      table: 'orders',
      column: 'amount',
      op: '>',
      value: 1,
      exists: {
        steps: [{ fromTable: 'orders', fromColumn: 'customer_id', toTable: 'customers', toColumn: 'customer_id', relationship: { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' as const } }],
        predicate: { table: 'customers', column: 'segment', op: '=', value: 'smb' },
      },
    };
    const limitedMapping: GraphMapping = { ...mapping, propertyOf: { ...mapping.propertyOf, customers: { customer_id: 'customer_id' } } };
    const readNode = readOrders({ predicates: [exists] });
    expect(errorOf(() => render(readNode, ['order_id', 'amount'], ordersModel, limitedMapping)).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
  });

  it('lowers a read without explicit columns from its outputs', () => {
    const read: PlanNode = { kind: 'read', id: 'r1', table: 'orders', predicates: [], outputs: ['order_id', 'amount'] };
    const statement = render(read, ['order_id', 'amount']);
    expect(statement).toContain('?order_id');
    expect(statement).toContain('OPTIONAL {');
    expect(statement).toContain('a <https://nl2charts.dev/graph/orders>');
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
    const unbound: PlanNode = {
      ...computed,
      groupBy: [{ alias: 'bucket', expr: '"missing"' }],
    };
    expect(() => render(unbound, ['bucket', 'c'])).toThrowError(/unbound column/);
    const unboundTrunc: PlanNode = {
      ...computed,
      groupBy: [{ alias: 'bucket', expr: 'date_trunc(\'month\', "missing")' }],
    };
    expect(() => render(unboundTrunc, ['bucket', 'c'])).toThrowError(/unbound column/);
    const badGrain: PlanNode = {
      ...computed,
      groupBy: [{ alias: 'bucket', expr: 'date_trunc(\'quarter\', "order_id")' }],
    };
    expect(errorOf(() => render(badGrain, ['bucket', 'c'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'timeGrain',
    });
  });

  const aggregateNode = (aggregates: readonly AggregateSpec[]): PlanNode => ({
    kind: 'aggregate',
    id: 'a1',
    input: readOrders(),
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
    const unknownFn: AggregateSpec = { type: 'agg', alias: 'u', fn: 'stddev' as AggregateSpec extends { fn: infer F } ? F : never, measure: { kind: 'column', column: 'amount' } };
    expect(errorOf(() => render(aggregateNode([unknownFn]), ['u'])).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'aggregation',
    });
    const dated: AggregateSpec = { type: 'agg', alias: 'x', fn: 'avg', measure: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'order_date' } };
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

  it('renders count, distinct count, min, max and avg aggregates', () => {
    const aggregates: AggregateSpec[] = [
      { type: 'agg', alias: 'c', fn: 'count', measure: { kind: 'column', column: '*' } },
      { type: 'agg', alias: 'cd', fn: 'count_distinct', measure: { kind: 'column', column: 'order_id' } },
      { type: 'agg', alias: 'mn', fn: 'min', measure: { kind: 'column', column: 'amount' } },
      { type: 'agg', alias: 'mx', fn: 'max', measure: { kind: 'column', column: 'amount' } },
      { type: 'agg', alias: 'av', fn: 'avg', measure: { kind: 'column', column: 'amount' } },
    ];
    const statement = render(aggregateNode(aggregates), aggregates.map((spec) => spec.alias));
    expect(statement).toContain('COUNT(*)');
    expect(statement).toContain('COUNT(DISTINCT ?');
    expect(statement).toContain('MIN(');
    expect(statement).toContain('MAX(');
    expect(statement).toContain('AVG(');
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
    expect(share).toContain('SUM(?');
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
    expect(render(compute, ['order_id', 'amount', 'half'])).toContain('(1.5 / ?');
    const having: PlanNode = {
      kind: 'filter',
      id: 'f1',
      input: readOrders(),
      predicates: [{ column: 'amount', op: '!=', value: 2 }],
      outputs: ['order_id', 'amount'],
    };
    expect(render(having, ['order_id', 'amount'])).toContain('FILTER(?');
  });

  it('lifts the sort under a limit and renders a limit without a sort', () => {
    const limitNoSort: PlanNode = { kind: 'limit', id: 'l1', count: 3, input: readOrders(), outputs: ['order_id', 'amount'] };
    const statement = render(limitNoSort, ['order_id', 'amount']);
    expect(statement).toContain('LIMIT 3');
    expect(statement).not.toContain('ORDER BY');
  });

  it('refuses expression forms the SPARQL target cannot render', () => {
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
    expect(statement).toContain('ORDER BY ASC(');
  });

  it('refuses set operations other than union and a mismatched arity, and renders union', () => {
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
    expect(union).toContain('UNION');
    expect(union).toContain('DISTINCT');
    expect(union).toContain('COALESCE(');
    const unionAll = render({ kind: 'setOp', id: 'u4', op: 'union', all: true, left, right, outputs: ['order_id'] }, ['order_id']);
    expect(unionAll).not.toContain('DISTINCT');
  });

  it('refuses a join pair that names an unbound column and an unknown plan node', () => {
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
    const inner = render({ ...badPair, pairs: [{ left: 'order_id', right: 'order_id' }] }, ['order_id']);
    expect(inner).toContain('FILTER(?');
    const cross = render({ ...badPair, pairs: [], joinType: 'left' }, ['order_id']);
    expect(cross).toContain('OPTIONAL {');
    const unknown = { kind: 'bogus', id: 'z', outputs: [] } as unknown as PlanNode;
    expect(errorOf(() => render(unknown, [])).details).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'planNode' });
  });

  it('refuses a plan that does not project the declared columns', () => {
    expect(() => render(readOrders({ outputs: ['order_id'] }), ['other'])).toThrowError(/does not project column/);
  });
});

describe('rowsToTriples — materialising rows under the graph mapping', () => {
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
          { name: 'region', type: 'string' },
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

  it('emits type, readable non-null column and relationship triples while skipping masked and null columns', () => {
    const triples = rowsToTriples(
      rowsModel,
      {
        orders: [
          { order_id: 1n, customer_id: 10, amount: 12, region: 'north', secret: 'hidden' },
          { order_id: 2n, customer_id: 10, amount: null },
        ],
        customers: [{ customer_id: 10, name: 'ann' }],
      },
      rowsMap,
    );
    expect(triples).toContain(`<https://example.test/graph/orders/order_id=1> <${RDF_TYPE_IRI}> <https://example.test/graph/orders> .`);
    expect(triples).toContain(
      `<https://example.test/graph/orders/order_id=1> <https://example.test/graph/orders#amount> "12"^^<${XSD_NAMESPACE}decimal> .`,
    );
    expect(triples).toContain(`<https://example.test/graph/orders/order_id=1> <https://example.test/graph/orders#region> "north" .`);
    expect(triples.some((line) => line.includes('secret'))).toBe(false);
    expect(triples.some((line) => line.includes('order_id=2') && line.includes('#amount'))).toBe(false);
    expect(triples.some((line) => line.includes('order_id=2') && line.includes('#region'))).toBe(false);
    expect(triples).toContain(
      '<https://example.test/graph/orders/order_id=1> <https://example.test/graph/rel/orders_customers_customer_id_customer_id> <https://example.test/graph/customers/customer_id=10> .',
    );
    expect(rowIriOf(rowsMap, 'orders', { order_id: 1 })).toBe('https://example.test/graph/orders/order_id=1');
    const composite = { ...rowsMap, keys: { ...rowsMap.keys, orders: ['order_id', 'region'] } };
    expect(rowIriOf(composite, 'orders', { order_id: 'a b', region: 'c&d' })).toBe('https://example.test/graph/orders/order_id=a%20b&region=c%26d');
  });

  it('skips relationships with no edge IRI or an unknown table and handles tables without rows', () => {
    expect(rowsToTriples(rowsModel, {}, rowsMap)).toEqual([]);
    const noRel = { ...rowsMap, relationshipIriOf: {} };
    const noRelTriples = rowsToTriples(
      rowsModel,
      { orders: [{ order_id: 1, customer_id: 10 }], customers: [{ customer_id: 10 }] },
      noRel,
    );
    expect(noRelTriples.some((line) => line.includes('/rel/'))).toBe(false);
    const ghostModel: SemanticModel = {
      ...rowsModel,
      relationships: [
        ...rowsModel.relationships,
        { from: 'ghost', to: 'orders', on: { from: 'id', to: 'order_id' }, cardinality: 'many_to_one' },
      ],
    };
    expect(rowsToTriples(ghostModel, { orders: [{ order_id: 1 }] }, rowsMap)).toHaveLength(2);
  });

  it('refuses a row in a table with no key and a column with no property mapping', () => {
    const missingKey = { ...rowsMap, keys: { ...rowsMap.keys } };
    delete (missingKey.keys as Record<string, readonly string[]>).orders;
    expect(errorOf(() => rowIriOf(missingKey, 'orders', { order_id: 1 })).details).toMatchObject({ code: 'MISSING_GRAPH_KEY', table: 'orders' });
    expect(errorOf(() => rowsToTriples(rowsModel, { orders: [{ order_id: 1 }] }, missingKey)).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 'orders',
    });
    const emptyKey = { ...rowsMap, keys: { ...rowsMap.keys, orders: [] } };
    expect(errorOf(() => rowIriOf(emptyKey, 'orders', { order_id: 1 })).details).toMatchObject({ code: 'MISSING_GRAPH_KEY' });
    expect(errorOf(() => rowsToTriples(rowsModel, { orders: [{ order_id: 1 }] }, emptyKey)).details).toMatchObject({ code: 'MISSING_GRAPH_KEY' });
    const missingProperty = { ...rowsMap, propertyOf: { ...rowsMap.propertyOf, orders: { order_id: 'order_id' } } };
    expect(errorOf(() => rowsToTriples(rowsModel, { orders: [{ order_id: 1, amount: 2 }] }, missingProperty)).details).toMatchObject({
      code: 'TARGET_UNSUPPORTED_FEATURE',
      feature: 'maskedColumn',
    });
  });
});
