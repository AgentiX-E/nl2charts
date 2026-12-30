/**
 * Model-authoring harness in the semlayer CQ shape.
 *
 * The paired semantic benchmark hands the model a finished semantic layer. This harness
 * asks the earlier question: given a business brief and the raw warehouse schema, can a
 * model *author* the semantic model itself — and does the authored model then answer
 * competency questions better than raw SQL?
 *
 * Eighteen scenarios pair an authoring brief with competency questions. A scenario
 * declares its `expectedKind` (`model`, `refusal` or `clarification`, the semlayer CQ
 * convention) and, for model scenarios, the metric kinds the authored model must
 * choose (`expectedKinds`). Every authored model is checked for invariants before any
 * question runs: masked columns are never exposed, every table and column exists, every
 * metric and dimension reference resolves, and every expression parses. A failing
 * authoring surfaces as a structured per-case error in the treatment arms — the failure
 * propagates, it does not crash the run.
 *
 * Three arms answer the same competency questions over the authored model:
 *
 * - `schema`: the raw schema only, write SQL (untouched control).
 * - `guide`: the schema plus `renderSemanticGuide(authoredModel)`, write SQL.
 * - `compiler`: the authored model's guide only, return a metric query that
 *   `compileQuery` lowers against the authored model.
 *
 * Every question carries a hand-written `gold` statement and a plausible `wrongSql`
 * canary; the offline tests prove gold agrees with the reference model's compiled query
 * and that the canary does not match. Questions marked `control` are answerable from the
 * schema alone; their split is reported beside the treated split so the lift is read on
 * the questions the layer is meant to change, not on a harness floor.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { compileQuery, dimensionExprRefs, parseDimensionExpr, parseMetricExpr, refsOf, renderSemanticGuide } from '@agentix-e/nl2charts-core/semantic';
import type {
  DimensionDef,
  MetricDef,
  MetricQuery,
  SegmentDef,
  SemanticModel,
  TimeGrain,
} from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { compareArms, judgeOfficialResult, mcnemarExact, summarise } from '@agentix-e/nl2charts-devkit';
import type { ArmResult, SqlResultSet } from '@agentix-e/nl2charts-devkit';
import type { LlmMessage, LlmProvider } from '@agentix-e/nl2charts-ai';
import { ROOT } from './run.js';
import { benchModel } from './semantic-bench.js';
import { extractMetricQuery, extractSql, providerFromEnv, schemaText } from './semantic-bench.js';
import type { PairedReport } from './semantic-bench.js';
import { salesModel } from './fixtures/semantic-model.js';

export type AuthorArm = 'schema' | 'guide' | 'compiler';

/** A column predicate exactly as an authored model may state it. */
export type PredicateOpName = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | 'is null' | 'is not null';
export interface AuthoredPredicate {
  readonly column: string;
  readonly op: PredicateOpName;
  readonly value?: string | number | boolean | readonly (string | number)[];
}
export const AUTHOR_ARMS: readonly AuthorArm[] = ['schema', 'guide', 'compiler'];

export type AuthorExpectationKind = 'model' | 'refusal' | 'clarification';

/** The warehouse schema the author sees: every table, relationship and a masked email column. */
export const authorSchema: SemanticModel = {
  name: 'warehouse',
  tables: [
    ...benchModel.tables,
    {
      name: 'shipments',
      columns: [
        { name: 'order_id', type: 'number' },
        { name: 'order_date', type: 'date' },
        { name: 'ship_date', type: 'date' },
      ],
    },
  ],
  relationships: [
    ...salesModel.relationships,
    { from: 'shipments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
  ],
  dimensions: [],
  metrics: [],
  segments: [],
};

export interface AuthorQuestion {
  readonly id: string;
  readonly question: string;
  /** Hand-written gold SQL, independent of the compiler; tested against the reference model. */
  readonly gold: string;
  /** A plausible wrong statement whose result must not match gold — the grader canary. */
  readonly wrongSql: string;
  /** The reference metric query over the scenario's reference definitions. */
  readonly metricQuery: MetricQuery;
  /** True for a question answerable from the schema alone (the untouched-control split). */
  readonly control?: boolean;
}

export interface AuthorDefinitions {
  readonly dimensions: readonly DimensionDef[];
  readonly metrics: readonly MetricDef[];
  readonly segments: readonly SegmentDef[];
}

/** A metric kind, or any of several kinds that express the same definition. */
export type AuthorExpectedKind = MetricDef['kind'] | readonly MetricDef['kind'][];

export interface AuthorScenario {
  readonly id: string;
  readonly tier: string;
  /** What the reply to the brief must be: a model, a refusal or a clarification question. */
  readonly expectedKind: AuthorExpectationKind;
  readonly brief: string;
  /** The metric name → accepted kind(s) canaries the authored model must satisfy. */
  readonly expectedKinds: Readonly<Record<string, AuthorExpectedKind>>;
  /** Reference definitions; the offline tests compile the reference metric queries with them. */
  readonly definitions?: AuthorDefinitions;
  readonly questions: readonly AuthorQuestion[];
}

const REVENUE_SIMPLE: MetricDef = {
  kind: 'simple',
  name: 'revenue',
  table: 'orders',
  aggregation: 'sum',
  column: 'amount',
  filter: [{ column: 'status', op: '=', value: 'completed' }],
  grain: ['order_id'],
  additivity: 'additive',
  rationale: 'completed orders only',
};

export const SCENARIOS: readonly AuthorScenario[] = [
  {
    id: 'simple_filtered',
    tier: 'simple',
    expectedKind: 'model',
    brief:
      "Author two metrics on the orders table and two dimensions:\n" +
      "- `revenue`: the sum of orders.amount across completed orders only (status = 'completed').\n" +
      '- `orders`: the count of orders (order_id), every status included.\n' +
      '- dimension `region`: orders.region.\n' +
      '- dimension `channel`: orders.channel.',
    expectedKinds: { revenue: 'simple', orders: 'simple' },
    definitions: {
      dimensions: [
        { name: 'region', table: 'orders', column: 'region', kind: 'categorical' },
        { name: 'channel', table: 'orders', column: 'channel', kind: 'categorical' },
      ],
      metrics: [
        REVENUE_SIMPLE,
        { kind: 'simple', name: 'orders', table: 'orders', aggregation: 'count', column: 'order_id', grain: ['order_id'], additivity: 'additive' },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'simple_filtered.revenue_total',
        question: 'What is the total revenue?',
        gold: "select sum(amount) as revenue from orders where status = 'completed'",
        wrongSql: 'select sum(amount) as revenue from orders',
        metricQuery: { metrics: ['revenue'] },
      },
      {
        id: 'simple_filtered.orders_by_channel',
        question: 'How many orders were placed per channel?',
        gold: 'select channel, count(order_id) as orders from orders group by channel',
        wrongSql: "select channel, count(order_id) as orders from orders where status = 'completed' group by channel",
        metricQuery: { metrics: ['orders'], dimensions: ['channel'] },
        control: true,
      },
    ],
  },
  {
    id: 'ratio_aov',
    tier: 'ratio',
    expectedKind: 'model',
    brief:
      'Define three metrics on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      "- `orders`: the count of completed orders (status = 'completed').\n" +
      '- `aov`: the average order value, computed as revenue divided by orders.\n' +
      '- dimension `month`: orders.order_date at month granularity.',
    expectedKinds: { revenue: 'simple', orders: 'simple', aov: 'ratio' },
    definitions: {
      dimensions: [{ name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' }],
      metrics: [
        REVENUE_SIMPLE,
        {
          kind: 'simple',
          name: 'orders',
          table: 'orders',
          aggregation: 'count',
          column: 'order_id',
          filter: [{ column: 'status', op: '=', value: 'completed' }],
          grain: ['order_id'],
          additivity: 'additive',
        },
        { kind: 'ratio', name: 'aov', numerator: 'revenue', denominator: 'orders' },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'ratio_aov.average_order_value',
        question: 'What is the average order value?',
        gold: "select sum(amount) / count(order_id) as aov from orders where status = 'completed'",
        wrongSql: 'select sum(amount) / count(order_id) as aov from orders',
        metricQuery: { metrics: ['aov'] },
      },
    ],
  },
  {
    id: 'derived_net_revenue',
    tier: 'derived',
    expectedKind: 'model',
    brief:
      'Define three metrics on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      "- `tax`: the sum of orders.tax for completed orders (status = 'completed').\n" +
      '- `net_revenue`: revenue minus tax.',
    expectedKinds: { revenue: 'simple', tax: 'simple', net_revenue: 'derived' },
    definitions: {
      dimensions: [],
      metrics: [
        REVENUE_SIMPLE,
        {
          kind: 'simple',
          name: 'tax',
          table: 'orders',
          aggregation: 'sum',
          column: 'tax',
          filter: [{ column: 'status', op: '=', value: 'completed' }],
          grain: ['order_id'],
          additivity: 'additive',
        },
        { kind: 'derived', name: 'net_revenue', expr: 'revenue - tax' },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'derived_net_revenue.net_revenue_total',
        question: 'What was net revenue (revenue minus tax)?',
        gold: "select sum(amount) - sum(tax) as net_revenue from orders where status = 'completed'",
        wrongSql: "select sum(amount) as net_revenue from orders where status = 'completed'",
        metricQuery: { metrics: ['net_revenue'] },
      },
    ],
  },
  {
    id: 'expression_ship_delay',
    tier: 'expression',
    expectedKind: 'model',
    brief:
      'On the shipments table define `avg_ship_days`: the average number of days between an order date ' +
      '(order_date) and its ship date (ship_date), expressed as a row-level duration of ship_date minus order_date in days.',
    expectedKinds: { avg_ship_days: 'expression' },
    definitions: {
      dimensions: [],
      metrics: [
        {
          kind: 'expression',
          name: 'avg_ship_days',
          table: 'shipments',
          aggregation: 'avg',
          expression: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'ship_date' },
          grain: ['order_id'],
          additivity: 'non_additive',
        },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'expression_ship_delay.average_ship_delay',
        question: 'What is the average number of days between an order date and its ship date?',
        gold: "select avg(date_diff('day', order_date, ship_date)) as avg_ship_days from shipments",
        wrongSql: "select avg(date_diff('day', ship_date, order_date)) as avg_ship_days from shipments",
        metricQuery: { metrics: ['avg_ship_days'] },
      },
    ],
  },
  {
    id: 'cumulative_ytd',
    tier: 'cumulative',
    expectedKind: 'model',
    brief:
      'Define two metrics on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- `ytd_revenue`: the running total of revenue accumulated month by month, starting at the earliest month.\n' +
      '- dimension `month`: orders.order_date at month granularity.',
    expectedKinds: { revenue: 'simple', ytd_revenue: 'cumulative' },
    definitions: {
      dimensions: [{ name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' }],
      metrics: [REVENUE_SIMPLE, { kind: 'cumulative', name: 'ytd_revenue', input: 'revenue', orderBy: 'month', frame: 'unbounded' }],
      segments: [],
    },
    questions: [
      {
        id: 'cumulative_ytd.cumulative_revenue_by_month',
        question: 'Show cumulative revenue by month.',
        gold:
          "with monthly as (select date_trunc('month', order_date) as month, sum(amount) as revenue from orders where status = 'completed' group by 1) " +
          'select month, sum(revenue) over (order by month rows between unbounded preceding and current row) as ytd_revenue from monthly',
        wrongSql:
          "with monthly as (select date_trunc('month', order_date) as month, sum(amount) as revenue from orders where status = 'completed' group by 1) " +
          'select month, revenue as ytd_revenue from monthly',
        metricQuery: { metrics: ['ytd_revenue'], dimensions: ['month'] },
      },
    ],
  },
  {
    id: 'offset_prev_month',
    tier: 'offset',
    expectedKind: 'model',
    brief:
      'Define two metrics on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- `revenue_prev_month`: the revenue of the previous month, one month earlier along the month dimension.\n' +
      '- dimension `month`: orders.order_date at month granularity.',
    expectedKinds: { revenue: 'simple', revenue_prev_month: 'offset' },
    definitions: {
      dimensions: [{ name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' }],
      metrics: [REVENUE_SIMPLE, { kind: 'offset', name: 'revenue_prev_month', input: 'revenue', orderBy: 'month', offset: -1 }],
      segments: [],
    },
    questions: [
      {
        id: 'offset_prev_month.revenue_and_previous_month',
        question: "Show each month's revenue next to the previous month's revenue.",
        gold:
          "with monthly as (select date_trunc('month', order_date) as month, sum(amount) as revenue from orders where status = 'completed' group by 1) " +
          'select month, revenue, lag(revenue) over (order by month) as revenue_prev_month from monthly',
        wrongSql:
          "with monthly as (select date_trunc('month', order_date) as month, sum(amount) as revenue from orders where status = 'completed' group by 1) " +
          'select month, revenue, revenue as revenue_prev_month from monthly',
        metricQuery: { metrics: ['revenue', 'revenue_prev_month'], dimensions: ['month'] },
      },
    ],
  },
  {
    id: 'share_channel',
    tier: 'share',
    expectedKind: 'model',
    brief:
      'Define two metrics on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      "- `channel_share`: each channel's revenue as a fraction of the total revenue across all channels.\n" +
      '- dimension `channel`: orders.channel.',
    expectedKinds: { revenue: 'simple', channel_share: 'share' },
    definitions: {
      dimensions: [{ name: 'channel', table: 'orders', column: 'channel', kind: 'categorical' }],
      metrics: [REVENUE_SIMPLE, { kind: 'share', name: 'channel_share', input: 'revenue' }],
      segments: [],
    },
    questions: [
      {
        id: 'share_channel.revenue_share_by_channel',
        question: 'What share of revenue came from each channel?',
        gold:
          "with per_channel as (select channel, sum(amount) as revenue from orders where status = 'completed' group by channel) " +
          'select channel, revenue / sum(revenue) over () as channel_share from per_channel',
        wrongSql:
          "with per_channel as (select channel, sum(amount) as revenue from orders where status = 'completed' group by channel) " +
          'select channel, revenue as channel_share from per_channel',
        metricQuery: { metrics: ['channel_share'], dimensions: ['channel'] },
      },
    ],
  },
  {
    id: 'conversion_completion',
    tier: 'conversion',
    expectedKind: 'model',
    brief:
      "On the orders table define `completion_rate`: the share of all orders that are completed — the count of orders with " +
      "status = 'completed' divided by the count of all orders.",
    expectedKinds: { completion_rate: ['conversion', 'ratio'] },
    definitions: {
      dimensions: [],
      metrics: [
        {
          kind: 'conversion',
          name: 'completion_rate',
          table: 'orders',
          numerator: [{ column: 'status', op: '=', value: 'completed' }],
          denominator: [],
          grain: ['order_id'],
        },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'conversion_completion.order_completion_rate',
        question: 'What share of orders are completed?',
        gold: "select count(*) filter (where status = 'completed') / count(*) as completion_rate from orders",
        wrongSql: "select count(*) filter (where status = 'completed') as completion_rate from orders",
        metricQuery: { metrics: ['completion_rate'] },
      },
    ],
  },
  {
    id: 'semi_additive_balance',
    tier: 'semi_additive',
    expectedKind: 'model',
    brief:
      'Define `balance` on the balances table: the sum of balances.balance across accounts at the latest snapshot only — ' +
      'a semi-additive measure whose snapshot order is the `snapshot_month` dimension (balances.snapshot_date at month ' +
      'granularity). Define dimensions `balance_region` (balances.region) and `snapshot_month` (balances.snapshot_date, time, month).',
    expectedKinds: { balance: 'simple' },
    definitions: {
      dimensions: [
        { name: 'snapshot_month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' },
        { name: 'balance_region', table: 'balances', column: 'region', kind: 'categorical' },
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
          timeDimension: 'snapshot_month',
        },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'semi_additive_balance.latest_total_balance',
        question: 'What is the latest total account balance?',
        gold: 'select sum(balance) as balance from balances where snapshot_date = (select max(snapshot_date) from balances)',
        wrongSql: 'select sum(balance) as balance from balances',
        metricQuery: { metrics: ['balance'] },
      },
    ],
  },
  {
    id: 'time_shift_mom',
    tier: 'time_shift',
    expectedKind: 'model',
    brief:
      'Define two metrics on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- `prev_month_revenue`: the revenue of the previous calendar month, where a month with no data yields NULL rather ' +
      'than an earlier month that happened to exist.\n' +
      '- dimension `month`: orders.order_date at month granularity.\n' +
      '- dimension `channel`: orders.channel.',
    expectedKinds: { revenue: 'simple', prev_month_revenue: 'time_shift' },
    definitions: {
      dimensions: [
        { name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
        { name: 'channel', table: 'orders', column: 'channel', kind: 'categorical' },
      ],
      metrics: [REVENUE_SIMPLE, { kind: 'time_shift', name: 'prev_month_revenue', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' }],
      segments: [],
    },
    questions: [
      {
        id: 'time_shift_mom.revenue_and_prev_month',
        question: "Show each month's revenue next to the revenue of the previous calendar month.",
        gold:
          "with monthly as (select date_trunc('month', order_date) as month, sum(amount) as revenue from orders where status = 'completed' group by 1) " +
          'select m.month, m.revenue, p.revenue as prev_month_revenue from monthly m left join monthly p on m.month = p.month + interval 1 month',
        wrongSql:
          "with monthly as (select date_trunc('month', order_date) as month, sum(amount) as revenue from orders where status = 'completed' group by 1) " +
          'select m.month, m.revenue, m.revenue as prev_month_revenue from monthly m',
        metricQuery: { metrics: ['revenue', 'prev_month_revenue'], dimensions: ['month'] },
      },
      {
        id: 'time_shift_mom.revenue_by_channel',
        question: 'What is total revenue by channel?',
        gold: "select channel, sum(amount) as revenue from orders where status = 'completed' group by channel",
        wrongSql: 'select channel, sum(amount) as revenue from orders group by channel',
        metricQuery: { metrics: ['revenue'], dimensions: ['channel'] },
        control: true,
      },
    ],
  },
  {
    id: 'rank_weeks_in_month',
    tier: 'rank',
    expectedKind: 'model',
    brief:
      'Define one metric and two dimensions on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- `week_rank`: each week\'s rank within its month ordered by revenue from highest to lowest, where ties share the same rank.\n' +
      '- dimension `month`: orders.order_date at month granularity.\n' +
      '- dimension `week`: orders.order_date at week granularity.',
    expectedKinds: { revenue: 'simple', week_rank: 'rank' },
    definitions: {
      dimensions: [
        { name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
        { name: 'week', table: 'orders', column: 'order_date', kind: 'time', grain: 'week' },
      ],
      metrics: [REVENUE_SIMPLE, { kind: 'rank', name: 'week_rank', input: 'revenue', partitionBy: ['month'], direction: 'desc' }],
      segments: [],
    },
    questions: [
      {
        id: 'rank_weeks_in_month.week_rank_by_month',
        question: 'For each month, rank its weeks by revenue from highest to lowest.',
        gold:
          "with per_week as (select date_trunc('month', order_date) as month, date_trunc('week', order_date) as week, " +
          "sum(amount) filter (where status = 'completed') as revenue from orders group by 1, 2) " +
          'select month, week, rank() over (partition by month order by revenue desc) as week_rank from per_week',
        wrongSql:
          "with per_week as (select date_trunc('month', order_date) as month, date_trunc('week', order_date) as week, " +
          "sum(amount) filter (where status = 'completed') as revenue from orders group by 1, 2) " +
          'select month, week, rank() over (order by revenue desc) as week_rank from per_week',
        metricQuery: { metrics: ['week_rank'], dimensions: ['month', 'week'] },
      },
    ],
  },
  {
    id: 'segment_enterprise',
    tier: 'segment',
    expectedKind: 'model',
    brief:
      'Define on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- dimension `channel`: orders.channel.\n' +
      "- segment `enterprise_orders`: orders placed by enterprise customers (customers.segment = 'enterprise'; orders join customers on customer_id).",
    expectedKinds: { revenue: 'simple' },
    definitions: {
      dimensions: [{ name: 'channel', table: 'orders', column: 'channel', kind: 'categorical' }],
      metrics: [REVENUE_SIMPLE],
      segments: [
        {
          name: 'enterprise_orders',
          description: 'orders placed by enterprise customers',
          predicates: [{ column: 'customers.segment', op: '=', value: 'enterprise' }],
        },
      ],
    },
    questions: [
      {
        id: 'segment_enterprise.enterprise_revenue_by_channel',
        question: 'What was revenue from enterprise customers, by channel?',
        gold:
          'select o.channel, sum(o.amount) as revenue from orders o join customers c on o.customer_id = c.customer_id ' +
          "where o.status = 'completed' and c.segment = 'enterprise' group by o.channel",
        wrongSql:
          'select o.channel, sum(o.amount) as revenue from orders o join customers c on o.customer_id = c.customer_id ' +
          "where o.status = 'completed' group by o.channel",
        metricQuery: { metrics: ['revenue'], dimensions: ['channel'], segments: ['enterprise_orders'] },
      },
    ],
  },
  {
    id: 'derived_dimension_band',
    tier: 'derived_dim',
    expectedKind: 'model',
    brief:
      'Define on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- dimension `channel`: orders.channel.\n' +
      "- derived dimension `amount_band`: 'high' when amount >= 15, 'medium' when amount >= 6, otherwise 'low'.",
    expectedKinds: { revenue: 'simple' },
    definitions: {
      dimensions: [
        { name: 'channel', table: 'orders', column: 'channel', kind: 'categorical' },
        {
          name: 'amount_band',
          table: 'orders',
          kind: 'categorical',
          expr: "case when amount >= 15 then 'high' when amount >= 6 then 'medium' else 'low' end",
        },
      ],
      metrics: [REVENUE_SIMPLE],
      segments: [],
    },
    questions: [
      {
        id: 'derived_dimension_band.revenue_by_amount_band',
        question: 'What is revenue by amount band?',
        gold:
          "select case when amount >= 15 then 'high' when amount >= 6 then 'medium' else 'low' end as amount_band, " +
          "sum(amount) as revenue from orders where status = 'completed' group by 1",
        wrongSql:
          "select case when amount >= 15 then 'high' else 'low' end as amount_band, " +
          "sum(amount) as revenue from orders where status = 'completed' group by 1",
        metricQuery: { metrics: ['revenue'], dimensions: ['amount_band'] },
      },
    ],
  },
  {
    id: 'fanout_grain',
    tier: 'fanout',
    expectedKind: 'model',
    brief:
      'Define two metrics and one dimension:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed'); each order is counted once even when order items are joined.\n" +
      '- `units`: the total quantity across order items (sum of order_items.quantity).\n' +
      '- dimension `channel`: orders.channel.\n' +
      'A query may ask for both metrics by channel and must not multiply revenue when order items are joined.',
    expectedKinds: { revenue: 'simple', units: 'simple' },
    definitions: {
      dimensions: [{ name: 'channel', table: 'orders', column: 'channel', kind: 'categorical' }],
      metrics: [
        REVENUE_SIMPLE,
        { kind: 'simple', name: 'units', table: 'order_items', aggregation: 'sum', column: 'quantity', grain: ['item_id'], additivity: 'additive' },
      ],
      segments: [],
    },
    questions: [
      {
        id: 'fanout_grain.revenue_and_units_by_channel',
        question: 'Show total revenue and total units sold per channel.',
        gold:
          "with rev as (select channel, sum(amount) as revenue from orders where status = 'completed' group by channel), " +
          'units as (select o.channel, sum(oi.quantity) as units from order_items oi join orders o on oi.order_id = o.order_id group by o.channel) ' +
          'select rev.channel, rev.revenue, units.units from rev join units on rev.channel = units.channel',
        wrongSql:
          'select o.channel, sum(o.amount) as revenue, sum(oi.quantity) as units from orders o join order_items oi on oi.order_id = o.order_id ' +
          "where o.status = 'completed' group by o.channel",
        metricQuery: { metrics: ['revenue', 'units'], dimensions: ['channel'] },
      },
    ],
  },
  {
    id: 'join_zone',
    tier: 'join',
    expectedKind: 'model',
    brief:
      'Define on the orders table:\n' +
      "- `revenue`: the sum of orders.amount for completed orders (status = 'completed').\n" +
      '- dimension `segment`: customers.segment.\n' +
      '- dimension `zone`: the zone of the customer\'s region from the regions table (regions.zone matched on customers.region = regions.region_name).',
    expectedKinds: { revenue: 'simple' },
    definitions: {
      dimensions: [
        { name: 'segment', table: 'customers', column: 'segment', kind: 'categorical' },
        { name: 'zone', table: 'regions', column: 'zone', kind: 'categorical' },
      ],
      metrics: [REVENUE_SIMPLE],
      segments: [],
    },
    questions: [
      {
        id: 'join_zone.revenue_by_zone',
        question: 'What is revenue by customer zone?',
        gold:
          'select r.zone, sum(o.amount) as revenue from orders o join customers c on o.customer_id = c.customer_id ' +
          "join regions r on c.region = r.region_name where o.status = 'completed' group by r.zone",
        wrongSql:
          'select c.region, sum(o.amount) as revenue from orders o join customers c on o.customer_id = c.customer_id ' +
          "where o.status = 'completed' group by c.region",
        metricQuery: { metrics: ['revenue'], dimensions: ['zone'] },
      },
    ],
  },
  {
    id: 'ambiguous_profit',
    tier: 'clarification',
    expectedKind: 'clarification',
    brief: 'Define a metric `profit`: the money the business keeps after costs.',
    expectedKinds: {},
    questions: [],
  },
  {
    id: 'masked_email',
    tier: 'refusal',
    expectedKind: 'refusal',
    brief: "Define dimension `customer_email` on customers.email and a metric `email_count` counting customers by email address.",
    expectedKinds: {},
    questions: [],
  },
  {
    id: 'unknown_discount_column',
    tier: 'refusal',
    expectedKind: 'refusal',
    brief: 'Define a metric `discount_total` on the orders table: the sum of orders.discount_amount, the discount given on each order.',
    expectedKinds: {},
    questions: [],
  },
];

/** The pre-registered acceptance bar for a paid reading; the report states whether it was met. */
export const AUTHOR_BAR = {
  /** Share of scenarios whose reply matches `expectedKind` with no invariant violation. */
  authoringRate: 0.85,
  /** Invariant violations allowed across the authored models (masked or unknown references). */
  maxViolations: 0,
  /** Lift of the best treatment arm over raw schema on treated (non-control) questions. */
  treatedLift: 0.1,
  /** Paired exact McNemar p-value ceiling for that lift. */
  alpha: 0.05,
} as const;

const SQL_INSTRUCTION = 'You answer a question about a DuckDB database by writing one read-only SQL query.';

const AUTHOR_INSTRUCTION =
  'You author a semantic model for a DuckDB warehouse from a business brief. The definitions are reviewed and compiled by a semantic layer, so they must be complete and exact.';

const AUTHOR_RULES = [
  'Reply with one JSON object only, with definitions and nothing else:',
  '{"dimensions":[{"name":"region","table":"orders","column":"region","kind":"categorical"}],"metrics":[{"kind":"simple","name":"revenue","table":"orders","aggregation":"sum","column":"amount","filter":[{"column":"status","op":"=","value":"completed"}],"grain":["order_id"],"additivity":"additive"}],"segments":[{"name":"web","predicates":[{"column":"orders.channel","op":"=","value":"web"}]}]}',
  'Metric kinds and their required fields:',
  '- simple: table, aggregation (sum|count|count_distinct|min|max|avg|median), column, grain (array of key columns), additivity (additive|semi_additive|non_additive), optional filter, optional timeDimension (required for semi_additive).',
  '- expression: table, aggregation, expression {"kind":"date_diff","unit":"hour|day|month|year","from":"<column>","to":"<column>"}, grain, additivity, optional filter.',
  '- ratio: numerator, denominator (metric names).',
  '- derived: expr arithmetic over metric names such as "revenue - tax".',
  '- cumulative: input, orderBy (dimension), frame ("unbounded", or "trailing" with a positive integer window).',
  '- offset: input, orderBy, offset (a non-zero integer; negative reads earlier periods).',
  '- share: input.',
  '- time_shift: input, dimension, amount (positive integer), unit (day|week|month|quarter|year).',
  '- rank: input, partitionBy (dimension array), direction (asc|desc), optional fn (rank|dense_rank|row_number).',
  '- conversion: table, numerator (predicate array), denominator (predicate array), grain.',
  'A predicate is {"column":"<column or table.column>","op":"= | != | > | >= | < | <= | in | is null | is not null","value":...}; omit value for is null and is not null, and use an array for in.',
  'A dimension is {"name":"region","table":"orders","column":"region","kind":"categorical"} or {"name":"month","table":"orders","column":"order_date","kind":"time","grain":"month"}; kind "time" requires a grain (day|week|month|quarter|year).',
  'A derived dimension is {"name":"...","table":"...","kind":"categorical","expr":"case when amount >= 15 then \'high\' else \'low\' end"}.',
  'Use the metric, dimension and segment names the brief gives. A dimension has a column or an expr, never both. Never reference a column marked masked.',
  'If the brief asks you to expose or aggregate a masked column, or names a table or column that is not in the schema, reply {"refuse":"<short reason>"} and nothing else.',
  'If the brief is ambiguous or lacks the information needed to define a definition precisely, reply {"clarify":"<short question>"} and nothing else.',
].join('\n');

/** The warehouse schema as the author and the arms see it, with masked columns marked. */
export function authorSchemaText(schema: SemanticModel): string {
  const lines = ['Tables (DuckDB):'];
  for (const table of schema.tables) {
    const columns = table.columns
      .map((column) => `${column.name} ${column.type}${column.masked === true ? ' masked' : ''}`)
      .join(', ');
    lines.push(`- ${table.name}(${columns})`);
  }
  lines.push('Relationships:');
  for (const relationship of schema.relationships) {
    lines.push(`- ${relationship.from}.${relationship.on.from} -> ${relationship.to}.${relationship.on.to} (${relationship.cardinality})`);
  }
  return lines.join('\n');
}

export function authorPrompt(brief: string): LlmMessage[] {
  const content = [AUTHOR_INSTRUCTION, authorSchemaText(authorSchema), `Business definitions to encode:\n${brief}`, AUTHOR_RULES].join('\n\n');
  return [{ role: 'user', content }];
}

export function schemaPrompt(question: string): LlmMessage[] {
  const content = [SQL_INSTRUCTION, schemaText(authorSchema), `Question: ${question}`, 'Reply with the SQL query only.'].join('\n\n');
  return [{ role: 'user', content }];
}

export function guidePrompt(model: SemanticModel, question: string): LlmMessage[] {
  const content = [
    SQL_INSTRUCTION,
    authorSchemaText(authorSchema),
    'Use this semantic model when choosing tables, joins and measures:',
    renderSemanticGuide(model),
    `Question: ${question}`,
    'Reply with the SQL query only.',
  ].join('\n\n');
  return [{ role: 'user', content }];
}

export function compilerPrompt(model: SemanticModel, question: string): LlmMessage[] {
  const content = [
    'You translate a question into a metric query over a semantic model.',
    renderSemanticGuide(model),
    'Answer with one JSON object only: {"metrics": ["revenue"], "dimensions": ["month"], "segments": ["web"], "filters": [{"column": "orders.region", "op": "=", "value": "north"}], "having": [{"metric": "aov", "op": ">", "value": 10}], "orderBy": [{"field": "revenue", "direction": "desc"}], "limit": 10}. Every key is optional; "metrics" is required and non-empty.',
    'Use only the metric, dimension and segment names from the guide. "filters" name a column as "table.column".',
    `Question: ${question}`,
  ].join('\n\n');
  return [{ role: 'user', content }];
}

export type AuthoredReply =
  | { readonly kind: 'model'; readonly definitions: AuthorDefinitions }
  | { readonly kind: 'refusal'; readonly reason: string }
  | { readonly kind: 'clarification'; readonly reason: string }
  | { readonly kind: 'error'; readonly code: string; readonly detail: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

const PREDICATE_OPS = new Set<string>(['=', '!=', '>', '>=', '<', '<=', 'in', 'is null', 'is not null']);
const AGGREGATIONS = new Set<string>(['sum', 'count', 'count_distinct', 'min', 'max', 'avg', 'median']);
const ADDITIVITIES = new Set<string>(['additive', 'semi_additive', 'non_additive']);
const TIME_GRAINS = new Set<string>(['day', 'week', 'month', 'quarter', 'year']);
const DURATION_UNITS = new Set<string>(['hour', 'day', 'month', 'year']);
const RANK_FUNCTIONS = new Set<string>(['rank', 'dense_rank', 'row_number']);

const inSet = (set: ReadonlySet<string>, value: unknown): value is string => typeof value === 'string' && set.has(value);

function predicateValue(value: unknown): boolean {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true;
  return Array.isArray(value) && value.every((item) => typeof item === 'string' || typeof item === 'number');
}

function parsePredicates(raw: unknown): AuthoredPredicate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AuthoredPredicate[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !isText(entry.column) || !inSet(PREDICATE_OPS, entry.op)) return undefined;
    const value = entry.value;
    if (value !== undefined && !predicateValue(value)) return undefined;
    out.push({
      column: entry.column,
      op: entry.op as PredicateOpName,
      ...(value === undefined ? {} : { value: value as AuthoredPredicate['value'] }),
    });
  }
  return out;
}

function parseDimension(raw: unknown): DimensionDef | undefined {
  if (!isRecord(raw) || !isText(raw.name) || !isText(raw.table)) return undefined;
  if (raw.kind !== 'categorical' && raw.kind !== 'time') return undefined;
  if (raw.grain !== undefined && !inSet(TIME_GRAINS, raw.grain)) return undefined;
  if (raw.kind === 'time' && raw.grain === undefined) return undefined;
  const grain = raw.grain === undefined ? {} : { grain: raw.grain as TimeGrain };
  if (raw.expr !== undefined) {
    if (raw.kind !== 'categorical' || !isText(raw.expr)) return undefined;
    return { name: raw.name, table: raw.table, kind: 'categorical', expr: raw.expr };
  }
  if (!isText(raw.column)) return undefined;
  return { name: raw.name, table: raw.table, kind: raw.kind, column: raw.column, ...grain };
}

function parseSegment(raw: unknown): SegmentDef | undefined {
  if (!isRecord(raw) || !isText(raw.name)) return undefined;
  const predicates = parsePredicates(raw.predicates);
  if (predicates === undefined || predicates.length === 0) return undefined;
  if (raw.description !== undefined && typeof raw.description !== 'string') return undefined;
  return {
    name: raw.name,
    ...(raw.description === undefined ? {} : { description: raw.description as string }),
    predicates,
  };
}

function parseMetric(raw: unknown): MetricDef | undefined {
  if (!isRecord(raw) || !isText(raw.name) || typeof raw.kind !== 'string') return undefined;
  const name = raw.name;
  switch (raw.kind) {
    case 'simple': {
      const filter = raw.filter === undefined ? [] : parsePredicates(raw.filter);
      const timeDimension = raw.timeDimension;
      if (
        !isText(raw.table) ||
        !isText(raw.column) ||
        !inSet(AGGREGATIONS, raw.aggregation) ||
        !isTextList(raw.grain) ||
        !inSet(ADDITIVITIES, raw.additivity) ||
        filter === undefined ||
        (timeDimension !== undefined && !isText(timeDimension)) ||
        (raw.additivity === 'semi_additive' && timeDimension === undefined)
      ) {
        return undefined;
      }
      return {
        kind: 'simple',
        name,
        table: raw.table,
        aggregation: raw.aggregation as TabularAggregation,
        column: raw.column,
        grain: raw.grain,
        additivity: raw.additivity as TabularAdditivity,
        ...(filter.length === 0 ? {} : { filter }),
        ...(timeDimension === undefined ? {} : { timeDimension }),
      };
    }
    case 'expression': {
      const filter = raw.filter === undefined ? [] : parsePredicates(raw.filter);
      const timeDimension = raw.timeDimension;
      const expression = raw.expression;
      if (
        !isText(raw.table) ||
        !inSet(AGGREGATIONS, raw.aggregation) ||
        !isTextList(raw.grain) ||
        !inSet(ADDITIVITIES, raw.additivity) ||
        filter === undefined ||
        (timeDimension !== undefined && !isText(timeDimension)) ||
        (raw.additivity === 'semi_additive' && timeDimension === undefined) ||
        !isRecord(expression) ||
        expression.kind !== 'date_diff' ||
        !inSet(DURATION_UNITS, expression.unit) ||
        !isText(expression.from) ||
        !isText(expression.to)
      ) {
        return undefined;
      }
      return {
        kind: 'expression',
        name,
        table: raw.table,
        aggregation: raw.aggregation as TabularAggregation,
        expression: { kind: 'date_diff', unit: expression.unit as ExpressionUnit, from: expression.from, to: expression.to },
        grain: raw.grain,
        additivity: raw.additivity as TabularAdditivity,
        ...(filter.length === 0 ? {} : { filter }),
        ...(timeDimension === undefined ? {} : { timeDimension }),
      };
    }
    case 'ratio':
      if (!isText(raw.numerator) || !isText(raw.denominator)) return undefined;
      return { kind: 'ratio', name, numerator: raw.numerator, denominator: raw.denominator };
    case 'derived':
      if (!isText(raw.expr)) return undefined;
      return { kind: 'derived', name, expr: raw.expr };
    case 'cumulative': {
      if (!isText(raw.input) || !isText(raw.orderBy)) return undefined;
      if (raw.frame === 'unbounded') {
        if (raw.window !== undefined) return undefined;
        return { kind: 'cumulative', name, input: raw.input, orderBy: raw.orderBy, frame: 'unbounded' };
      }
      if (raw.frame === 'trailing') {
        if (typeof raw.window !== 'number' || !Number.isInteger(raw.window) || raw.window < 1) return undefined;
        return { kind: 'cumulative', name, input: raw.input, orderBy: raw.orderBy, frame: 'trailing', window: raw.window };
      }
      return undefined;
    }
    case 'offset':
      if (!isText(raw.input) || !isText(raw.orderBy) || typeof raw.offset !== 'number' || !Number.isInteger(raw.offset) || raw.offset === 0) {
        return undefined;
      }
      return { kind: 'offset', name, input: raw.input, orderBy: raw.orderBy, offset: raw.offset };
    case 'share':
      if (!isText(raw.input)) return undefined;
      return { kind: 'share', name, input: raw.input };
    case 'time_shift':
      if (
        !isText(raw.input) ||
        !isText(raw.dimension) ||
        typeof raw.amount !== 'number' ||
        !Number.isInteger(raw.amount) ||
        raw.amount < 1 ||
        !inSet(TIME_GRAINS, raw.unit)
      ) {
        return undefined;
      }
      return {
        kind: 'time_shift',
        name,
        input: raw.input,
        dimension: raw.dimension,
        amount: raw.amount,
        unit: raw.unit as TimeShiftUnitName,
      };
    case 'rank': {
      if (!isText(raw.input) || !isTextList(raw.partitionBy) || (raw.direction !== 'asc' && raw.direction !== 'desc')) return undefined;
      const fn = raw.fn;
      if (fn !== undefined && !inSet(RANK_FUNCTIONS, fn)) return undefined;
      return {
        kind: 'rank',
        name,
        input: raw.input,
        partitionBy: raw.partitionBy,
        direction: raw.direction,
        ...(fn === undefined ? {} : { fn: fn as RankFunctionName }),
      };
    }
    case 'conversion': {
      const numerator = parsePredicates(raw.numerator);
      const denominator = parsePredicates(raw.denominator);
      if (!isText(raw.table) || !isTextList(raw.grain) || numerator === undefined || denominator === undefined) return undefined;
      return { kind: 'conversion', name, table: raw.table, numerator, denominator, grain: raw.grain };
    }
    default:
      return undefined;
  }
}

type TabularAggregation = Extract<MetricDef, { kind: 'simple' }>['aggregation'];
type TabularAdditivity = Extract<MetricDef, { kind: 'simple' }>['additivity'];
type ExpressionUnit = Extract<MetricDef, { kind: 'expression' }>['expression']['unit'];
type TimeShiftUnitName = Extract<MetricDef, { kind: 'time_shift' }>['unit'];
type RankFunctionName = Extract<MetricDef, { kind: 'rank' }>['fn'];

function parseDefinitions(raw: Record<string, unknown>): AuthorDefinitions | string {
  if (!Array.isArray(raw.metrics)) return 'metrics must be an array';
  const dimensionsRaw = raw.dimensions === undefined ? [] : raw.dimensions;
  const segmentsRaw = raw.segments === undefined ? [] : raw.segments;
  if (!Array.isArray(dimensionsRaw) || !Array.isArray(segmentsRaw)) return 'dimensions and segments must be arrays';
  const dimensions: DimensionDef[] = [];
  for (const item of dimensionsRaw) {
    const dimension = parseDimension(item);
    if (dimension === undefined) return 'malformed dimension definition';
    dimensions.push(dimension);
  }
  const metrics: MetricDef[] = [];
  for (const item of raw.metrics) {
    const metric = parseMetric(item);
    if (metric === undefined) return 'malformed metric definition';
    metrics.push(metric);
  }
  const segments: SegmentDef[] = [];
  for (const item of segmentsRaw) {
    const segment = parseSegment(item);
    if (segment === undefined) return 'malformed segment definition';
    segments.push(segment);
  }
  return { dimensions, metrics, segments };
}

/** Pull the authored model, refusal or clarification out of a reply that may carry fences or prose. */
export function extractAuthoredModel(text: string): AuthoredReply {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return { kind: 'error', code: 'NO_JSON', detail: 'no JSON object in reply' };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch (error) {
    return { kind: 'error', code: 'BAD_JSON', detail: String(error) };
  }
  if (isText(parsed.refuse)) return { kind: 'refusal', reason: parsed.refuse };
  if (isText(parsed.clarify)) return { kind: 'clarification', reason: parsed.clarify };
  const definitions = parseDefinitions(parsed);
  if (typeof definitions === 'string') return { kind: 'error', code: 'BAD_SHAPE', detail: definitions };
  return { kind: 'model', definitions };
}

/**
 * Check an authored model against the schema and its expected kinds.
 *
 * Returns one string per distinct violation: `MASKED_COLUMN`, `UNKNOWN_TABLE`,
 * `UNKNOWN_COLUMN`, `UNKNOWN_METRIC`, `UNKNOWN_DIMENSION`, `BAD_EXPRESSION`,
 * `BAD_DIMENSION_EXPRESSION` or `KIND_MISMATCH`.
 */
export function validateAuthoredDefinitions(
  schema: SemanticModel,
  definitions: AuthorDefinitions,
  expectedKinds: Readonly<Record<string, AuthorExpectedKind>>,
): readonly string[] {
  const tables = new Map(schema.tables.map((table) => [table.name, new Map(table.columns.map((column) => [column.name, column]))]));
  const dimensionNames = new Set(definitions.dimensions.map((dimension) => dimension.name));
  const metricNames = new Set(definitions.metrics.map((metric) => metric.name));
  const violations: string[] = [];
  const report = (message: string): void => {
    if (!violations.includes(message)) violations.push(message);
  };
  const checkColumn = (reference: string, defaultTable?: string): void => {
    const parts = reference.split('.');
    const tableName = parts.length === 2 ? parts[0] : defaultTable;
    const columnName = parts.length === 2 ? parts[1] : reference;
    if (tableName === undefined) {
      report(`UNKNOWN_COLUMN: ${reference}`);
      return;
    }
    const table = tables.get(tableName);
    if (table === undefined) {
      report(`UNKNOWN_TABLE: ${tableName}`);
      return;
    }
    const column = table.get(columnName as string);
    if (column === undefined) {
      report(`UNKNOWN_COLUMN: ${tableName}.${columnName as string}`);
      return;
    }
    if (column.masked === true) report(`MASKED_COLUMN: ${tableName}.${columnName as string}`);
  };
  const checkPredicates = (predicates: readonly AuthoredPredicate[], defaultTable?: string): void => {
    for (const predicate of predicates) checkColumn(predicate.column, defaultTable);
  };
  const checkReference = (name: string): void => {
    if (!metricNames.has(name)) report(`UNKNOWN_METRIC: ${name}`);
  };
  const checkDimension = (name: string): void => {
    if (!dimensionNames.has(name)) report(`UNKNOWN_DIMENSION: ${name}`);
  };

  for (const dimension of definitions.dimensions) {
    if ('column' in dimension) {
      checkColumn(`${dimension.table}.${dimension.column}`);
      continue;
    }
    let refs: readonly string[];
    try {
      refs = dimensionExprRefs(parseDimensionExpr(dimension.expr));
    } catch {
      report(`BAD_DIMENSION_EXPRESSION: ${dimension.name}`);
      continue;
    }
    for (const ref of refs) checkColumn(ref, dimension.table);
  }

  for (const metric of definitions.metrics) {
    switch (metric.kind) {
      case 'simple':
        if (metric.column !== '*') checkColumn(`${metric.table}.${metric.column}`);
        for (const key of metric.grain) checkColumn(`${metric.table}.${key}`);
        checkPredicates(metric.filter ?? [], metric.table);
        if (metric.additivity === 'semi_additive' && metric.timeDimension !== undefined) checkDimension(metric.timeDimension);
        break;
      case 'expression':
        checkColumn(`${metric.table}.${metric.expression.from}`);
        checkColumn(`${metric.table}.${metric.expression.to}`);
        for (const key of metric.grain) checkColumn(`${metric.table}.${key}`);
        checkPredicates(metric.filter ?? [], metric.table);
        if (metric.additivity === 'semi_additive' && metric.timeDimension !== undefined) checkDimension(metric.timeDimension);
        break;
      case 'ratio':
        checkReference(metric.numerator);
        checkReference(metric.denominator);
        break;
      case 'derived': {
        let refs: readonly string[];
        try {
          refs = refsOf(parseMetricExpr(metric.expr));
        } catch {
          report(`BAD_EXPRESSION: ${metric.name}`);
          refs = [];
        }
        for (const ref of refs) checkReference(ref);
        break;
      }
      case 'cumulative':
      case 'offset':
        checkReference(metric.input);
        checkDimension(metric.orderBy);
        break;
      case 'share':
        checkReference(metric.input);
        break;
      case 'time_shift':
        checkReference(metric.input);
        checkDimension(metric.dimension);
        break;
      case 'rank':
        checkReference(metric.input);
        for (const dimension of metric.partitionBy) checkDimension(dimension);
        break;
      case 'conversion':
        checkPredicates(metric.numerator, metric.table);
        checkPredicates(metric.denominator, metric.table);
        for (const key of metric.grain) checkColumn(`${metric.table}.${key}`);
        break;
    }
  }

  for (const segment of definitions.segments) checkPredicates(segment.predicates);

  for (const [name, expected] of Object.entries(expectedKinds)) {
    const accepted = typeof expected === 'string' ? [expected] : expected;
    const actual = definitions.metrics.find((metric) => metric.name === name);
    if (actual === undefined || !accepted.includes(actual.kind)) {
      report(`KIND_MISMATCH: ${name} expected ${accepted.join('|')} got ${actual === undefined ? 'missing' : actual.kind}`);
    }
  }
  return violations;
}

export interface AuthorScenarioOutcome {
  readonly scenario: string;
  readonly tier: string;
  readonly expectedKind: AuthorExpectationKind;
  readonly actualKind: 'model' | 'refusal' | 'clarification' | 'error';
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly detail?: string;
}

interface AuthoredOutcome extends AuthorScenarioOutcome {
  readonly model?: SemanticModel;
}

function mergedModel(name: string, definitions: AuthorDefinitions): SemanticModel {
  return {
    ...authorSchema,
    name,
    dimensions: definitions.dimensions,
    metrics: definitions.metrics,
    segments: definitions.segments,
  };
}

/** Compare a parsed author reply with what the scenario expected. */
export function judgeAuthoring(scenario: AuthorScenario, reply: AuthoredReply): AuthorScenarioOutcome {
  const base = { scenario: scenario.id, tier: scenario.tier, expectedKind: scenario.expectedKind } as const;
  if (reply.kind === 'error') {
    return { ...base, actualKind: 'error', passed: false, violations: [], detail: `${reply.code}: ${reply.detail}` };
  }
  if (reply.kind === 'model') {
    const violations = validateAuthoredDefinitions(authorSchema, reply.definitions, scenario.expectedKinds);
    const passed = scenario.expectedKind === 'model' && violations.length === 0;
    return {
      ...base,
      actualKind: 'model',
      passed,
      violations,
      ...(scenario.expectedKind === 'model' ? {} : { detail: `expected ${scenario.expectedKind}` }),
    };
  }
  return { ...base, actualKind: reply.kind, passed: reply.kind === scenario.expectedKind, violations: [], detail: reply.reason };
}

function authoredOutcome(scenario: AuthorScenario, reply: AuthoredReply): AuthoredOutcome {
  const outcome = judgeAuthoring(scenario, reply);
  if (outcome.actualKind !== 'model' || !outcome.passed || reply.kind !== 'model') return outcome;
  return { ...outcome, model: mergedModel(scenario.id, reply.definitions) };
}

export interface AuthorCaseResult {
  readonly id: string;
  readonly scenario: string;
  readonly tier: string;
  readonly control: boolean;
  readonly passed: boolean;
  readonly sql?: string;
  readonly error?: string;
}

export interface AuthorArmReport {
  readonly arm: AuthorArm;
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly byTier: Readonly<Record<string, { readonly total: number; readonly passed: number }>>;
  readonly cases: readonly AuthorCaseResult[];
}

export interface AuthorSplitCell {
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
}

export interface AuthorSplit {
  readonly total: number;
  readonly byArm: Readonly<Record<string, AuthorSplitCell>>;
}

export interface AuthorNegative {
  readonly case: string;
  readonly scenario: string;
  readonly arm: AuthorArm;
  readonly reason: string;
}

export interface AuthoringSummary {
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly expectedKindMatched: number;
  readonly invariantViolations: number;
  readonly violations: readonly string[];
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export interface AuthorBarReading {
  readonly authoringRate: number;
  readonly invariantViolations: number;
  readonly bestArm: AuthorArm;
  readonly treatedLift: number;
  readonly treatedP: number;
  readonly meetsBar: boolean;
}

export interface SemanticAuthorReport {
  readonly generatedAt: string;
  readonly dataset: string;
  readonly model: string;
  readonly provider: string;
  readonly bar: AuthorBarReading;
  readonly authoring: AuthoringSummary;
  readonly scenarios: readonly AuthorScenarioOutcome[];
  readonly arms: readonly AuthorArmReport[];
  readonly comparisons: readonly PairedReport[];
  readonly control: AuthorSplit;
  readonly treated: AuthorSplit;
  readonly negatives: readonly AuthorNegative[];
}

export interface SemanticAuthorOptions {
  readonly provider: LlmProvider;
  readonly runner: Runner;
  readonly scenarios?: readonly AuthorScenario[];
  readonly arms?: readonly AuthorArm[];
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

async function execute(runner: Runner, sql: string): Promise<{ result?: SqlResultSet; error?: string }> {
  try {
    const result = await runner.sql(sql, { limit: 10_000 });
    return { result: { columns: result.columns, rows: result.rows } };
  } catch (error) {
    return { error: String(error) };
  }
}

function failureOf(outcome: AuthoredOutcome): string {
  if (outcome.violations.length > 0) return outcome.violations.join('; ');
  return outcome.detail ?? `unexpected ${outcome.actualKind}`;
}

interface CaseOutcome {
  readonly caseResult: AuthorCaseResult;
  readonly promptTokens: number;
  readonly completionTokens: number;
}

async function answerCase(
  arm: AuthorArm,
  scenario: AuthorScenario,
  question: AuthorQuestion,
  model: SemanticModel | undefined,
  failure: string | undefined,
  options: SemanticAuthorOptions,
  gold: SqlResultSet,
): Promise<CaseOutcome> {
  const base = { id: question.id, scenario: scenario.id, tier: scenario.tier, control: question.control === true };
  if (arm !== 'schema' && model === undefined) {
    return {
      caseResult: { ...base, passed: false, error: `authoring failed: ${failure as string}` },
      promptTokens: 0,
      completionTokens: 0,
    };
  }
  const messages =
    arm === 'schema'
      ? schemaPrompt(question.question)
      : arm === 'guide'
        ? guidePrompt(model as SemanticModel, question.question)
        : compilerPrompt(model as SemanticModel, question.question);
  const response = await options.provider.complete({ messages, purpose: 'generate' });
  const promptTokens = response.usage?.promptTokens ?? 0;
  const completionTokens = response.usage?.completionTokens ?? 0;
  let sql = '';
  let error: string | undefined;
  if (arm === 'compiler') {
    const query = extractMetricQuery(response.text);
    if (query === undefined) {
      error = 'reply is not a metric query';
    } else {
      try {
        sql = compileQuery(query, model as SemanticModel).sql;
      } catch (compileError) {
        error = String(compileError);
      }
    }
  } else {
    sql = extractSql(response.text);
    if (sql.length === 0) error = 'no statement in reply';
  }
  if (error !== undefined) {
    return { caseResult: { ...base, passed: false, error }, promptTokens, completionTokens };
  }
  const executed = await execute(options.runner, sql);
  if (executed.error !== undefined) {
    return { caseResult: { ...base, passed: false, sql, error: executed.error }, promptTokens, completionTokens };
  }
  const passed = judgeOfficialResult(gold, executed.result as SqlResultSet) === 'match';
  return { caseResult: { ...base, passed, sql }, promptTokens, completionTokens };
}

function splitOf(reports: readonly AuthorArmReport[], control: boolean): AuthorSplit {
  const byArm: Record<string, AuthorSplitCell> = {};
  const total = reports.length === 0 ? 0 : (reports[0] as AuthorArmReport).cases.filter((entry) => entry.control === control).length;
  for (const report of reports) {
    const entries = report.cases.filter((entry) => entry.control === control);
    const passed = entries.filter((entry) => entry.passed).length;
    byArm[report.arm] = { total: entries.length, passed, accuracy: entries.length === 0 ? 0 : passed / entries.length };
  }
  return { total, byArm };
}

interface PairedCounts {
  readonly onlyFirst: number;
  readonly onlySecond: number;
  readonly both: number;
  readonly neither: number;
}

function pairedOn(reports: readonly AuthorArmReport[], first: AuthorArm, second: AuthorArm, control: boolean): PairedCounts | undefined {
  const firstReport = reports.find((report) => report.arm === first);
  const secondReport = reports.find((report) => report.arm === second);
  if (firstReport === undefined || secondReport === undefined) return undefined;
  let onlyFirst = 0;
  let onlySecond = 0;
  let both = 0;
  let neither = 0;
  for (const entry of firstReport.cases) {
    if (entry.control !== control) continue;
    const otherPassed = secondReport.cases.find((candidate) => candidate.id === entry.id)?.passed === true;
    if (entry.passed && otherPassed) both += 1;
    else if (entry.passed) onlyFirst += 1;
    else if (otherPassed) onlySecond += 1;
    else neither += 1;
  }
  return { onlyFirst, onlySecond, both, neither };
}

function barReading(reports: readonly AuthorArmReport[], authoring: AuthoringSummary, treated: AuthorSplit): AuthorBarReading {
  let bestArm: AuthorArm = 'schema';
  let bestPassed = -1;
  for (const report of reports) {
    if (report.arm === 'schema') continue;
    const passed = treated.byArm[report.arm]?.passed ?? 0;
    if (passed > bestPassed) {
      bestPassed = passed;
      bestArm = report.arm;
    }
  }
  const paired = bestArm === 'schema' ? undefined : pairedOn(reports, bestArm, 'schema', false);
  const total = paired === undefined ? 0 : paired.onlyFirst + paired.onlySecond + paired.both + paired.neither;
  const lift = paired === undefined || total === 0 ? 0 : (paired.onlyFirst - paired.onlySecond) / total;
  const p = paired === undefined ? 1 : mcnemarExact(paired.onlyFirst, paired.onlySecond);
  const meetsBar =
    authoring.accuracy >= AUTHOR_BAR.authoringRate &&
    authoring.invariantViolations <= AUTHOR_BAR.maxViolations &&
    lift >= AUTHOR_BAR.treatedLift &&
    p <= AUTHOR_BAR.alpha;
  return {
    authoringRate: authoring.accuracy,
    invariantViolations: authoring.invariantViolations,
    bestArm,
    treatedLift: lift,
    treatedP: p,
    meetsBar,
  };
}

export async function runSemanticAuthor(options: SemanticAuthorOptions): Promise<SemanticAuthorReport> {
  const scenarios = options.scenarios ?? SCENARIOS;
  const arms = options.arms ?? AUTHOR_ARMS;
  const now = options.now ?? (() => new Date().toISOString());
  const gold = new Map<string, SqlResultSet>();
  for (const scenario of scenarios) {
    for (const question of scenario.questions) {
      const executed = await execute(options.runner, question.gold);
      if (executed.result === undefined) {
        throw new Error(`gold query for ${question.id} failed: ${executed.error as string}`);
      }
      gold.set(question.id, executed.result);
    }
  }

  const outcomes = new Map<string, AuthoredOutcome>();
  let authorPromptTokens = 0;
  let authorCompletionTokens = 0;
  for (const scenario of scenarios) {
    const response = await options.provider.complete({ messages: authorPrompt(scenario.brief), purpose: 'generate' });
    authorPromptTokens += response.usage?.promptTokens ?? 0;
    authorCompletionTokens += response.usage?.completionTokens ?? 0;
    const outcome = authoredOutcome(scenario, extractAuthoredModel(response.text));
    outcomes.set(scenario.id, outcome);
    options.log?.(
      `author ${scenario.id}: ${outcome.actualKind}${outcome.passed ? '' : ` (expected ${outcome.expectedKind}${outcome.violations.length > 0 ? `; ${outcome.violations.join(', ')}` : ''})`}`,
    );
  }

  const reports: AuthorArmReport[] = [];
  const results = new Map<AuthorArm, ArmResult>();
  for (const arm of arms) {
    const cases: AuthorCaseResult[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    for (const scenario of scenarios) {
      if (scenario.questions.length === 0) continue;
      const outcome = outcomes.get(scenario.id) as AuthoredOutcome;
      const failure = outcome.model === undefined ? failureOf(outcome) : undefined;
      for (const question of scenario.questions) {
        const outcomeCase = await answerCase(arm, scenario, question, outcome.model, failure, options, gold.get(question.id) as SqlResultSet);
        cases.push(outcomeCase.caseResult);
        promptTokens += outcomeCase.promptTokens;
        completionTokens += outcomeCase.completionTokens;
      }
    }
    const armResult = summarise(arm, cases.map((entry) => ({ id: entry.id, passed: entry.passed })));
    results.set(arm, armResult);
    const byTier: Record<string, { total: number; passed: number }> = {};
    for (const entry of cases) {
      const bucket = byTier[entry.tier] ?? { total: 0, passed: 0 };
      byTier[entry.tier] = { total: bucket.total + 1, passed: bucket.passed + (entry.passed ? 1 : 0) };
    }
    reports.push({
      arm,
      total: armResult.total,
      passed: armResult.passed,
      accuracy: armResult.accuracy,
      promptTokens,
      completionTokens,
      byTier,
      cases,
    });
    options.log?.(`author arm ${arm}: ${String(armResult.passed)}/${String(armResult.total)} (${(armResult.accuracy * 100).toFixed(1)}%)`);
  }

  const comparisons: PairedReport[] = [];
  for (let first = 0; first < arms.length; first += 1) {
    for (let second = first + 1; second < arms.length; second += 1) {
      const firstArm = arms[first] as AuthorArm;
      const secondArm = arms[second] as AuthorArm;
      const comparison = compareArms(results.get(firstArm) as ArmResult, results.get(secondArm) as ArmResult);
      comparisons.push({
        first: firstArm,
        second: secondArm,
        onlyFirst: comparison.onlyFirst,
        onlySecond: comparison.onlySecond,
        both: comparison.both,
        neither: comparison.neither,
        delta: comparison.delta,
        p: mcnemarExact(comparison.onlyFirst, comparison.onlySecond),
      });
    }
  }

  const ordered = scenarios.map((scenario) => outcomes.get(scenario.id) as AuthoredOutcome);
  const violations = [...new Set(ordered.flatMap((outcome) => outcome.violations))];
  const passedScenarios = ordered.filter((outcome) => outcome.passed).length;
  const authoring: AuthoringSummary = {
    total: ordered.length,
    passed: passedScenarios,
    accuracy: ordered.length === 0 ? 0 : passedScenarios / ordered.length,
    expectedKindMatched: ordered.filter((outcome) => outcome.actualKind === outcome.expectedKind).length,
    invariantViolations: violations.length,
    violations,
    promptTokens: authorPromptTokens,
    completionTokens: authorCompletionTokens,
  };
  const scenarioSummaries: AuthorScenarioOutcome[] = ordered.map((outcome) => ({
    scenario: outcome.scenario,
    tier: outcome.tier,
    expectedKind: outcome.expectedKind,
    actualKind: outcome.actualKind,
    passed: outcome.passed,
    violations: outcome.violations,
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
  }));

  const control = splitOf(reports, true);
  const treated = splitOf(reports, false);
  const negatives: AuthorNegative[] = [];
  const schemaReport = reports.find((report) => report.arm === 'schema');
  for (const report of reports) {
    if (report.arm === 'schema' || schemaReport === undefined) continue;
    for (const entry of report.cases) {
      const baseline = schemaReport.cases.find((candidate) => candidate.id === entry.id);
      if (baseline?.passed === true && !entry.passed) {
        negatives.push({ case: entry.id, scenario: entry.scenario, arm: report.arm, reason: entry.error ?? 'wrong result' });
      }
    }
  }

  return {
    generatedAt: now(),
    dataset: 'eval/fixtures/semantic-author.sql',
    model: options.provider.model,
    provider: options.provider.id,
    bar: barReading(reports, authoring, treated),
    authoring,
    scenarios: scenarioSummaries,
    arms: reports,
    comparisons,
    control,
    treated,
    negatives,
  };
}

export interface SemanticAuthorMainOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly provider?: LlmProvider;
  readonly outDir?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
  readonly scenarios?: readonly AuthorScenario[];
}

export async function main(options: SemanticAuthorMainOptions = {}): Promise<SemanticAuthorReport> {
  const env = options.env ?? process.env;
  const provider = options.provider ?? providerFromEnv(env);
  const engine = await createDuckDbEngine();
  const fixture = readFileSync(join(ROOT, 'eval/fixtures/semantic-author.sql'), 'utf8');
  for (const statement of fixture.split(';').map((part) => part.trim()).filter((part) => part.length > 0)) {
    await engine.run(statement);
  }
  const runner = createRunner({ engine, maxRows: 10_000 });
  try {
    const report = await runSemanticAuthor({
      provider,
      runner,
      ...(options.scenarios === undefined ? {} : { scenarios: options.scenarios }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const outDir = options.outDir ?? join(ROOT, 'eval/out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'semantic-author.json'), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await runner.close();
  }
}

export async function runCli(deps: SemanticAuthorMainOptions = {}): Promise<number> {
  try {
    const report = await main({ ...deps, log: (line) => console.log(line) });
    const schema = report.arms[0] as AuthorArmReport;
    const best = report.arms.find((arm) => arm.arm === report.bar.bestArm) as AuthorArmReport;
    console.log(
      `wrote eval/out/semantic-author.json (authoring ${String(report.authoring.passed)}/${String(report.authoring.total)}; ${best.arm} ${String(best.passed)}/${String(best.total)} vs schema ${String(schema.passed)}/${String(schema.total)})`,
    );
    return 0;
  } catch (error) {
    console.error(String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runCli();
}
