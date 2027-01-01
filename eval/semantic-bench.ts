/**
 * Paired semantic-layer benchmark.
 *
 * The deterministic semantic ablation proves the compiler preserves rows and avoids
 * fan-out. This benchmark asks the other question: does a semantic model make a model
 * answer a business question better? It runs the same questions through three arms on
 * the same DuckDB fixture and grades every answer by executing it against gold SQL:
 *
 * - `schema`: the table and column list only, write SQL.
 * - `guide`: the same schema plus `renderSemanticGuide(model)`, write SQL.
 * - `compiler`: the guide only, return a metric query JSON that `compileQuery` lowers to SQL.
 *
 * Every arm is paired case by case with `compareArms` and tested with `mcnemarExact`.
 * The harness is offline-testable with a scripted provider; the entry point calls the
 * endpoint only when the caller supplies a key through the environment.
 */
import { llmKeyHint, llmTargetFromEnv } from './providers.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { compileQuery, renderSemanticGuide } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { compareArms, judgeOfficialResult, mcnemarExact, summarise } from '@agentix-e/nl2charts-devkit';
import type { ArmResult, SqlResultSet } from '@agentix-e/nl2charts-devkit';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import type { LlmMessage, LlmProvider } from '@agentix-e/nl2charts-ai';
import { ROOT } from './run.js';
import { salesModel } from './fixtures/semantic-model.js';

export type BenchArm = 'schema' | 'guide' | 'compiler' | 'compiler-compact';
export const BENCH_ARMS: readonly BenchArm[] = ['schema', 'guide', 'compiler', 'compiler-compact'];

/** The fixture model plus the v2 metrics and segments the questions exercise. */
export const benchModel: SemanticModel = {
  ...salesModel,
  tables: [
    ...salesModel.tables,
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
  dimensions: [
    ...salesModel.dimensions,
    { name: 'week', table: 'orders', column: 'order_date', kind: 'time', grain: 'week' },
    { name: 'snapshot_month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' },
    { name: 'balance_region', table: 'balances', column: 'region', kind: 'categorical' },
    {
      name: 'amount_band',
      table: 'orders',
      kind: 'categorical',
      expr: "case when amount >= 25 then 'high' when amount >= 15 then 'medium' else 'low' end",
    },
  ],
  segments: [
    { name: 'web', description: 'orders placed on the web', predicates: [{ column: 'orders.channel', op: '=', value: 'web' }] },
    {
      name: 'enterprise',
      description: 'orders from enterprise customers',
      predicates: [{ column: 'customers.segment', op: '=', value: 'enterprise' }],
    },
  ],
  metrics: [
    ...salesModel.metrics,
    { kind: 'derived', name: 'aov_plus_tax', expr: 'aov + tax' },
    { kind: 'ratio', name: 'tax_share', numerator: 'tax', denominator: 'revenue' },
    { kind: 'offset', name: 'revenue_prev', input: 'revenue', orderBy: 'month', offset: -1 },
    { kind: 'derived', name: 'revenue_change', expr: 'revenue - revenue_prev' },
    { kind: 'derived', name: 'revenue_growth', expr: '(revenue - revenue_prev) / revenue_prev' },
    { kind: 'offset', name: 'revenue_prev_week', input: 'revenue', orderBy: 'week', offset: -1 },
    { kind: 'derived', name: 'revenue_wow', expr: '(revenue - revenue_prev_week) / revenue_prev_week' },
    { kind: 'cumulative', name: 'rolling_revenue', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 3 },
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
    { kind: 'time_shift', name: 'revenue_prev_month', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' },
    { kind: 'rank', name: 'channel_rank', input: 'revenue', partitionBy: ['region'], direction: 'desc' },
  ],
};

export interface BenchQuestion {
  readonly id: string;
  readonly tier:
    | 'simple'
    | 'ratio'
    | 'derived'
    | 'window'
    | 'join'
    | 'filter'
    | 'complex'
    | 'temporal'
    | 'segment'
    | 'snapshot'
    | 'nested'
    | 'offset'
    | 'week'
    | 'multi';
  readonly question: string;
  readonly gold: string;
  readonly metricQuery: MetricQuery;
}

const REVENUE = "sum(amount) filter (where status = 'completed')";
const TAX = "sum(tax) filter (where status = 'completed')";

export const QUESTIONS: readonly BenchQuestion[] = [
  {
    id: 'total_revenue',
    tier: 'simple',
    question: 'What is total revenue from completed orders?',
    gold: `select ${REVENUE} as revenue from orders`,
    metricQuery: { metrics: ['revenue'] },
  },
  {
    id: 'order_count',
    tier: 'simple',
    question: 'How many orders are there in total?',
    gold: 'select count(order_id) as orders from orders',
    metricQuery: { metrics: ['orders'] },
  },
  {
    id: 'revenue_by_region',
    tier: 'simple',
    question: 'What is revenue by order region?',
    gold: `select region, ${REVENUE} as revenue from orders group by region`,
    metricQuery: { metrics: ['revenue'], dimensions: ['region'] },
  },
  {
    id: 'aov_by_region',
    tier: 'ratio',
    question: 'What is the average order value by order region?',
    gold: `select region, ${REVENUE} / count(order_id) as aov from orders group by region`,
    metricQuery: { metrics: ['aov'], dimensions: ['region'] },
  },
  {
    id: 'net_revenue_by_channel',
    tier: 'derived',
    question: 'What is net revenue (revenue minus tax) by channel?',
    gold: `select channel, ${REVENUE} - ${TAX} as net_revenue from orders group by channel`,
    metricQuery: { metrics: ['net_revenue'], dimensions: ['channel'] },
  },
  {
    id: 'revenue_and_orders_by_month',
    tier: 'simple',
    question: 'What are revenue and order count by month?',
    gold: `select date_trunc('month', order_date) as month, ${REVENUE} as revenue, count(order_id) as orders from orders group by 1`,
    metricQuery: { metrics: ['revenue', 'orders'], dimensions: ['month'] },
  },
  {
    id: 'revenue_by_segment',
    tier: 'join',
    question: 'What is revenue by customer segment?',
    gold: `select c.segment as segment, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id group by c.segment`,
    metricQuery: { metrics: ['revenue'], dimensions: ['segment'] },
  },
  {
    id: 'revenue_by_customer_region',
    tier: 'join',
    question: 'What is revenue by the customer region (the region stored on the customer record, not the order region)?',
    gold: `select c.region as customer_region, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id group by c.region`,
    metricQuery: { metrics: ['revenue'], dimensions: ['customer_region'] },
  },
  {
    id: 'revenue_by_zone',
    tier: 'join',
    question: 'What is revenue by zone, where each customer region belongs to a zone?',
    gold: `select r.zone as zone, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id join regions r on c.region = r.region_name group by r.zone`,
    metricQuery: { metrics: ['revenue'], dimensions: ['zone'] },
  },
  {
    id: 'north_revenue_by_channel',
    tier: 'filter',
    question: 'What is revenue by channel for orders whose order region is north?',
    gold: `select channel, ${REVENUE} as revenue from orders where region = 'north' group by channel`,
    metricQuery: { metrics: ['revenue'], dimensions: ['channel'], filters: [{ column: 'orders.region', op: '=', value: 'north' }] },
  },
  {
    id: 'paid_rate_by_region',
    tier: 'ratio',
    question: 'What is the paid rate (completed orders divided by all orders) by region?',
    gold: "select region, count(*) filter (where status = 'completed') / count(*) as paid_rate from orders group by region",
    metricQuery: { metrics: ['paid_rate'], dimensions: ['region'] },
  },
  {
    id: 'ytd_revenue_by_month',
    tier: 'window',
    question: 'What is year-to-date revenue by month?',
    gold: `with monthly as (select date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between unbounded preceding and current row) as ytd_revenue from monthly`,
    metricQuery: { metrics: ['ytd_revenue'], dimensions: ['month'] },
  },
  {
    id: 'rolling_revenue_by_month',
    tier: 'window',
    question: 'What is the three-month rolling revenue by month?',
    gold: `with monthly as (select date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between 2 preceding and current row) as rolling_revenue from monthly`,
    metricQuery: { metrics: ['rolling_revenue'], dimensions: ['month'] },
  },
  {
    id: 'aov_plus_tax_by_region',
    tier: 'derived',
    question: 'What is average order value plus tax by region?',
    gold: `select region, ${REVENUE} / count(order_id) + ${TAX} as aov_plus_tax from orders group by region`,
    metricQuery: { metrics: ['aov_plus_tax'], dimensions: ['region'] },
  },
  {
    id: 'tax_share_by_region',
    tier: 'ratio',
    question: 'What is tax as a share of revenue by region?',
    gold: `select region, ${TAX} / nullif(${REVENUE}, 0) as tax_share from orders group by region`,
    metricQuery: { metrics: ['tax_share'], dimensions: ['region'] },
  },
  {
    id: 'top_channels_by_net_revenue',
    tier: 'complex',
    question: 'Which two channels have the highest net revenue (revenue minus tax)? List channel and net revenue from highest to lowest.',
    gold: `select channel, ${REVENUE} - ${TAX} as net_revenue from orders group by channel order by net_revenue desc limit 2`,
    metricQuery: {
      metrics: ['net_revenue'],
      dimensions: ['channel'],
      orderBy: [{ field: 'net_revenue', direction: 'desc' }],
      limit: 2,
    },
  },
  {
    id: 'top_zone_by_revenue',
    tier: 'complex',
    question: 'Which zone has the highest revenue? Return the zone and its revenue.',
    gold: `select r.zone as zone, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id join regions r on c.region = r.region_name group by r.zone order by revenue desc limit 1`,
    metricQuery: {
      metrics: ['revenue'],
      dimensions: ['zone'],
      orderBy: [{ field: 'revenue', direction: 'desc' }],
      limit: 1,
    },
  },
  {
    id: 'high_aov_segments',
    tier: 'complex',
    question: 'Which customer segments have an average order value above 7? Return segment and aov, highest aov first.',
    gold: `with per_segment as (select c.segment as segment, sum(o.amount) filter (where o.status = 'completed') / count(o.order_id) as aov from orders o join customers c on o.customer_id = c.customer_id group by c.segment) select segment, aov from per_segment where aov > 7 order by aov desc`,
    metricQuery: {
      metrics: ['aov'],
      dimensions: ['segment'],
      having: [{ metric: 'aov', op: '>', value: 7 }],
      orderBy: [{ field: 'aov', direction: 'desc' }],
    },
  },
  {
    id: 'top_regions_by_aov',
    tier: 'complex',
    question: 'Which two order regions have the highest average order value? Return region and aov from highest to lowest.',
    gold: `with per_region as (select region, ${REVENUE} / count(order_id) as aov from orders group by region) select region, aov from per_region order by aov desc limit 2`,
    metricQuery: {
      metrics: ['aov'],
      dimensions: ['region'],
      orderBy: [{ field: 'aov', direction: 'desc' }],
      limit: 2,
    },
  },
  {
    id: 'rolling_revenue_latest_first',
    tier: 'complex',
    question: 'What is the three-month rolling revenue by month, with the newest month first?',
    gold: `with monthly as (select date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between 2 preceding and current row) as rolling_revenue from monthly order by month desc`,
    metricQuery: {
      metrics: ['rolling_revenue'],
      dimensions: ['month'],
      orderBy: [{ field: 'month', direction: 'desc' }],
    },
  },
  {
    id: 'quarterly_revenue',
    tier: 'temporal',
    question: 'What is revenue by quarter?',
    gold: `select date_trunc('quarter', order_date) as month, ${REVENUE} as revenue from orders group by 1`,
    metricQuery: { metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } },
  },
  {
    id: 'yearly_revenue',
    tier: 'temporal',
    question: 'What is revenue by year?',
    gold: `select date_trunc('year', order_date) as month, ${REVENUE} as revenue from orders group by 1`,
    metricQuery: { metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'year' } },
  },
  {
    id: 'quarterly_revenue_and_orders',
    tier: 'temporal',
    question: 'What are revenue and order count by quarter?',
    gold: `select date_trunc('quarter', order_date) as month, ${REVENUE} as revenue, count(order_id) as orders from orders group by 1`,
    metricQuery: { metrics: ['revenue', 'orders'], dimensions: ['month'], timeGrain: { month: 'quarter' } },
  },
  {
    id: 'quarterly_ytd_revenue',
    tier: 'temporal',
    question: 'What is year-to-date revenue by quarter?',
    gold: `with q as (select date_trunc('quarter', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between unbounded preceding and current row) as ytd_revenue from q`,
    metricQuery: { metrics: ['ytd_revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } },
  },
  {
    id: 'web_revenue_by_region',
    tier: 'segment',
    question: 'What is revenue by order region for web orders?',
    gold: `select region, ${REVENUE} as revenue from orders where channel = 'web' group by region`,
    metricQuery: { metrics: ['revenue'], dimensions: ['region'], segments: ['web'] },
  },
  {
    id: 'enterprise_revenue',
    tier: 'segment',
    question: 'What is total revenue from enterprise customers?',
    gold: `select sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id where c.segment = 'enterprise'`,
    metricQuery: { metrics: ['revenue'], segments: ['enterprise'] },
  },
  {
    id: 'web_north_revenue_by_channel',
    tier: 'segment',
    question: 'What is revenue by channel for web orders in the north region?',
    gold: `select channel, ${REVENUE} as revenue from orders where channel = 'web' and region = 'north' group by channel`,
    metricQuery: {
      metrics: ['revenue'],
      dimensions: ['channel'],
      segments: ['web'],
      filters: [{ column: 'orders.region', op: '=', value: 'north' }],
    },
  },
  {
    id: 'enterprise_aov_by_region',
    tier: 'segment',
    question: 'What is average order value by order region for enterprise customers?',
    gold: `select o.region as region, sum(o.amount) filter (where o.status = 'completed') / count(o.order_id) as aov from orders o join customers c on o.customer_id = c.customer_id where c.segment = 'enterprise' group by o.region`,
    metricQuery: { metrics: ['aov'], dimensions: ['region'], segments: ['enterprise'] },
  },
  {
    id: 'balance_by_month',
    tier: 'snapshot',
    question: 'What is the account balance by month?',
    gold: `with latest as (select date_trunc('month', snapshot_date) as snapshot_month, max(snapshot_date) as d from balances group by 1) select l.snapshot_month, sum(b.balance) as balance from latest l join balances b on b.snapshot_date = l.d group by 1`,
    metricQuery: { metrics: ['balance'], dimensions: ['snapshot_month'] },
  },
  {
    id: 'balance_by_region',
    tier: 'snapshot',
    question: 'What is the latest account balance by region?',
    gold: `with latest as (select region, max(snapshot_date) as d from balances group by 1) select l.region as balance_region, sum(b.balance) as balance from latest l join balances b on b.region = l.region and b.snapshot_date = l.d group by 1`,
    metricQuery: { metrics: ['balance'], dimensions: ['balance_region'] },
  },
  {
    id: 'balance_total',
    tier: 'snapshot',
    question: 'What is the latest total account balance?',
    gold: `select sum(balance) as balance from balances where snapshot_date = (select max(snapshot_date) from balances)`,
    metricQuery: { metrics: ['balance'] },
  },
  {
    id: 'top_balance_region',
    tier: 'snapshot',
    question: 'Which region has the highest latest account balance? Return the region and its balance.',
    gold: `with latest as (select region, max(snapshot_date) as d from balances group by 1) select l.region as balance_region, sum(b.balance) as balance from latest l join balances b on b.region = l.region and b.snapshot_date = l.d group by 1 order by balance desc, balance_region asc limit 1`,
    metricQuery: {
      metrics: ['balance'],
      dimensions: ['balance_region'],
      orderBy: [{ field: 'balance', direction: 'desc' }, { field: 'balance_region', direction: 'asc' }],
      limit: 1,
    },
  },
  {
    id: 'net_revenue_by_month',
    tier: 'nested',
    question: 'What is net revenue (revenue minus tax) by month?',
    gold: `select date_trunc('month', order_date) as month, ${REVENUE} - ${TAX} as net_revenue from orders group by 1`,
    metricQuery: { metrics: ['net_revenue'], dimensions: ['month'] },
  },
  {
    id: 'quarterly_net_revenue',
    tier: 'nested',
    question: 'What is net revenue (revenue minus tax) by quarter?',
    gold: `select date_trunc('quarter', order_date) as month, ${REVENUE} - ${TAX} as net_revenue from orders group by 1`,
    metricQuery: { metrics: ['net_revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } },
  },
  {
    id: 'aov_plus_tax_top_segments',
    tier: 'nested',
    question: 'Which two customer segments have the highest average order value plus tax? Return segment and aov plus tax, highest first.',
    gold: `select c.segment as segment, sum(o.amount) filter (where o.status = 'completed') / count(o.order_id) + sum(o.tax) filter (where o.status = 'completed') as aov_plus_tax from orders o join customers c on o.customer_id = c.customer_id group by c.segment order by aov_plus_tax desc, segment asc limit 2`,
    metricQuery: {
      metrics: ['aov_plus_tax'],
      dimensions: ['segment'],
      orderBy: [{ field: 'aov_plus_tax', direction: 'desc' }, { field: 'segment', direction: 'asc' }],
      limit: 2,
    },
  },
  {
    id: 'revenue_by_zone_and_channel',
    tier: 'nested',
    question: 'What is revenue by customer zone and channel?',
    gold: `select r.zone as zone, o.channel as channel, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id join regions r on c.region = r.region_name group by 1, 2`,
    metricQuery: { metrics: ['revenue'], dimensions: ['zone', 'channel'] },
  },
  {
    id: 'top_segments_by_revenue',
    tier: 'complex',
    question: 'Which three customer segments have the highest revenue? Return segment and revenue, highest first.',
    gold: `select c.segment as segment, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id group by 1 order by revenue desc, segment asc limit 3`,
    metricQuery: {
      metrics: ['revenue'],
      dimensions: ['segment'],
      orderBy: [{ field: 'revenue', direction: 'desc' }, { field: 'segment', direction: 'asc' }],
      limit: 3,
    },
  },
  {
    id: 'high_net_revenue_regions',
    tier: 'complex',
    question: 'Which regions have net revenue (revenue minus tax) above 80? Return region and net revenue, highest first.',
    gold: `with per_region as (select region, ${REVENUE} - ${TAX} as net_revenue from orders group by region) select region, net_revenue from per_region where net_revenue > 80 order by net_revenue desc, region asc`,
    metricQuery: {
      metrics: ['net_revenue'],
      dimensions: ['region'],
      having: [{ metric: 'net_revenue', op: '>', value: 80 }],
      orderBy: [{ field: 'net_revenue', direction: 'desc' }, { field: 'region', direction: 'asc' }],
    },
  },
  {
    id: 'top_channels_by_aov',
    tier: 'complex',
    question: 'Which two channels have the highest average order value? Return channel and aov, highest first.',
    gold: `select channel, ${REVENUE} / count(order_id) as aov from orders group by channel order by aov desc, channel asc limit 2`,
    metricQuery: {
      metrics: ['aov'],
      dimensions: ['channel'],
      orderBy: [{ field: 'aov', direction: 'desc' }, { field: 'channel', direction: 'asc' }],
      limit: 2,
    },
  },
  {
    id: 'web_top_zone_by_revenue',
    tier: 'complex',
    question: 'Which zone has the highest revenue from web orders? Return zone and revenue.',
    gold: `select r.zone as zone, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id join regions r on c.region = r.region_name where o.channel = 'web' group by r.zone order by revenue desc, zone asc limit 1`,
    metricQuery: {
      metrics: ['revenue'],
      dimensions: ['zone'],
      segments: ['web'],
      orderBy: [{ field: 'revenue', direction: 'desc' }, { field: 'zone', direction: 'asc' }],
      limit: 1,
    },
  },
  {
    id: 'revenue_change_by_month',
    tier: 'offset',
    question: "What is the month-over-month revenue change (revenue minus the previous month's revenue) by month?",
    gold: `with monthly as (select date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, revenue - lag(revenue) over (order by month) as revenue_change from monthly`,
    metricQuery: { metrics: ['revenue_change'], dimensions: ['month'] },
  },
  {
    id: 'revenue_growth_by_month',
    tier: 'offset',
    question:
      "What is the month-over-month revenue growth rate (revenue minus the previous month's revenue, divided by the previous month's revenue) by month?",
    gold: `with monthly as (select date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, (revenue - lag(revenue) over (order by month)) / nullif(lag(revenue) over (order by month), 0) as revenue_growth from monthly`,
    metricQuery: { metrics: ['revenue_growth'], dimensions: ['month'] },
  },
  {
    id: 'revenue_growth_by_channel',
    tier: 'offset',
    question:
      "What is the month-over-month revenue growth rate (revenue minus the previous month's revenue, divided by the previous month's revenue) by channel and month?",
    gold: `with monthly as (select channel, date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1, 2) select channel, month, (revenue - lag(revenue) over (partition by channel order by month)) / nullif(lag(revenue) over (partition by channel order by month), 0) as revenue_growth from monthly`,
    metricQuery: { metrics: ['revenue_growth'], dimensions: ['channel', 'month'] },
  },
  {
    id: 'revenue_by_week',
    tier: 'week',
    question: 'What is revenue by week?',
    gold: `select date_trunc('week', order_date) as week, ${REVENUE} as revenue from orders group by 1`,
    metricQuery: { metrics: ['revenue'], dimensions: ['week'] },
  },
  {
    id: 'revenue_wow_by_week',
    tier: 'week',
    question:
      "What is the week-over-week revenue growth rate (revenue minus the previous week's revenue, divided by the previous week's revenue) by week?",
    gold: `with weekly as (select date_trunc('week', order_date) as week, ${REVENUE} as revenue from orders group by 1) select week, (revenue - lag(revenue) over (order by week)) / nullif(lag(revenue) over (order by week), 0) as revenue_wow from weekly`,
    metricQuery: { metrics: ['revenue_wow'], dimensions: ['week'] },
  },
  {
    id: 'revenue_by_amount_band',
    tier: 'multi',
    question: 'What is revenue by order amount band (low, medium or high)?',
    gold: `select case when amount >= 25 then 'high' when amount >= 15 then 'medium' else 'low' end as amount_band, ${REVENUE} as revenue from orders group by 1`,
    metricQuery: { metrics: ['revenue'], dimensions: ['amount_band'] },
  },
  {
    id: 'web_revenue_and_orders_by_region',
    tier: 'multi',
    question: 'What is revenue from web orders and the total order count by region?',
    gold:
      "select region, sum(amount) filter (where status = 'completed' and channel = 'web') as revenue, count(order_id) as orders from orders group by region",
    metricQuery: {
      metrics: ['revenue', 'orders'],
      dimensions: ['region'],
      metricFilters: { revenue: [{ column: 'orders.channel', op: '=', value: 'web' }] },
      metricGrain: { revenue: ['order_id', 'channel'] },
    },
  },
  {
    id: 'revenue_and_prev_month_by_month',
    tier: 'multi',
    question: "What are total revenue and the previous month's revenue for each month?",
    gold: `with monthly as (select date_trunc('month', order_date) as month, ${REVENUE} as revenue from orders group by 1) select month, revenue, lag(revenue) over (order by month) as revenue_prev_month from monthly`,
    metricQuery: { metrics: ['revenue', 'revenue_prev_month'], dimensions: ['month'] },
  },
  {
    id: 'top_channels_by_region',
    tier: 'multi',
    question:
      "For each order region, list the two channels with the highest revenue: return region, channel, revenue and the channel's rank within its region (highest revenue first).",
    gold: `with per_group as (select region, channel, ${REVENUE} as revenue from orders group by 1, 2), ranked as (select region, channel, revenue, rank() over (partition by region order by revenue desc) as channel_rank from per_group) select region, channel, revenue, channel_rank from ranked where channel_rank <= 2 order by region asc, revenue desc`,
    metricQuery: {
      metrics: ['revenue', 'channel_rank'],
      dimensions: ['region', 'channel'],
      having: [{ metric: 'channel_rank', op: '<=', value: 2 }],
      orderBy: [{ field: 'region', direction: 'asc' }, { field: 'revenue', direction: 'desc' }],
    },
  },
];

/** The raw table and column list, the baseline arm's whole context. */
export function schemaText(model: SemanticModel): string {
  const lines = ['Tables (DuckDB):'];
  for (const table of model.tables) {
    const columns = table.columns
      .filter((column) => column.masked !== true)
      .map((column) => `${column.name} ${column.type}`)
      .join(', ');
    lines.push(`- ${table.name}(${columns})`);
  }
  return lines.join('\n');
}

const SQL_INSTRUCTION = 'You answer a question about a DuckDB database by writing one read-only SQL query.';

export function promptFor(arm: BenchArm, model: SemanticModel, question: BenchQuestion): LlmMessage[] {
  const schema = schemaText(model);
  const compact = arm === 'compiler-compact';
  const guide = renderSemanticGuide(model);
  const compilerGuide = compact ? renderSemanticGuide(model, { compact: true }) : guide;
  let content: string;
  if (arm === 'schema') {
    content = [SQL_INSTRUCTION, schema, `Question: ${question.question}`, 'Reply with the SQL query only.'].join('\n\n');
  } else if (arm === 'guide') {
    content = [
      SQL_INSTRUCTION,
      schema,
      'Use this semantic model when choosing tables, joins and measures:',
      guide,
      `Question: ${question.question}`,
      'Reply with the SQL query only.',
    ].join('\n\n');
  } else {
    content = [
      'You translate a question into a metric query over a semantic model.',
      compilerGuide,
      'Answer with one JSON object only: {"metrics": ["revenue"], "dimensions": ["month"], "segments": ["web"], "timeGrain": {"month": "quarter"}, "filters": [{"column": "orders.region", "op": "=", "value": "north"}], "metricFilters": {"revenue": [{"column": "orders.channel", "op": "=", "value": "web"}]}, "metricGrain": {"revenue": ["order_id"]}, "having": [{"metric": "aov", "op": ">", "value": 10}], "orderBy": [{"field": "revenue", "direction": "desc"}], "limit": 10}. Every key is optional; omit the ones you do not need.',
      'Use only the metric, dimension and segment names from the guide. "timeGrain" maps one of the time dimensions you selected to day, week, month, quarter or year, so every key is a time dimension you selected; "filters" name a column as "table.column". "metricFilters" maps one selected metric to extra inner filter predicates that restrict only that metric inside its aggregate; "metricGrain" maps one selected additive metric to the inner grain columns it is first aggregated by.',
      'Return the columns the question asks for: do not add a dimension, ordering or limit the question does not request. A semi-additive metric already returns the latest snapshot when no dimension is selected.',
      `Question: ${question.question}`,
    ].join('\n\n');
  }
  return [{ role: 'user', content }];
}

/** Pull the first statement out of a reply that may carry fences or prose. */
export function extractSql(text: string): string {
  const stripped = text.replace(/```[a-z]*/gi, '').replace(/```/g, '');
  const match = /^[ \t]*(with|select)\b/im.exec(stripped);
  if (match === null) return '';
  const tail = stripped.slice(match.index);
  const semicolon = tail.indexOf(';');
  return (semicolon === -1 ? tail : tail.slice(0, semicolon)).trim();
}

const HAVING_OPS_BENCH = new Set(['=', '!=', '>', '>=', '<', '<=']);
const TIME_GRAINS_BENCH = new Set(['day', 'week', 'month', 'quarter', 'year']);
const PREDICATE_OPS_BENCH = new Set(['=', '!=', '>', '>=', '<', '<=', 'in', 'is null', 'is not null']);

function isPredicateList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
      const item = entry as { column?: unknown; op?: unknown };
      return typeof item.column === 'string' && item.column.length > 0 && typeof item.op === 'string' && PREDICATE_OPS_BENCH.has(item.op);
    })
  );
}

function isMetricFilterMap(value: unknown): value is Record<string, NonNullable<MetricQuery['metricFilters']>[string]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(isPredicateList);
}

function isMetricGrainMap(value: unknown): value is Record<string, readonly string[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (entry) => Array.isArray(entry) && entry.length > 0 && entry.every((column) => typeof column === 'string' && column.length > 0),
  );
}

function isTimeGrainMap(value: unknown): value is Record<string, NonNullable<MetricQuery['timeGrain']>[string]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([key, grain]) => key.length > 0 && typeof grain === 'string' && TIME_GRAINS_BENCH.has(grain),
  );
}

function isHavingArray(value: unknown): value is NonNullable<MetricQuery['having']> {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const item = entry as { metric?: unknown; op?: unknown; value?: unknown };
    return (
      typeof item.metric === 'string' &&
      typeof item.op === 'string' &&
      HAVING_OPS_BENCH.has(item.op) &&
      typeof item.value === 'number' &&
      Number.isFinite(item.value)
    );
  });
}

function isOrderArray(value: unknown): value is NonNullable<MetricQuery['orderBy']> {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const item = entry as { field?: unknown; direction?: unknown };
    return (
      typeof item.field === 'string' &&
      item.field.length > 0 &&
      (item.direction === undefined || item.direction === 'asc' || item.direction === 'desc')
    );
  });
}

/** Parse a compiler-arm reply, returning undefined for anything that is not a metric query. */
export function extractMetricQuery(text: string): MetricQuery | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  const candidate = parsed as {
    metrics?: unknown;
    dimensions?: unknown;
    filters?: unknown;
    having?: unknown;
    orderBy?: unknown;
    limit?: unknown;
    segments?: unknown;
    timeGrain?: unknown;
    metricFilters?: unknown;
    metricGrain?: unknown;
  };
  if (!Array.isArray(candidate.metrics) || !candidate.metrics.every((entry) => typeof entry === 'string')) return undefined;
  if (candidate.dimensions !== undefined && (!Array.isArray(candidate.dimensions) || !candidate.dimensions.every((entry) => typeof entry === 'string'))) {
    return undefined;
  }
  if (candidate.filters !== undefined && !Array.isArray(candidate.filters)) return undefined;
  if (candidate.limit !== undefined && typeof candidate.limit !== 'number') return undefined;
  if (candidate.having !== undefined && !isHavingArray(candidate.having)) return undefined;
  if (candidate.orderBy !== undefined && !isOrderArray(candidate.orderBy)) return undefined;
  if (candidate.segments !== undefined && (!Array.isArray(candidate.segments) || !candidate.segments.every((entry) => typeof entry === 'string'))) {
    return undefined;
  }
  if (candidate.timeGrain !== undefined && !isTimeGrainMap(candidate.timeGrain)) return undefined;
  if (candidate.metricFilters !== undefined && !isMetricFilterMap(candidate.metricFilters)) return undefined;
  if (candidate.metricGrain !== undefined && !isMetricGrainMap(candidate.metricGrain)) return undefined;
  return {
    metrics: candidate.metrics,
    ...(candidate.dimensions === undefined ? {} : { dimensions: candidate.dimensions as string[] }),
    ...(candidate.filters === undefined ? {} : { filters: candidate.filters as MetricQuery['filters'] }),
    ...(candidate.having === undefined ? {} : { having: candidate.having }),
    ...(candidate.orderBy === undefined ? {} : { orderBy: candidate.orderBy }),
    ...(candidate.limit === undefined ? {} : { limit: candidate.limit }),
    ...(candidate.segments === undefined ? {} : { segments: candidate.segments as string[] }),
    ...(candidate.timeGrain === undefined ? {} : { timeGrain: candidate.timeGrain }),
    ...(candidate.metricFilters === undefined ? {} : { metricFilters: candidate.metricFilters }),
    ...(candidate.metricGrain === undefined ? {} : { metricGrain: candidate.metricGrain }),
  };
}

export interface BenchCaseResult {
  readonly id: string;
  readonly tier: string;
  readonly passed: boolean;
  readonly sql?: string;
  readonly error?: string;
}

export interface ArmReport {
  readonly arm: BenchArm;
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly byTier: Readonly<Record<string, { readonly total: number; readonly passed: number }>>;
  readonly cases: readonly BenchCaseResult[];
}

export interface PairedReport {
  readonly first: BenchArm;
  readonly second: BenchArm;
  readonly onlyFirst: number;
  readonly onlySecond: number;
  readonly both: number;
  readonly neither: number;
  readonly delta: number;
  readonly p: number;
}

export interface SemanticBenchReport {
  readonly generatedAt: string;
  readonly dataset: string;
  readonly model: string;
  readonly provider: string;
  readonly arms: readonly ArmReport[];
  readonly comparisons: readonly PairedReport[];
}

export interface SemanticBenchOptions {
  readonly provider: LlmProvider;
  readonly runner: Runner;
  readonly model: SemanticModel;
  readonly questions?: readonly BenchQuestion[];
  readonly arms?: readonly BenchArm[];
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

async function execute(runner: Runner, sql: string): Promise<{ result?: SqlResultSet; error?: string }> {
  try {
    const result = await runner.sql(sql, { limit: 10_000 });
    return { result: { columns: result.columns, rows: result.rows } };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function runCase(
  arm: BenchArm,
  question: BenchQuestion,
  options: SemanticBenchOptions,
  gold: SqlResultSet,
): Promise<{ caseResult: BenchCaseResult; promptTokens: number; completionTokens: number }> {
  const response = await options.provider.complete({ messages: promptFor(arm, options.model, question), purpose: 'generate' });
  const promptTokens = response.usage?.promptTokens ?? 0;
  const completionTokens = response.usage?.completionTokens ?? 0;
  let sql = '';
  let error: string | undefined;
  if (arm === 'compiler' || arm === 'compiler-compact') {
    const query = extractMetricQuery(response.text);
    if (query === undefined) {
      error = 'reply is not a metric query';
    } else {
      try {
        sql = compileQuery(query, options.model).sql;
      } catch (compileError) {
        error = String(compileError);
      }
    }
  } else {
    sql = extractSql(response.text);
    if (sql.length === 0) error = 'no statement in reply';
  }
  if (error !== undefined) {
    return { caseResult: { id: question.id, tier: question.tier, passed: false, error }, promptTokens, completionTokens };
  }
  const executed = await execute(options.runner, sql);
  if (executed.error !== undefined) {
    return {
      caseResult: { id: question.id, tier: question.tier, passed: false, sql, error: executed.error },
      promptTokens,
      completionTokens,
    };
  }
  const passed = judgeOfficialResult(gold, executed.result as SqlResultSet) === 'match';
  return { caseResult: { id: question.id, tier: question.tier, passed, sql }, promptTokens, completionTokens };
}

export async function runSemanticBench(options: SemanticBenchOptions): Promise<SemanticBenchReport> {
  const questions = options.questions ?? QUESTIONS;
  const arms = options.arms ?? BENCH_ARMS;
  const now = options.now ?? (() => new Date().toISOString());
  const gold = new Map<string, SqlResultSet>();
  for (const question of questions) {
    const executed = await execute(options.runner, question.gold);
    if (executed.result === undefined) {
      throw new Error(`gold query for ${question.id} failed: ${executed.error as string}`);
    }
    gold.set(question.id, executed.result);
  }
  const reports: ArmReport[] = [];
  const results = new Map<BenchArm, ArmResult>();
  for (const arm of arms) {
    const cases: BenchCaseResult[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    for (const question of questions) {
      const outcome = await runCase(arm, question, options, gold.get(question.id) as SqlResultSet);
      cases.push(outcome.caseResult);
      promptTokens += outcome.promptTokens;
      completionTokens += outcome.completionTokens;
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
    options.log?.(`semantic bench ${arm}: ${String(armResult.passed)}/${String(armResult.total)} (${(armResult.accuracy * 100).toFixed(1)}%)`);
  }
  const comparisons: PairedReport[] = [];
  for (let first = 0; first < arms.length; first += 1) {
    for (let second = first + 1; second < arms.length; second += 1) {
      const firstArm = arms[first] as BenchArm;
      const secondArm = arms[second] as BenchArm;
      const comparison = compareArms(results.get(firstArm) as ArmResult, results.get(secondArm) as ArmResult);
      const paired: PairedReport = {
        first: firstArm,
        second: secondArm,
        onlyFirst: comparison.onlyFirst,
        onlySecond: comparison.onlySecond,
        both: comparison.both,
        neither: comparison.neither,
        delta: comparison.delta,
        p: mcnemarExact(comparison.onlyFirst, comparison.onlySecond),
      };
      comparisons.push(paired);
      options.log?.(
        `  ${firstArm} vs ${secondArm}: delta ${(paired.delta * 100).toFixed(1)}pp, only ${String(paired.onlyFirst)}/${String(paired.onlySecond)}, p=${paired.p.toFixed(4)}`,
      );
    }
  }
  return {
    generatedAt: now(),
    dataset: 'eval/fixtures/semantic.sql',
    model: options.model.name,
    provider: options.provider.id,
    arms: reports,
    comparisons,
  };
}

export interface SemanticBenchMainOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly provider?: LlmProvider;
  readonly outDir?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

/**
 * Build the HTTP provider named by the environment, or refuse before any call is made.
 *
 * Attempts follow the same shape as the BIRD runner: a 5xx is a fact about the endpoint, not
 * about the answer, so it is retried inside the provider with exponential backoff and jitter
 * rather than surfacing as a scored failure. `NL2CHARTS_LLM_*` overrides the defaults.
 */
export function providerFromEnv(env: Readonly<Record<string, string | undefined>>): LlmProvider {
  const target = llmTargetFromEnv(env, { keyOrder: 'vendorOrProduct' });
  if (target.apiKey === '') {
    throw new Error(`${llmKeyHint('vendorOrProduct')} is required`);
  }
  return createHttpProvider({
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    model: target.model,
    retries: Number(env.NL2CHARTS_LLM_RETRIES ?? 4),
    retryDelayMs: Number(env.NL2CHARTS_LLM_RETRY_DELAY_MS ?? 1000),
    timeoutMs: Number(env.NL2CHARTS_LLM_TIMEOUT_MS ?? 60000),
  });
}

/** Entry point: builds the fixture database, calls the provider, writes the artifact. */
export async function main(options: SemanticBenchMainOptions = {}): Promise<SemanticBenchReport> {
  const env = options.env ?? process.env;
  const provider = options.provider ?? providerFromEnv(env);
  const engine = await createDuckDbEngine();
  const fixture = readFileSync(join(ROOT, 'eval/fixtures/semantic.sql'), 'utf8');
  for (const statement of fixture.split(';').map((part) => part.trim()).filter((part) => part.length > 0)) {
    await engine.run(statement);
  }
  const runner = createRunner({ engine, maxRows: 10_000 });
  try {
    const report = await runSemanticBench({
      provider,
      runner,
      model: benchModel,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const outDir = options.outDir ?? join(ROOT, 'eval/out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'semantic-bench.json'), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await runner.close();
  }
}

/** The CLI wrapper: returns an exit code instead of throwing. */
export async function runCli(deps: SemanticBenchMainOptions = {}): Promise<number> {
  try {
    const report = await main({ ...deps, log: (line) => console.log(line) });
    const lead = report.arms[0] as ArmReport;
    console.log(`wrote eval/out/semantic-bench.json (${String(lead.passed)}/${String(lead.total)} in ${lead.arm} arm)`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runCli();
}
