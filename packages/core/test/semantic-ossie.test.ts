import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { fromOssie, toOssie } from '../src/semantic/index.js';
import type { OssieDocument, OssieSemanticModel, SemanticModel } from '../src/semantic/index.js';
import { salesModel } from '../../../eval/fixtures/semantic-model.js';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isNl2ChartsError(error) ? String(error.details.code) : 'NOT_CONTRACT';
  }
};

const inner = (document: OssieDocument): OssieSemanticModel => document.semantic_model[0] as OssieSemanticModel;

const formulaOf = (document: OssieDocument, name: string): string => {
  const metric = (inner(document).metrics ?? []).find((candidate) => candidate.name === name);
  if (!metric) throw new Error(`missing metric ${name}`);
  return metric.expression.dialects[0]?.expression ?? '';
};

const cleanModel: SemanticModel = {
  ...salesModel,
  tables: salesModel.tables.map((table) =>
    table.name === 'customers' ? { ...table, columns: table.columns.filter((column) => column.masked !== true) } : table,
  ),
  dimensions: salesModel.dimensions.filter((dimension) => dimension.name !== 'email'),
  segments: [{ name: 'web', description: 'web orders', predicates: [{ column: 'orders.channel', op: '=', value: 'web' }] }],
};

const extendedModel: SemanticModel = {
  name: 'extended',
  tables: [
    {
      name: 'events',
      columns: [
        { name: 'id', type: 'number' },
        { name: 'percent', type: 'number' },
        { name: 'kind', type: 'string' },
        { name: 'at', type: 'date' },
        { name: 'secret', type: 'string', masked: true },
      ],
    },
    { name: 'accounts', columns: [{ name: 'id', type: 'number' }, { name: 'tier', type: 'string' }] },
    { name: 'notes', columns: [{ name: 'note_id', type: 'number' }] },
  ],
  relationships: [
    { from: 'accounts', to: 'events', on: { from: 'id', to: 'id' }, cardinality: 'one_to_many' },
    { from: 'accounts', to: 'notes', on: { from: 'id', to: 'note_id' }, cardinality: 'one_to_one' },
  ],
  dimensions: [
    { name: 'kind', table: 'events', column: 'kind', kind: 'categorical' },
    { name: 'day', table: 'events', column: 'at', kind: 'time', grain: 'day' },
    { name: 'hidden', table: 'events', column: 'secret', kind: 'categorical' },
  ],
  metrics: [
    { kind: 'simple', name: 'total', table: 'events', aggregation: 'sum', column: 'percent', grain: ['id'], additivity: 'additive' },
    { kind: 'simple', name: 'distinct_kinds', table: 'events', aggregation: 'count_distinct', column: 'kind', grain: ['id'], additivity: 'additive' },
    { kind: 'simple', name: 'rows', table: 'events', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' },
    {
      kind: 'simple',
      name: 'median_percent',
      table: 'events',
      aggregation: 'median',
      column: 'percent',
      grain: ['id'],
      additivity: 'additive',
      aliases: [],
    },
    { kind: 'offset', name: 'next_total', input: 'total', orderBy: 'day', offset: 2 },
    { kind: 'cumulative', name: 'rolling_total', input: 'total', orderBy: 'day', frame: 'trailing', window: 3 },
    { kind: 'conversion', name: 'empty_rate', table: 'events', numerator: [], denominator: [], grain: ['id'] },
    {
      kind: 'conversion',
      name: 'dotted_rate',
      table: 'events',
      numerator: [{ column: 'events.kind', op: 'is not null' }],
      denominator: [{ column: 'kind', op: '=', value: 'x' }],
      grain: ['id'],
    },
    { kind: 'derived', name: 'doubled', expr: 'total * 2' },
    { kind: 'derived', name: 'ratio', expr: 'total / rows' },
  ],
};

const multistageModel: SemanticModel = {
  ...cleanModel,
  name: 'multistage',
  dimensions: [
    ...cleanModel.dimensions,
    { name: 'band', table: 'orders', kind: 'categorical', expr: "case when amount >= 25 then 'high' else 'low' end" },
  ],
  metrics: [
    ...cleanModel.metrics,
    { kind: 'time_shift', name: 'shifted_revenue', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' },
    { kind: 'rank', name: 'channel_rank', input: 'revenue', partitionBy: ['region'], direction: 'desc' },
    { kind: 'rank', name: 'dense_rank_metric', input: 'revenue', partitionBy: [], direction: 'asc', fn: 'dense_rank' },
  ],
};

describe('Apache Ossie 0.1.1 export', () => {
  const schema = JSON.parse(readFileSync(new URL('./fixtures/ossie-0.1.1.schema.json', import.meta.url), 'utf8')) as object;
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

  it('serialises a document that validates against the pinned 0.1.1 schema', () => {
    expect(validate(toOssie(salesModel))).toBe(true);
    expect(validate(toOssie(extendedModel))).toBe(true);
    expect(toOssie(salesModel)).toMatchObject({ version: '0.1.1', dialects: ['ANSI_SQL'] });
  });

  it('never exports a masked column or the dimension over it', () => {
    const doc = toOssie(salesModel);
    const text = JSON.stringify(doc);
    expect(text).not.toContain('"email"');
    const stored = JSON.parse(inner(doc).custom_extensions?.[0]?.data ?? '{}') as Record<string, unknown>;
    const names = (stored['x-nl2charts-dimensions'] as { name: string }[]).map((dimension) => dimension.name);
    expect(names).not.toContain('email');
    expect(names).toContain('region');
  });

  it('drops a dimension whose table is not in the model', () => {
    const ghost: SemanticModel = {
      ...cleanModel,
      dimensions: [...cleanModel.dimensions, { name: 'ghost', table: 'missing', column: 'x', kind: 'categorical' }],
    };
    const doc = toOssie(ghost);
    const stored = JSON.parse(inner(doc).custom_extensions?.[0]?.data ?? '{}') as Record<string, unknown>;
    const names = (stored['x-nl2charts-dimensions'] as { name: string }[]).map((dimension) => dimension.name);
    expect(names).not.toContain('ghost');
  });

  it('emits standard metric fields and the nl2charts definition payload', () => {
    const doc = inner(toOssie(salesModel));
    const revenue = (doc.metrics ?? []).find((metric) => metric.name === 'revenue');
    expect(revenue?.description).toBe('completed orders only');
    expect(revenue?.ai_context).toEqual({ synonyms: ['sales'] });
    const orders = (doc.metrics ?? []).find((metric) => metric.name === 'orders');
    expect(orders?.description).toBeUndefined();
    expect(orders?.ai_context).toBeUndefined();
    const payload = JSON.parse(revenue?.custom_extensions?.[0]?.data ?? '{}') as Record<string, unknown>;
    expect(payload['x-nl2charts-schema']).toBe(1);
    expect(payload['x-nl2charts-definition']).toMatchObject({ kind: 'simple', table: 'orders', column: 'amount', additivity: 'additive' });
  });

  it('folds a one-to-many relationship onto the many side and keeps the card in the payload', () => {
    const doc = inner(toOssie(extendedModel));
    const oneToMany = (doc.relationships ?? []).find((relationship) => relationship.name === 'accounts__events');
    expect(oneToMany).toMatchObject({ from: 'events', to: 'accounts', from_columns: ['id'], to_columns: ['id'] });
    const oneToOne = (doc.relationships ?? []).find((relationship) => relationship.name === 'accounts__notes');
    expect(oneToOne).toMatchObject({ from: 'accounts', to: 'notes', from_columns: ['id'], to_columns: ['note_id'] });
  });

  it('renders ANSI SQL formulas for every metric kind', () => {
    const sales = toOssie(salesModel);
    expect(formulaOf(sales, 'revenue')).toBe(`SUM("amount") FILTER (WHERE "status" = 'completed')`);
    expect(formulaOf(sales, 'orders')).toBe('COUNT("order_id")');
    expect(formulaOf(sales, 'aov')).toBe(
      `(SUM("amount") FILTER (WHERE "status" = 'completed') / NULLIF(COUNT("order_id"), 0))`,
    );
    expect(formulaOf(sales, 'net_revenue')).toBe(
      `(SUM("amount") FILTER (WHERE "status" = 'completed') - SUM("tax") FILTER (WHERE "status" = 'completed'))`,
    );
    expect(formulaOf(sales, 'ytd_revenue')).toBe(
      `SUM(SUM("amount") FILTER (WHERE "status" = 'completed')) OVER (ORDER BY "order_date" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`,
    );
    expect(formulaOf(sales, 'paid_rate')).toBe(
      `(COUNT(*) FILTER (WHERE "status" = 'completed') / NULLIF(COUNT(*) FILTER (WHERE "order_id" IS NOT NULL), 0))`,
    );
    expect(formulaOf(sales, 'avg_order')).toBe('AVG("amount")');

    const extended = toOssie(extendedModel);
    expect(formulaOf(extended, 'distinct_kinds')).toBe('COUNT(DISTINCT "kind")');
    expect(formulaOf(extended, 'rows')).toBe('COUNT(*)');
    expect(formulaOf(extended, 'median_percent')).toBe('MEDIAN("percent")');
    expect(formulaOf(extended, 'next_total')).toBe('LEAD(SUM("percent"), 2) OVER (ORDER BY "at")');
    expect(formulaOf(extended, 'rolling_total')).toBe(
      'SUM(SUM("percent")) OVER (ORDER BY "at" ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)',
    );
    expect(formulaOf(extended, 'empty_rate')).toBe('(COUNT(*) / NULLIF(COUNT(*), 0))');
    expect(formulaOf(extended, 'dotted_rate')).toBe(
      `(COUNT(*) FILTER (WHERE "kind" IS NOT NULL) / NULLIF(COUNT(*) FILTER (WHERE "kind" = 'x'), 0))`,
    );
    expect(formulaOf(extended, 'doubled')).toBe('(SUM("percent") * 2)');
    expect(formulaOf(extended, 'ratio')).toBe('(SUM("percent") / NULLIF(COUNT(*), 0))');
  });

  it('exports derived dimensions and multi-stage metrics with readable formulas', () => {
    const doc = toOssie(multistageModel);
    expect(validate(doc)).toBe(true);
    expect(formulaOf(doc, 'shifted_revenue')).toBe('TIME_SHIFT(SUM("amount") FILTER (WHERE "status" = \'completed\'), "order_date", 1, month)');
    expect(formulaOf(doc, 'channel_rank')).toBe(
      'RANK() OVER (PARTITION BY "region" ORDER BY SUM("amount") FILTER (WHERE "status" = \'completed\') DESC)',
    );
    expect(formulaOf(doc, 'dense_rank_metric')).toBe(
      'DENSE_RANK() OVER (ORDER BY SUM("amount") FILTER (WHERE "status" = \'completed\') ASC)',
    );
    expect(fromOssie(doc)).toStrictEqual(multistageModel);
  });

  it('renders a derived dimension as a rank partition formula', () => {
    const model: SemanticModel = {
      ...multistageModel,
      metrics: [
        ...multistageModel.metrics,
        { kind: 'rank', name: 'band_rank', input: 'revenue', partitionBy: ['band'], direction: 'desc' },
      ],
    };
    const doc = toOssie(model);
    expect(formulaOf(doc, 'band_rank')).toBe(
      `RANK() OVER (PARTITION BY CASE WHEN "amount" >= 25 THEN 'high' ELSE 'low' END ORDER BY SUM("amount") FILTER (WHERE "status" = 'completed') DESC)`,
    );
  });

  it('withholds derived dimensions over masked or unparseable expressions', () => {
    const model: SemanticModel = {
      ...multistageModel,
      dimensions: [
        ...multistageModel.dimensions,
        { name: 'leak', table: 'customers', kind: 'categorical', expr: "email || 'x'" },
        { name: 'broken', table: 'orders', kind: 'categorical', expr: 'amount +' },
      ],
    };
    const stored = JSON.parse(inner(toOssie(model)).custom_extensions?.[0]?.data ?? '{}') as Record<string, unknown>;
    const names = (stored['x-nl2charts-dimensions'] as { name: string }[]).map((dimension) => dimension.name);
    expect(names).toContain('band');
    expect(names).not.toContain('leak');
    expect(names).not.toContain('broken');
  });

  it('renders expression, offset-lag, share and remote-predicate formulas', () => {
    const ticketModel: SemanticModel = {
      name: 'tickets',
      tables: [
        {
          name: 'tickets',
          columns: [
            { name: 'ticket_id', type: 'number' },
            { name: 'opened_at', type: 'date' },
            { name: 'closed_at', type: 'date' },
          ],
        },
      ],
      relationships: [],
      dimensions: [{ name: 'opened_month', table: 'tickets', column: 'opened_at', kind: 'time', grain: 'month' }],
      metrics: [
        {
          kind: 'expression',
          name: 'resolve_days',
          table: 'tickets',
          aggregation: 'avg',
          expression: { kind: 'date_diff', unit: 'day', from: 'opened_at', to: 'closed_at' },
          grain: ['ticket_id'],
          additivity: 'additive',
        },
        { kind: 'offset', name: 'prev_count', input: 'count', orderBy: 'opened_month', offset: -1 },
        { kind: 'share', name: 'count_share', input: 'count' },
        { kind: 'simple', name: 'count', table: 'tickets', aggregation: 'count', column: 'ticket_id', grain: ['ticket_id'], additivity: 'additive' },
      ],
    };
    const tickets = toOssie(ticketModel);
    expect(formulaOf(tickets, 'resolve_days')).toBe(`AVG(date_diff('day', "opened_at", "closed_at"))`);
    expect(formulaOf(tickets, 'prev_count')).toBe('LAG(COUNT("ticket_id"), 1) OVER (ORDER BY "opened_at")');
    expect(formulaOf(tickets, 'count_share')).toBe(
      '(COUNT("ticket_id") / NULLIF(SUM(COUNT("ticket_id")) OVER (), 0))',
    );

    const filterModel: SemanticModel = {
      name: 'filtered',
      tables: salesModel.tables,
      relationships: salesModel.relationships,
      dimensions: [],
      metrics: [
        {
          kind: 'simple',
          name: 'big_enterprise',
          table: 'orders',
          aggregation: 'sum',
          column: 'amount',
          filter: [{ column: 'customers.segment', op: '=', value: 'enterprise' }],
          grain: ['order_id'],
          additivity: 'additive',
        },
        {
          kind: 'simple',
          name: 'consistent',
          table: 'orders',
          aggregation: 'sum',
          column: 'amount',
          filter: [{ kind: 'aggregate', aggregation: 'sum', column: 'order_items.quantity', against: 'orders.amount', op: '>', value: 10 }],
          grain: ['order_id'],
          additivity: 'additive',
        },
      ],
    };
    const filtered = toOssie(filterModel);
    expect(formulaOf(filtered, 'big_enterprise')).toBe(
      `SUM("amount") FILTER (WHERE EXISTS (SELECT 1 FROM "customers" WHERE "customers"."customer_id" = "orders"."customer_id" AND "customers"."segment" = 'enterprise'))`,
    );
    expect(formulaOf(filtered, 'consistent')).toContain(
      `FILTER (WHERE ((SELECT sum("order_items"."quantity") FROM "order_items" WHERE "order_items"."order_id" = "orders"."order_id") - "orders"."amount") > 10)`,
    );
  });

  it('refuses cyclic or unparseable derived formulas', () => {
    const base: SemanticModel = { name: 'x', tables: [], relationships: [], dimensions: [], metrics: [] };
    const cyclic: SemanticModel = { ...base, metrics: [{ kind: 'derived', name: 'a', expr: 'a + 1' }] };
    expect(codeOf(() => toOssie(cyclic))).toBe('METRIC_CYCLE');
    const bad: SemanticModel = { ...base, metrics: [{ kind: 'derived', name: 'd', expr: '1 +' }] };
    expect(codeOf(() => toOssie(bad))).toBe('BAD_EXPRESSION');
  });
});

describe('Apache Ossie 0.1.1 import', () => {
  it('round-trips an exportable model exactly, including segments and rls', () => {
    expect(fromOssie(toOssie(cleanModel))).toStrictEqual(cleanModel);
    const withRls: SemanticModel = {
      ...cleanModel,
      tables: cleanModel.tables.map((table) =>
        table.name === 'orders' ? { ...table, rls: [{ column: 'region', op: '=' as const, value: 'north' }] } : table,
      ),
    };
    expect(fromOssie(toOssie(withRls))).toStrictEqual(withRls);
  });

  it('round-trips every relationship cardinality and metric kind', () => {
    const exported = fromOssie(toOssie(extendedModel));
    expect(exported.relationships).toEqual(extendedModel.relationships);
    expect(exported.metrics).toEqual(extendedModel.metrics);
    expect(exported.dimensions?.map((dimension) => dimension.name)).toEqual(['kind', 'day']);
    expect(exported.tables[0]?.columns.map((column) => column.name)).toEqual(['id', 'percent', 'kind', 'at']);
  });

  it('imports a foreign document without extensions by the standard fields', () => {
    const foreign: OssieSemanticModel = {
      name: 'foreign',
      datasets: [
        {
          name: 'sales',
          source: 'sales',
          fields: [
            {
              name: 'amount',
              expression: { dialects: [{ dialect: 'SNOWFLAKE', expression: 'amount' }] },
              custom_extensions: [
                { vendor_name: 'SNOWFLAKE', data: '{}' },
                { vendor_name: 'COMMON', data: 'not json' },
                { vendor_name: 'COMMON', data: '{"other":true}' },
              ],
            },
            { name: 'sale_day', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: '"sold_at"' }] }, dimension: { is_time: true } },
            { name: 'amount', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'amount' }] } },
            { name: 'region', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: '"region"' }] }, dimension: { is_time: false } },
            {
              name: 'qty',
              expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'qty' }] },
              custom_extensions: [{ vendor_name: 'COMMON', data: '{"x-nl2charts-schema":1,"x-nl2charts-type":"number"}' }],
            },
            {
              name: 'flag',
              expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'flag' }] },
              custom_extensions: [{ vendor_name: 'COMMON', data: '{"x-nl2charts-schema":1,"x-nl2charts-type":"weird"}' }],
            },
          ],
        },
      ],
      relationships: [{ name: 'sales__regions', from: 'sales', to: 'regions', from_columns: ['region'], to_columns: ['name'] }],
    };
    const imported = fromOssie({ version: '0.1.1', semantic_model: [foreign] });
    expect(imported.tables).toEqual([
      {
        name: 'sales',
        columns: [
          { name: 'amount', type: 'string' },
          { name: 'sold_at', type: 'string' },
          { name: 'region', type: 'string' },
          { name: 'qty', type: 'number' },
          { name: 'flag', type: 'string' },
        ],
      },
    ]);
    expect(imported.dimensions).toEqual([
      { name: 'sale_day', table: 'sales', column: 'sold_at', kind: 'time' },
      { name: 'region', table: 'sales', column: 'region', kind: 'categorical' },
    ]);
    expect(imported.relationships).toEqual([
      { from: 'sales', to: 'regions', on: { from: 'region', to: 'name' }, cardinality: 'many_to_one' },
    ]);
    expect(imported.metrics).toEqual([]);
  });

  it('accepts a one_to_many payload and defaults an unknown card to many_to_one', () => {
    const doc: OssieSemanticModel = {
      name: 'rel',
      datasets: [{ name: 'a', source: 'a' }, { name: 'b', source: 'b' }],
      relationships: [
        {
          name: 'a__b',
          from: 'b',
          to: 'a',
          from_columns: ['a_id'],
          to_columns: ['id'],
          custom_extensions: [{ vendor_name: 'COMMON', data: '{"x-nl2charts-schema":1,"x-nl2charts-cardinality":"one_to_many"}' }],
        },
        {
          name: 'a__b2',
          from: 'a',
          to: 'b',
          from_columns: ['id'],
          to_columns: ['a_id'],
          custom_extensions: [{ vendor_name: 'COMMON', data: '{"x-nl2charts-schema":1,"x-nl2charts-cardinality":"weird"}' }],
        },
      ],
    };
    expect(fromOssie({ version: '0.1.1', semantic_model: [doc] }).relationships).toEqual([
      { from: 'a', to: 'b', on: { from: 'id', to: 'a_id' }, cardinality: 'one_to_many' },
      { from: 'a', to: 'b', on: { from: 'id', to: 'a_id' }, cardinality: 'many_to_one' },
    ]);
  });

  it('refuses malformed documents and metrics without evaluation semantics', () => {
    const composite: OssieSemanticModel = {
      name: 'bad',
      datasets: [{ name: 't', source: 't' }],
      relationships: [{ name: 'r', from: 't', to: 't', from_columns: ['a', 'b'], to_columns: ['c'] }],
    };
    expect(codeOf(() => fromOssie({ version: '0.1.1', semantic_model: [composite] }))).toBe('BAD_OSSIE_DOCUMENT');
    const noTarget: OssieSemanticModel = {
      name: 'bad',
      datasets: [{ name: 't', source: 't' }],
      relationships: [{ name: 'r', from: 't', to: 't', from_columns: ['a'], to_columns: [] }],
    };
    expect(codeOf(() => fromOssie({ version: '0.1.1', semantic_model: [noTarget] }))).toBe('BAD_OSSIE_DOCUMENT');

    const badField: OssieSemanticModel = {
      name: 'bad',
      datasets: [{ name: 't', source: 't', fields: [{ name: 'x', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'a + b' }] } }] }],
    };
    expect(codeOf(() => fromOssie({ version: '0.1.1', semantic_model: [badField] }))).toBe('BAD_OSSIE_DOCUMENT');

    const emptyDialects: OssieSemanticModel = {
      name: 'bad',
      datasets: [{ name: 't', source: 't', fields: [{ name: 'x', expression: { dialects: [] } }] }],
    };
    expect(codeOf(() => fromOssie({ version: '0.1.1', semantic_model: [emptyDialects] }))).toBe('BAD_OSSIE_DOCUMENT');

    const foreignMetric: OssieSemanticModel = {
      name: 'bad',
      datasets: [{ name: 't', source: 't' }],
      metrics: [{ name: 'total', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'SUM(amount)' }] } }],
    };
    expect(codeOf(() => fromOssie({ version: '0.1.1', semantic_model: [foreignMetric] }))).toBe('UNSUPPORTED_OSSIE_METRIC');

    const emptyEnvelope: OssieDocument = { version: '0.1.1', semantic_model: [] };
    expect(codeOf(() => fromOssie(emptyEnvelope))).toBe('BAD_OSSIE_DOCUMENT');

    const model = inner(toOssie(cleanModel));
    const twoModels: OssieDocument = { version: '0.1.1', semantic_model: [model, model] };
    expect(codeOf(() => fromOssie(twoModels))).toBe('BAD_OSSIE_DOCUMENT');

    const newer: OssieDocument = { ...toOssie(cleanModel), version: '0.2.0' };
    expect(codeOf(() => fromOssie(newer))).toBe('BAD_OSSIE_DOCUMENT');
  });
});
