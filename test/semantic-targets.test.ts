import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Nl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  DEFAULT_IRI_BASE,
  assertTargetSupports,
  compileQuery,
  deriveGraphMapping,
  explainQuery,
  relationshipId,
  targetCapabilities,
} from '@agentix-e/nl2charts-core/semantic';
import type {
  GraphMapping,
  MetricQuery,
  QueryTarget,
  SemanticModel,
  TargetCapabilities,
} from '@agentix-e/nl2charts-core/semantic';
import { salesModel } from '../eval/fixtures/semantic-model.js';

function errorOf(fn: () => unknown): Nl2ChartsError {
  try {
    fn();
  } catch (error) {
    if (isNl2ChartsError(error)) return error;
    throw error;
  }
  throw new Error('expected an error');
}

const graphModel: SemanticModel = {
  name: 'graph',
  tables: [
    {
      name: 'orders',
      key: ['order_id'],
      columns: [
        { name: 'order_id', type: 'number' },
        { name: 'customer_id', type: 'number' },
        { name: 'amount', type: 'number' },
        { name: 'status', type: 'string' },
        { name: 'order_date', type: 'date' },
      ],
    },
    {
      name: 'customers',
      key: ['customer_id'],
      columns: [
        { name: 'customer_id', type: 'number' },
        { name: 'segment', type: 'string' },
        { name: 'email', type: 'string', masked: true },
      ],
    },
    {
      name: 'payments',
      key: ['payment_id'],
      columns: [
        { name: 'payment_id', type: 'number' },
        { name: 'order_id', type: 'number' },
        { name: 'amount', type: 'number' },
      ],
    },
  ],
  relationships: [
    { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
    { from: 'payments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
  ],
  dimensions: [
    { name: 'segment', table: 'customers', column: 'segment', kind: 'categorical' },
    { name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
    { name: 'quarter_dim', table: 'orders', column: 'order_date', kind: 'time', grain: 'quarter' },
    { name: 'raw_date', table: 'orders', column: 'order_date', kind: 'time' },
    { name: 'bucket', table: 'orders', kind: 'categorical', expr: 'amount * 2' },
  ],
  metrics: [
    { kind: 'simple', name: 'order_count', table: 'orders', aggregation: 'count', column: 'order_id', grain: ['order_id'], additivity: 'additive' },
    { kind: 'simple', name: 'revenue', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive' },
    {
      kind: 'simple',
      name: 'paid_amount',
      table: 'orders',
      aggregation: 'sum',
      column: 'amount',
      filter: [{ column: 'status', op: '=', value: 'paid' }],
      grain: ['order_id'],
      additivity: 'additive',
    },
    { kind: 'ratio', name: 'aov', numerator: 'revenue', denominator: 'order_count' },
    { kind: 'cumulative', name: 'ytd', input: 'revenue', orderBy: 'month', frame: 'unbounded' },
    { kind: 'derived', name: 'over_window', expr: 'ytd + revenue' },
    {
      kind: 'expression',
      name: 'days_avg',
      table: 'orders',
      aggregation: 'avg',
      expression: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'order_date' },
      grain: ['order_id'],
      additivity: 'non_additive',
    },
    {
      kind: 'conversion',
      name: 'paid_rate',
      table: 'orders',
      numerator: [{ column: 'status', op: '=', value: 'paid' }],
      denominator: [{ column: 'order_id', op: 'is not null' }],
      grain: ['order_id'],
    },
  ],
};

describe('targetCapabilities', () => {
  it('declares the SQL profile with every metric kind and feature', () => {
    const sql = targetCapabilities('sql');
    expect(sql.target).toBe('sql');
    expect(sql.metricKinds).toEqual([
      'simple',
      'expression',
      'ratio',
      'derived',
      'cumulative',
      'offset',
      'share',
      'conversion',
      'time_shift',
      'rank',
    ]);
    expect(sql.joins).toEqual({ inner: true, left: true, semi: true });
    expect(sql.filteredAggregate).toBe(true);
    expect(sql.having).toBe(true);
    expect(sql.innerGrain).toBe(true);
    expect(sql.timeGrains).toEqual(['day', 'week', 'month', 'quarter', 'year']);
    expect(sql.setOps).toEqual(['union', 'intersect', 'except']);
    expect(sql.window).toBe(true);
    expect(sql.expressions).toBe(true);
  });

  it('declares a narrowed graph profile for SPARQL and Cypher', () => {
    for (const target of ['sparql', 'cypher'] as const) {
      const profile: TargetCapabilities = targetCapabilities(target);
      expect(profile.target).toBe(target);
      expect(profile.metricKinds).toEqual(['simple', 'ratio', 'derived', 'share', 'conversion']);
      expect(profile.joins).toEqual({ inner: true, left: true, semi: true });
      expect(profile.filteredAggregate).toBe(false);
      expect(profile.having).toBe(true);
      expect(profile.innerGrain).toBe(false);
      expect(profile.timeGrains).toEqual(['day', 'month', 'year']);
      expect(profile.setOps).toEqual(['union']);
      expect(profile.window).toBe(false);
      expect(profile.expressions).toBe(false);
    }
  });

  it('refuses an unknown target instead of defaulting', () => {
    const error = errorOf(() => targetCapabilities('graphql' as QueryTarget));
    expect(error.code).toBe('NL2C_E_INVALID_INPUT');
    expect(error.details).toMatchObject({ code: 'UNKNOWN_TARGET', target: 'graphql' });
  });
});

describe('relationshipId and deriveGraphMapping', () => {
  it('names a relationship by its tables and joined columns', () => {
    expect(relationshipId(salesModel.relationships[0] as (typeof salesModel.relationships)[number])).toBe(
      'orders_customers_customer_id_customer_id',
    );
  });

  it('derives keys, classes, properties and relationship names from the model', () => {
    const mapping = deriveGraphMapping(salesModel, { iriBase: 'https://ex.org' });
    expect(mapping.iriBase).toBe('https://ex.org/');
    expect(mapping.keys).toEqual({
      orders: ['order_id'],
      customers: ['customer_id'],
      regions: ['region_name'],
    });
    expect(mapping.classOf).toEqual({ orders: 'orders', order_items: 'order_items', customers: 'customers', regions: 'regions' });
    expect(mapping.propertyOf['orders']).toEqual({
      order_id: 'order_id',
      customer_id: 'customer_id',
      order_date: 'order_date',
      region: 'region',
      channel: 'channel',
      amount: 'amount',
      tax: 'tax',
      status: 'status',
    });
    expect(mapping.propertyOf['customers']).not.toHaveProperty('email');
    expect(mapping.relationshipOf).toEqual({
      orders_customers_customer_id_customer_id: 'ORDERS_CUSTOMERS',
      order_items_orders_order_id_order_id: 'ORDER_ITEMS_ORDERS',
      customers_regions_region_region_name: 'CUSTOMERS_REGIONS',
    });
    expect(mapping.relationshipIriOf['orders_customers_customer_id_customer_id']).toBe(
      'https://ex.org/rel/orders_customers_customer_id_customer_id',
    );
  });

  it('keeps a trailing hash or slash and refuses an empty base', () => {
    expect(deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/#' }).iriBase).toBe('https://ex.org/#');
    expect(deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/base/' }).iriBase).toBe('https://ex.org/base/');
    for (const iriBase of ['', '   ']) {
      const error = errorOf(() => deriveGraphMapping(salesModel, { iriBase }));
      expect(error.details).toMatchObject({ code: 'MISSING_IRI_BASE' });
    }
    expect(DEFAULT_IRI_BASE.endsWith('/')).toBe(true);
  });

  it('applies validated overrides per class, property and relationship', () => {
    const id = 'orders_customers_customer_id_customer_id';
    const mapping = deriveGraphMapping(salesModel, {
      iriBase: 'https://ex.org/',
      classOf: { orders: 'Order' },
      propertyOf: { orders: { amount: 'totalAmount' } },
      relationshipOf: { [id]: 'PLACED_BY' },
      relationshipIriOf: { [id]: 'https://ex.org/onto/placedBy' },
    });
    expect(mapping.classOf['orders']).toBe('Order');
    expect(mapping.propertyOf['orders']?.['amount']).toBe('totalAmount');
    expect(mapping.propertyOf['orders']?.['tax']).toBe('tax');
    expect(mapping.relationshipOf[id]).toBe('PLACED_BY');
    expect(mapping.relationshipIriOf[id]).toBe('https://ex.org/onto/placedBy');

    expect(errorOf(() => deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/', classOf: { nope: 'X' } })).details).toMatchObject({
      code: 'UNKNOWN_TABLE',
    });
    expect(errorOf(() => deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/', propertyOf: { nope: { amount: 'x' } } })).details).toMatchObject({
      code: 'UNKNOWN_TABLE',
    });
    expect(
      errorOf(() => deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/', propertyOf: { orders: { nope: 'x' } } })).details,
    ).toMatchObject({ code: 'UNKNOWN_COLUMN' });
    expect(
      errorOf(() => deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/', propertyOf: { customers: { email: 'x' } } })).details,
    ).toMatchObject({ code: 'MASKED_COLUMN' });
    expect(
      errorOf(() => deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/', relationshipOf: { nope: 'X' } })).details,
    ).toMatchObject({ code: 'UNKNOWN_RELATIONSHIP' });
    expect(
      errorOf(() => deriveGraphMapping(salesModel, { iriBase: 'https://ex.org/', relationshipIriOf: { nope: 'urn:x' } })).details,
    ).toMatchObject({ code: 'UNKNOWN_RELATIONSHIP' });
  });

  it('validates an explicit table key', () => {
    const base: SemanticModel = {
      name: 'keys',
      tables: [
        { name: 't', key: ['id'], columns: [{ name: 'id', type: 'number' }, { name: 'secret', type: 'string', masked: true }] },
      ],
      relationships: [],
      dimensions: [],
      metrics: [],
    };
    expect(deriveGraphMapping(base, { iriBase: 'https://ex.org/' }).keys).toEqual({ t: ['id'] });

    const unknown: SemanticModel = { ...base, tables: [{ name: 't', key: ['missing'], columns: [{ name: 'id', type: 'number' }] }] };
    expect(errorOf(() => deriveGraphMapping(unknown, { iriBase: 'https://ex.org/' })).details).toMatchObject({ code: 'UNKNOWN_COLUMN' });

    const masked: SemanticModel = { ...base, tables: [{ name: 't', key: ['secret'], columns: [{ name: 'id', type: 'number' }, { name: 'secret', type: 'string', masked: true }] }] };
    expect(errorOf(() => deriveGraphMapping(masked, { iriBase: 'https://ex.org/' })).details).toMatchObject({ code: 'MASKED_COLUMN' });

    const empty: SemanticModel = { ...base, tables: [{ name: 't', key: [], columns: [{ name: 'id', type: 'number' }] }] };
    expect(errorOf(() => deriveGraphMapping(empty, { iriBase: 'https://ex.org/' })).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 't',
      reason: 'empty',
    });
  });

  it('derives keys from one-to-one relationships in both directions', () => {
    const model: SemanticModel = {
      name: 'one-to-one',
      tables: [
        { name: 'a', columns: [{ name: 'a_id', type: 'number' }] },
        { name: 'b', columns: [{ name: 'b_id', type: 'number' }] },
      ],
      relationships: [{ from: 'a', to: 'b', on: { from: 'a_id', to: 'b_id' }, cardinality: 'one_to_one' }],
      dimensions: [],
      metrics: [],
    };
    expect(deriveGraphMapping(model, { iriBase: 'https://ex.org/' }).keys).toEqual({ a: ['a_id'], b: ['b_id'] });
  });

  it('leaves a table keyless when only one-to-many reaches it', () => {
    const model: SemanticModel = {
      name: 'one-to-many',
      tables: [
        { name: 'a', columns: [{ name: 'id', type: 'number' }] },
        { name: 't', columns: [{ name: 'a_id', type: 'number' }] },
      ],
      relationships: [{ from: 'a', to: 't', on: { from: 'id', to: 'a_id' }, cardinality: 'one_to_many' }],
      dimensions: [],
      metrics: [],
    };
    expect(deriveGraphMapping(model, { iriBase: 'https://ex.org/' }).keys).toEqual({});
  });

  it('refuses two different relationship-derived keys for one table', () => {
    const model: SemanticModel = {
      name: 'ambiguous',
      tables: [
        { name: 'a', columns: [{ name: 'x', type: 'number' }] },
        { name: 'b', columns: [{ name: 'y', type: 'number' }] },
        { name: 't', columns: [{ name: 'x', type: 'number' }, { name: 'y', type: 'number' }] },
      ],
      relationships: [
        { from: 'a', to: 't', on: { from: 'x', to: 'x' }, cardinality: 'many_to_one' },
        { from: 'b', to: 't', on: { from: 'y', to: 'y' }, cardinality: 'many_to_one' },
      ],
      dimensions: [],
      metrics: [],
    };
    expect(errorOf(() => deriveGraphMapping(model, { iriBase: 'https://ex.org/' })).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 't',
      reason: 'ambiguous',
      candidates: ['x', 'y'],
    });
  });

  it('disambiguates colliding edge types by source column and refuses a duplicate', () => {
    const tables = [
      { name: 'orders', columns: [{ name: 'customer_id', type: 'number' }, { name: 'ship_customer_id', type: 'number' }] },
      { name: 'customers', columns: [{ name: 'id', type: 'number' }] },
    ] as const;
    const distinct: SemanticModel = {
      name: 'edges',
      tables: [...tables],
      relationships: [
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'id' }, cardinality: 'many_to_one' },
        { from: 'orders', to: 'customers', on: { from: 'ship_customer_id', to: 'id' }, cardinality: 'many_to_one' },
      ],
      dimensions: [],
      metrics: [],
    };
    expect(Object.values(deriveGraphMapping(distinct, { iriBase: 'https://ex.org/' }).relationshipOf)).toEqual([
      'ORDERS_CUSTOMERS_CUSTOMER_ID',
      'ORDERS_CUSTOMERS_SHIP_CUSTOMER_ID',
    ]);

    const duplicate: SemanticModel = {
      ...distinct,
      relationships: [
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'id' }, cardinality: 'many_to_one' },
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'id' }, cardinality: 'many_to_one' },
      ],
    };
    expect(errorOf(() => deriveGraphMapping(duplicate, { iriBase: 'https://ex.org/' })).details).toMatchObject({
      code: 'DUPLICATE_RELATIONSHIP',
    });

    const collidingLabel: SemanticModel = {
      ...distinct,
      relationships: [
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'id' }, cardinality: 'many_to_one' },
        { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'other_id' }, cardinality: 'one_to_many' },
      ],
    };
    expect(errorOf(() => deriveGraphMapping(collidingLabel, { iriBase: 'https://ex.org/' })).details).toMatchObject({
      code: 'DUPLICATE_RELATIONSHIP',
    });
  });
});

describe('assertTargetSupports', () => {
  it('accepts every SQL query, including features the graph targets refuse', () => {
    const queries: MetricQuery[] = [
      { metrics: ['revenue'], dimensions: ['segment'] },
      { metrics: ['paid_amount'] },
      { metrics: ['order_count'], metricFilters: { order_count: [{ column: 'status', op: '=', value: 'paid' }] } },
      { metrics: ['order_count'], metricGrain: { order_count: ['order_id'] } },
      { metrics: ['order_count'], dimensions: ['bucket'] },
      { metrics: ['order_count'], dimensions: ['quarter_dim'] },
      { metrics: ['ytd'], dimensions: ['month'] },
    ];
    for (const query of queries) {
      expect(() => assertTargetSupports(graphModel, query, 'sql')).not.toThrow();
    }
  });

  it('accepts an in-profile graph query, including joins and allowed grains', () => {
    for (const target of ['sparql', 'cypher'] as const) {
      expect(() => assertTargetSupports(graphModel, { metrics: ['order_count'] }, target)).not.toThrow();
      expect(() => assertTargetSupports(graphModel, { metrics: ['order_count'], dimensions: ['segment'] }, target)).not.toThrow();
      expect(() => assertTargetSupports(graphModel, { metrics: ['paid_rate'] }, target)).not.toThrow();
      expect(() => assertTargetSupports(graphModel, { metrics: ['order_count'], dimensions: ['month'] }, target)).not.toThrow();
      expect(() => assertTargetSupports(graphModel, { metrics: ['order_count'], dimensions: ['raw_date'] }, target)).not.toThrow();
      expect(() =>
        assertTargetSupports(
          graphModel,
          { metrics: ['order_count'], filters: [{ column: 'customers.segment', op: '=', value: 'smb' }] },
          target,
        ),
      ).not.toThrow();
    }
    // Round 460 narrowed the profile to what the engines can execute exactly: a correlated
    // aggregate predicate has no SPARQL 1.1 form that preserves NULL semantics, so it refuses.
    for (const target of ['sparql', 'cypher'] as const) {
      expect(
        errorOf(() =>
          assertTargetSupports(
            graphModel,
            { metrics: ['order_count'], filters: [{ kind: 'aggregate', aggregation: 'sum', column: 'payments.amount', against: 'orders.amount', op: '>', value: 0 }] },
            target,
          ),
        ).details,
      ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'aggregatePredicate' });
    }
  });

  it('refuses a metric kind outside the graph profile, including through a derived parent', () => {
    for (const target of ['sparql', 'cypher'] as const) {
      expect(errorOf(() => assertTargetSupports(graphModel, { metrics: ['ytd'], dimensions: ['month'] }, target)).details).toMatchObject({
        code: 'TARGET_UNSUPPORTED_METRIC',
        target,
        metric: 'ytd',
        kind: 'cumulative',
      });
      expect(errorOf(() => assertTargetSupports(graphModel, { metrics: ['over_window'] }, target)).details).toMatchObject({
        code: 'TARGET_UNSUPPORTED_METRIC',
        metric: 'ytd',
        kind: 'cumulative',
      });
      expect(errorOf(() => assertTargetSupports(graphModel, { metrics: ['days_avg'] }, target)).details).toMatchObject({
        code: 'TARGET_UNSUPPORTED_METRIC',
        metric: 'days_avg',
        kind: 'expression',
      });
    }
  });

  it('refuses filtered aggregates, metricFilters and inner grain overrides by name', () => {
    for (const target of ['sparql', 'cypher'] as const) {
      expect(errorOf(() => assertTargetSupports(graphModel, { metrics: ['paid_amount'] }, target)).details).toMatchObject({
        code: 'TARGET_UNSUPPORTED_FEATURE',
        target,
        feature: 'filteredAggregate',
        where: 'metric.filter',
        metric: 'paid_amount',
      });
      expect(
        errorOf(() =>
          assertTargetSupports(
            graphModel,
            { metrics: ['order_count'], metricFilters: { order_count: [{ column: 'status', op: '=', value: 'paid' }] } },
            target,
          ),
        ).details,
      ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'filteredAggregate', where: 'query.metricFilters' });
      expect(
        errorOf(() => assertTargetSupports(graphModel, { metrics: ['order_count'], metricGrain: { order_count: ['order_id'] } }, target))
          .details,
      ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'metricGrain' });
    }
  });

  it('refuses derived dimensions and unsupported time grains', () => {
    for (const target of ['sparql', 'cypher'] as const) {
      expect(
        errorOf(() => assertTargetSupports(graphModel, { metrics: ['order_count'], dimensions: ['bucket'] }, target)).details,
      ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'derivedDimension', dimension: 'bucket' });
      expect(
        errorOf(() => assertTargetSupports(graphModel, { metrics: ['order_count'], dimensions: ['quarter_dim'] }, target)).details,
      ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'timeGrain', dimension: 'quarter_dim', grain: 'quarter' });
      expect(
        errorOf(() =>
          assertTargetSupports(graphModel, { metrics: ['order_count'], dimensions: ['month'], timeGrain: { month: 'quarter' } }, target),
        ).details,
      ).toMatchObject({ code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'timeGrain', grain: 'quarter' });
    }
  });

  it('refuses a graph query whose table has no key, and accepts an explicit mapping', () => {
    const keyless: SemanticModel = {
      name: 'keyless',
      tables: [{ name: 'logs', columns: [{ name: 'id', type: 'number' }, { name: 'level', type: 'string' }] }],
      relationships: [],
      dimensions: [],
      metrics: [
        { kind: 'simple', name: 'log_count', table: 'logs', aggregation: 'count', column: 'id', grain: ['id'], additivity: 'additive' },
      ],
    };
    expect(errorOf(() => assertTargetSupports(keyless, { metrics: ['log_count'] }, 'cypher')).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      target: 'cypher',
      table: 'logs',
    });
    const emptyKey: GraphMapping = {
      iriBase: 'https://ex.org/',
      keys: { logs: [] },
      classOf: { logs: 'logs' },
      propertyOf: { logs: { id: 'id' } },
      relationshipOf: {},
      relationshipIriOf: {},
    };
    expect(errorOf(() => assertTargetSupports(keyless, { metrics: ['log_count'] }, 'sparql', { mapping: emptyKey })).details).toMatchObject({
      code: 'MISSING_GRAPH_KEY',
      table: 'logs',
    });
    const keyed: GraphMapping = { ...emptyKey, keys: { logs: ['id'] } };
    expect(() => assertTargetSupports(keyless, { metrics: ['log_count'] }, 'sparql', { mapping: keyed })).not.toThrow();
    expect(() => assertTargetSupports(keyless, { metrics: ['log_count'] }, 'cypher', { iriBase: 'https://ex.org/' })).toThrowError(
      /needs a key/,
    );
  });

  it('refuses a filter on a related keyless table', () => {
    const relatedKeyless: SemanticModel = {
      ...graphModel,
      tables: graphModel.tables.map((table) => (table.name === 'payments' ? { ...table, key: undefined } : table)),
    };
    expect(
      errorOf(() =>
        assertTargetSupports(
          relatedKeyless,
          { metrics: ['order_count'], filters: [{ column: 'payments.amount', op: '>', value: 10 }] },
          'cypher',
        ),
      ).details,
    ).toMatchObject({ code: 'MISSING_GRAPH_KEY', table: 'payments' });
  });

  it('terminates on a cyclic metric expansion and refuses an unknown target', () => {
    const cyclic: SemanticModel = {
      ...graphModel,
      metrics: [...graphModel.metrics, { kind: 'derived', name: 'loop', expr: 'loop + loop' }],
    };
    expect(() => assertTargetSupports(cyclic, { metrics: ['loop'] }, 'sparql')).not.toThrow();
    expect(errorOf(() => assertTargetSupports(graphModel, { metrics: ['order_count'] }, 'graphql' as QueryTarget)).details).toMatchObject({
      code: 'UNKNOWN_TARGET',
    });
  });
});

describe('compileQuery target shape', () => {
  const query: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };

  it('keeps the SQL target byte-identical and exposes statement and target', () => {
    const plain = compileQuery(query, salesModel);
    const explicit = compileQuery(query, salesModel, { target: 'sql' });
    const unoptimized = compileQuery(query, salesModel, { optimize: false });
    expect(plain.target).toBe('sql');
    expect(plain.statement).toBe(plain.sql);
    expect(explicit.sql).toBe(plain.sql);
    expect(explicit.statement).toBe(plain.sql);
    expect(unoptimized.sql).not.toBe('');
    expect(unoptimized.target).toBe('sql');
    expect(plain.columns).toEqual(['region', 'revenue']);
    expect(plain.optimizedPlan.kind).toBeTruthy();
    expect(explainQuery(query, salesModel).kind).toBe(plain.optimizedPlan.kind);
    expect(plain.sql).toContain('orders');
  });

  it('renders SPARQL and Cypher statements from the same plan', () => {
    const compiled = compileQuery({ metrics: ['order_count'] }, graphModel, { target: 'sparql', iriBase: 'https://ex.org/' });
    expect(compiled.target).toBe('sparql');
    expect(compiled.statement).toContain('SELECT');
    expect(compiled.statement).toContain('COUNT');
    expect(compiled.statement).toContain('https://ex.org/orders');
    expect(compiled.mapping.iriBase).toBe('https://ex.org/');
    expect(compiled.columns).toEqual(['order_count']);
    const cypher = compileQuery({ metrics: ['order_count'] }, graphModel, { target: 'cypher', iriBase: 'https://ex.org/' });
    expect(cypher.target).toBe('cypher');
    expect(cypher.statement).toContain('MATCH');
    expect(cypher.statement).toContain('count(');
    expect(cypher.columns).toEqual(['order_count']);
    const mapping = deriveGraphMapping(graphModel, { iriBase: 'https://ex.org/' });
    expect(compileQuery({ metrics: ['order_count'] }, graphModel, { target: 'cypher', mapping }).statement).toBe(cypher.statement);
  });

  it('refuses an out-of-profile graph query and an unknown target before building a plan', () => {
    expect(
      errorOf(() => compileQuery({ metrics: ['ytd'], dimensions: ['month'] }, graphModel, { target: 'sparql' })).details,
    ).toMatchObject({ code: 'TARGET_UNSUPPORTED_METRIC', metric: 'ytd' });
    expect(errorOf(() => compileQuery({ metrics: ['order_count'] }, graphModel, { target: 'graphql' as QueryTarget })).details).toMatchObject({
      code: 'UNKNOWN_TARGET',
    });
  });
});
