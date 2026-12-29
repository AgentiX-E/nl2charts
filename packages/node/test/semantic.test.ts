import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalRow, createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { compileQuery, lowerPlan, renderSqlPlan } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, PlanNode, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { createDuckDbEngine } from '../src/index.js';
import type { Engine } from '@agentix-e/nl2charts-core';
import { salesModel, secureModel } from '../../../eval/fixtures/semantic-model.js';

let engine: Engine;
let runner: Runner;

const fixture = readFileSync(new URL('../../../eval/fixtures/semantic.sql', import.meta.url), 'utf8');

beforeAll(async () => {
  engine = await createDuckDbEngine();
  for (const statement of fixture.split(';').map((part) => part.trim()).filter((part) => part.length > 0)) {
    await engine.run(statement);
  }
  runner = createRunner({ engine, maxRows: 10_000 });
});

afterAll(async () => {
  await runner.close();
});

async function rowsOf(sql: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  return (await runner.sql(sql, { limit: 10_000 })).rows;
}

function same(left: readonly Readonly<Record<string, unknown>>[], right: readonly Readonly<Record<string, unknown>>[]): boolean {
  const key = (rows: readonly Readonly<Record<string, unknown>>[]): string =>
    rows.map((row) => JSON.stringify(canonicalRow(row))).sort().join('\n');
  return left.length === right.length && key(left) === key(right);
}

function sumOf(rows: readonly Readonly<Record<string, unknown>>[], column: string): number {
  return rows.reduce((total, row) => total + Number(row[column] ?? 0), 0);
}

const GOLD: Record<string, string> = {
  revenue_region:
    "select region, sum(amount) filter (where status = 'completed') as revenue from orders group by region order by region",
  revenue_global: "select sum(amount) filter (where status = 'completed') as revenue from orders",
  aov_region:
    "select region, sum(amount) filter (where status = 'completed') / count(order_id) as aov from orders group by region order by region",
  net_region:
    "select region, sum(amount) filter (where status = 'completed') - sum(tax) filter (where status = 'completed') as net_revenue from orders group by region order by region",
  paid_region:
    "select region, count(*) filter (where status = 'completed') / count(*) as paid_rate from orders group by region order by region",
  avg_region: 'select region, avg(amount) as avg_order from orders group by region order by region',
  segment_revenue:
    "select c.segment, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id group by c.segment order by c.segment",
  multiple:
    "select region, sum(amount) filter (where status = 'completed') as revenue, count(order_id) as orders from orders group by region order by region",
  ytd_month:
    "with monthly as (select date_trunc('month', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between unbounded preceding and current row) as ytd_revenue from monthly order by month",
  customer_region:
    "select c.region as customer_region, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id group by c.region order by customer_region",
  zone_two_hop:
    "select r.zone as zone, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id join regions r on c.region = r.region_name group by r.zone order by zone",
  aov_plus_tax:
    "select region, sum(amount) filter (where status = 'completed') / count(order_id) + sum(tax) filter (where status = 'completed') as aov_plus_tax from orders group by region order by region",
};

describe('compiled SQL against hand-written gold', () => {
  it.each([
    ['revenue by region', { metrics: ['revenue'], dimensions: ['region'] }, 'revenue_region'],
    ['revenue globally', { metrics: ['revenue'] }, 'revenue_global'],
    ['average order value', { metrics: ['aov'], dimensions: ['region'] }, 'aov_region'],
    ['derived net revenue', { metrics: ['net_revenue'], dimensions: ['region'] }, 'net_region'],
    ['conversion rate', { metrics: ['paid_rate'], dimensions: ['region'] }, 'paid_region'],
    ['non-additive average', { metrics: ['avg_order'], dimensions: ['region'] }, 'avg_region'],
    ['dimension from a joined table', { metrics: ['revenue'], dimensions: ['segment'] }, 'segment_revenue'],
    ['two metrics at once', { metrics: ['revenue', 'orders'], dimensions: ['region'] }, 'multiple'],
    ['cumulative revenue', { metrics: ['ytd_revenue'], dimensions: ['month'] }, 'ytd_month'],
    ['remote dimension with a colliding column name', { metrics: ['revenue'], dimensions: ['customer_region'] }, 'customer_region'],
    ['dimension two relationships away', { metrics: ['revenue'], dimensions: ['zone'] }, 'zone_two_hop'],
    ['derived metric over a ratio', { metrics: ['aov_plus_tax'], dimensions: ['region'] }, 'aov_plus_tax'],
  ] as const)('%s matches the gold query', async (_name, query, goldKey) => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'derived', name: 'aov_plus_tax', expr: 'aov + tax' }],
    };
    const compiled = compileQuery(query as MetricQuery, model);
    expect(same(await rowsOf(compiled.sql), await rowsOf(GOLD[goldKey] as string))).toBe(true);
  });

  it('applies query filters to the compiled statement', async () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], filters: [{ column: 'orders.region', op: 'in', value: ['north', 'east'] }] },
      salesModel,
    );
    const rows = await rowsOf(compiled.sql);
    expect(rows.map((row) => row.region).sort()).toEqual(['east', 'north']);
  });

  it('uses an inner join when the dimension table is filtered', async () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['segment'], filters: [{ column: 'customers.segment', op: '=', value: 'consumer' }] },
      salesModel,
    );
    expect(compiled.sql).toContain('INNER JOIN');
    const rows = await rowsOf(compiled.sql);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.segment).toBe('consumer');
  });

  it('aggregates a row-level date difference', async () => {
    await engine.run('CREATE OR REPLACE TABLE tickets (ticket_id INTEGER, team_id INTEGER, opened_date DATE, closed_date DATE)');
    await engine.run(
      "INSERT INTO tickets VALUES (1, 10, DATE '2026-01-01', DATE '2026-01-04'), (2, 10, DATE '2026-01-02', DATE '2026-01-03'), (3, 20, DATE '2026-01-05', NULL)",
    );
    await engine.run('CREATE OR REPLACE TABLE teams (team_id INTEGER, team_name VARCHAR)');
    await engine.run("INSERT INTO teams VALUES (10, 'billing'), (20, 'support')");
    const model: SemanticModel = {
      name: 'support',
      tables: [
        {
          name: 'tickets',
          columns: [
            { name: 'ticket_id', type: 'number' },
            { name: 'team_id', type: 'number' },
            { name: 'opened_date', type: 'date' },
            { name: 'closed_date', type: 'date' },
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
        },
      ],
    };
    const compiled = compileQuery(
      {
        metrics: ['average_resolution_days'],
        dimensions: ['team'],
        filters: [{ column: 'tickets.closed_date', op: 'is not null' }],
      },
      model,
    );
    const gold =
      "select t.team_name as team, avg(date_diff('day', k.opened_date, k.closed_date)) as average_resolution_days from tickets k join teams t on k.team_id = t.team_id where k.closed_date is not null group by t.team_name order by team";
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });

  it('honours a limit after aggregation', async () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'], limit: 2 }, salesModel);
    expect(await rowsOf(compiled.sql)).toHaveLength(2);
  });
});

describe('row-level security and masking', () => {
  it('injects the row predicate into every read and restricts results', async () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['region'] }, secureModel);
    expect(compiled.sql).toContain('"region" = \'north\'');
    const rows = await rowsOf(compiled.sql);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.region === 'north')).toBe(true);
  });

  it('cannot be escaped by a contradictory query filter', async () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], filters: [{ column: 'orders.region', op: '=', value: 'south' }] },
      secureModel,
    );
    expect(await rowsOf(compiled.sql)).toHaveLength(0);
  });

  it('refuses a masked dimension', () => {
    try {
      compileQuery({ metrics: ['revenue'], dimensions: ['email'] }, salesModel);
      throw new Error('expected a rejection');
    } catch (error) {
      expect(isNl2ChartsError(error) && error.details.code).toBe('MASKED_COLUMN');
    }
  });
});

describe('fan-out protection', () => {
  it('never joins a one-to-many table unless a dimension needs it', async () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['segment'] }, salesModel);
    expect(compiled.sql).not.toContain('order_items');
    expect(same(await rowsOf(compiled.sql), await rowsOf(GOLD.segment_revenue as string))).toBe(true);
  });

  it('a naive join inflates the number and the compiler does not', async () => {
    const naive = await rowsOf(
      "select c.segment, sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join order_items i on i.order_id = o.order_id join customers c on o.customer_id = c.customer_id group by 1",
    );
    const compiled = await rowsOf(compileQuery({ metrics: ['revenue'], dimensions: ['segment'] }, salesModel).sql);
    const ratio = sumOf(naive, 'revenue') / sumOf(compiled, 'revenue');
    expect(ratio).toBeGreaterThan(2);
    expect(same(compiled, await rowsOf(GOLD.segment_revenue as string))).toBe(true);
  });
});

describe('optimizer equivalence over generated queries', () => {
  const metricSets: readonly (readonly string[])[] = [
    ['revenue'],
    ['orders'],
    ['aov'],
    ['net_revenue'],
    ['paid_rate'],
    ['avg_order'],
    ['tax'],
    ['ytd_revenue'],
    ['revenue', 'orders'],
  ];
  const dimensionSets: readonly (readonly string[])[] = [
    [],
    ['region'],
    ['channel'],
    ['month'],
    ['segment'],
    ['region', 'channel'],
    ['month', 'region'],
    ['status', 'region'],
  ];
  const filterSets: readonly (readonly { column: string; op: '=' | 'in'; value: string | readonly string[] }[])[] = [
    [],
    [{ column: 'orders.status', op: '=', value: 'completed' }],
    [{ column: 'orders.region', op: 'in', value: ['north', 'east'] }],
    [{ column: 'orders.channel', op: '=', value: 'web' }],
  ];

  function cases(): MetricQuery[] {
    const output: MetricQuery[] = [];
    for (const metrics of metricSets) {
      for (const dimensions of dimensionSets) {
        for (const filters of filterSets) {
          for (const limit of [undefined, 5] as const) {
            if (metrics.includes('ytd_revenue') && !dimensions.includes('month')) continue;
            output.push({ metrics, dimensions, filters: filters as never, ...(limit === undefined ? {} : { limit }) });
          }
        }
      }
    }
    return output;
  }

  it('produces 200 cases and every one survives optimization unchanged', async () => {
    const all = cases();
    expect(all.length).toBeGreaterThanOrEqual(200);
    const selected = all.slice(0, 200);
    for (const query of selected) {
      const optimized = compileQuery(query, salesModel);
      const plain = compileQuery(query, salesModel, { optimize: false });
      const [left, right] = await Promise.all([rowsOf(optimized.sql), rowsOf(plain.sql)]);
      expect(same(left, right), `${JSON.stringify(query)}\n${optimized.sql}`).toBe(true);
    }
  });

  it('deduplicates reads for a ratio while preserving rows', async () => {
    const optimized = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, salesModel);
    const plain = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, salesModel, { optimize: false });
    expect(optimized.sqlPlan.ctes.length).toBeLessThan(plain.sqlPlan.ctes.length);
    expect(same(await rowsOf(optimized.sql), await rowsOf(plain.sql))).toBe(true);
  });
});

describe('plan shape', () => {
  it('keeps metric semantics visible in the plan', () => {
    const model: SemanticModel = salesModel;
    const compiled = compileQuery({ metrics: ['ytd_revenue'], dimensions: ['month'] }, model);
    const serialized = JSON.stringify(compiled.optimizedPlan);
    expect(serialized).toContain('"kind":"window"');
    expect(serialized).toContain('unbounded preceding');
  });
});

describe('semantic models v2 execution equivalence', () => {
  it('distinguishes a customer column from the identically named fact column', async () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['customer_region'] }, salesModel);
    const rows = await rowsOf(compiled.sql);
    const gold = await rowsOf(GOLD.customer_region as string);
    expect(same(rows, gold)).toBe(true);
  });

  it('joins a dimension two relationships away through the shared intermediate', async () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['zone'] }, salesModel);
    expect(same(await rowsOf(compiled.sql), await rowsOf(GOLD.zone_two_hop as string))).toBe(true);
  });

  it('computes a derived metric whose reference is a ratio', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'derived', name: 'aov_plus_tax', expr: 'aov + tax' }],
    };
    const compiled = compileQuery({ metrics: ['aov_plus_tax'], dimensions: ['region'] }, model);
    expect(same(await rowsOf(compiled.sql), await rowsOf(GOLD.aov_plus_tax as string))).toBe(true);
  });

  it('evaluates a trailing cumulative frame as the last N periods', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'cumulative', name: 'rolling_revenue', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 3 },
      ],
    };
    const gold =
      "with monthly as (select date_trunc('month', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between 2 preceding and current row) as rolling_revenue from monthly order by month";
    const compiled = compileQuery({ metrics: ['rolling_revenue'], dimensions: ['month'] }, model);
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });

  it('evaluates an offset metric and a growth ratio over it', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'offset', name: 'revenue_prev', input: 'revenue', orderBy: 'month', offset: -1 },
        { kind: 'derived', name: 'revenue_change', expr: 'revenue - revenue_prev' },
        { kind: 'derived', name: 'revenue_growth', expr: '(revenue - revenue_prev) / revenue_prev' },
      ],
    };
    const change =
      "with monthly as (select date_trunc('month', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1) select month, revenue - lag(revenue) over (order by month) as revenue_change from monthly order by month";
    const changeRows = await rowsOf(compileQuery({ metrics: ['revenue_change'], dimensions: ['month'] }, model).sql);
    expect(same(changeRows, await rowsOf(change))).toBe(true);
    const growth =
      "with monthly as (select channel, date_trunc('month', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1, 2) select channel, month, (revenue - lag(revenue) over (partition by channel order by month)) / nullif(lag(revenue) over (partition by channel order by month), 0) as revenue_growth from monthly order by channel, month";
    const growthRows = await rowsOf(
      compileQuery({ metrics: ['revenue_growth'], dimensions: ['channel', 'month'] }, model).sql,
    );
    expect(same(growthRows, await rowsOf(growth))).toBe(true);
  });

  const balanceModel: SemanticModel = {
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
    dimensions: [
      { name: 'month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' },
      { name: 'region', table: 'balances', column: 'region', kind: 'categorical' },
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
    ],
  };

  it('keeps the last snapshot of each month for a semi-additive metric', async () => {
    const gold =
      "with latest as (select date_trunc('month', snapshot_date) as month, max(snapshot_date) as d from balances group by 1) select l.month, sum(b.balance) as balance from latest l join balances b on b.snapshot_date = l.d group by l.month order by l.month";
    const compiled = compileQuery({ metrics: ['balance'], dimensions: ['month'] }, balanceModel);
    const rows = await rowsOf(compiled.sql);
    expect(same(rows, await rowsOf(gold))).toBe(true);
    expect(rows.map((row) => Number(row.balance)).sort((a, b) => a - b)).toEqual([690, 717]);
  });

  it('takes the latest snapshot per non-time group for a semi-additive metric', async () => {
    const gold =
      'with latest as (select region, max(snapshot_date) as d from balances group by 1) select l.region, sum(b.balance) as balance from latest l join balances b on b.region = l.region and b.snapshot_date = l.d group by l.region order by l.region';
    const compiled = compileQuery({ metrics: ['balance'], dimensions: ['region'] }, balanceModel);
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });

  it('takes the latest snapshot overall when no dimension is requested', async () => {
    const gold = 'select sum(balance) as balance from balances where snapshot_date = (select max(snapshot_date) from balances)';
    const compiled = compileQuery({ metrics: ['balance'] }, balanceModel);
    const rows = await rowsOf(compiled.sql);
    expect(same(rows, await rowsOf(gold))).toBe(true);
    expect(Number(rows[0]?.balance)).toBe(717);
  });

  it('orders top channels by a derived metric descending and limits after sorting', async () => {
    const compiled = compileQuery(
      { metrics: ['net_revenue'], dimensions: ['channel'], orderBy: [{ field: 'net_revenue', direction: 'desc' }], limit: 1 },
      salesModel,
    );
    const rows = await rowsOf(compiled.sql);
    expect(rows.map((row) => row.channel)).toEqual(['web']);
    expect(Number(rows[0]?.net_revenue)).toBeCloseTo(174.6, 5);
  });

  it('applies having to a ratio metric and orders the surviving groups', async () => {
    const gold =
      "with per_segment as (select c.segment as segment, sum(o.amount) filter (where o.status = 'completed') / count(o.order_id) as aov from orders o join customers c on o.customer_id = c.customer_id group by c.segment) select segment, aov from per_segment where aov > 7 order by aov desc";
    const compiled = compileQuery(
      {
        metrics: ['aov'],
        dimensions: ['segment'],
        having: [{ metric: 'aov', op: '>', value: 7 }],
        orderBy: [{ field: 'aov', direction: 'desc' }],
      },
      salesModel,
    );
    const rows = await rowsOf(compiled.sql);
    expect(rows.map((row) => row.segment)).toEqual(['enterprise', 'smb']);
    expect(same(rows, await rowsOf(gold))).toBe(true);
  });

  it('combines a two-hop join with ordering and a limit', async () => {
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['zone'], orderBy: [{ field: 'revenue', direction: 'desc' }], limit: 1 },
      salesModel,
    );
    const rows = await rowsOf(compiled.sql);
    expect(rows.map((row) => row.zone)).toEqual(['zone_2']);
  });

  it('orders a cumulative window newest first and sorts top regions by a ratio', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'cumulative', name: 'rolling_revenue', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 3 },
      ],
    };
    const rolling = compileQuery(
      { metrics: ['rolling_revenue'], dimensions: ['month'], orderBy: [{ field: 'month', direction: 'desc' }] },
      model,
    );
    const rollingRows = await rowsOf(rolling.sql);
    const months = rollingRows.map((row) => String(row.month));
    expect(months).toEqual([...months].sort().reverse());

    const top = compileQuery(
      { metrics: ['aov'], dimensions: ['region'], orderBy: [{ field: 'aov', direction: 'desc' }], limit: 2 },
      salesModel,
    );
    const topRows = await rowsOf(top.sql);
    expect(topRows).toHaveLength(2);
    const values = topRows.map((row) => Number(row.aov));
    expect(values[0]).toBeGreaterThanOrEqual(values[1] as number);
  });

  it("re-grains a time dimension per query for revenue and cumulatives", async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: "cumulative", name: "rolling_revenue", input: "revenue", orderBy: "month", frame: "trailing", window: 3 },
      ],
    };
    const quarterly = compileQuery(
      { metrics: ["revenue"], dimensions: ["month"], timeGrain: { month: "quarter" } },
      model,
    );
    const gold =
      "select date_trunc('quarter', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1 order by month";
    expect(same(await rowsOf(quarterly.sql), await rowsOf(gold))).toBe(true);
    const ytd = compileQuery(
      { metrics: ["ytd_revenue"], dimensions: ["month"], timeGrain: { month: "quarter" } },
      model,
    );
    const ytdGold =
      "with q as (select date_trunc('quarter', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1) select month, sum(revenue) over (order by month rows between unbounded preceding and current row) as ytd_revenue from q order by month";
    expect(same(await rowsOf(ytd.sql), await rowsOf(ytdGold))).toBe(true);
  });


  it("applies a metric filter on a related table through an inner join", async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: "simple",
          name: "enterprise_revenue",
          table: "orders",
          aggregation: "sum",
          column: "amount",
          filter: [
            { column: "status", op: "=", value: "completed" },
            { column: "customers.segment", op: "=", value: "enterprise" },
          ],
          grain: ["order_id"],
          additivity: "additive",
        },
      ],
    };
    const compiled = compileQuery({ metrics: ["enterprise_revenue"], dimensions: ["region"] }, model);
    const gold =
      "select o.region as region, sum(o.amount) filter (where o.status = 'completed') as enterprise_revenue from orders o join customers c on o.customer_id = c.customer_id where c.segment = 'enterprise' group by o.region order by region";
    expect(compiled.sql).toContain("INNER JOIN");
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });

  it("applies named segments locally and through a remote join", async () => {
    const model: SemanticModel = {
      ...salesModel,
      segments: [
        { name: "web", predicates: [{ column: "orders.channel", op: "=", value: "web" }] },
        { name: "enterprise", predicates: [{ column: "customers.segment", op: "=", value: "enterprise" }] },
      ],
    };
    const local = compileQuery({ metrics: ["revenue"], dimensions: ["region"], segments: ["web"] }, model);
    const localGold =
      "select region, sum(amount) filter (where status = 'completed') as revenue from orders where channel = 'web' group by region order by region";
    expect(same(await rowsOf(local.sql), await rowsOf(localGold))).toBe(true);
    const remote = compileQuery({ metrics: ["revenue"], segments: ["enterprise"] }, model);
    const remoteGold =
      "select sum(o.amount) filter (where o.status = 'completed') as revenue from orders o join customers c on o.customer_id = c.customer_id where c.segment = 'enterprise'";
    expect(remote.sql).toContain("INNER JOIN");
    expect(same(await rowsOf(remote.sql), await rowsOf(remoteGold))).toBe(true);
  });
});

describe('existence filters and median aggregation', () => {
  it('answers a filter over a one-to-many table without double counting', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'revenue_with_bulk_items',
          table: 'orders',
          aggregation: 'sum',
          column: 'amount',
          filter: [{ column: 'order_items.quantity', op: '>', value: 1 }],
          grain: ['order_id'],
          additivity: 'additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['revenue_with_bulk_items'] }, model);
    expect(compiled.sql).toContain('EXISTS (SELECT 1 FROM "order_items"');
    const gold =
      'select sum(amount) as revenue_with_bulk_items from orders where order_id in (select order_id from order_items where quantity > 1)';
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
    const naive = await rowsOf(
      'select sum(o.amount) filter (where o.status = \'completed\') as revenue_with_bulk_items from orders o join order_items i on i.order_id = o.order_id where i.quantity > 1',
    );
    expect(sumOf(naive, 'revenue_with_bulk_items')).toBeGreaterThan(sumOf(await rowsOf(compiled.sql), 'revenue_with_bulk_items'));
  });

  it('runs a filter on two one-to-many tables as two existence checks', async () => {
    await engine.run(
      'CREATE TABLE payments AS SELECT order_id * 10 + 1 AS payment_id, order_id, 1.0 AS amount FROM orders UNION ALL SELECT order_id * 10 + 2, order_id, 2.0 FROM orders WHERE order_id % 2 = 0',
    );
    await engine.run('CREATE TABLE shipments AS SELECT order_id AS shipment_id, order_id FROM orders WHERE order_id % 2 = 0');
    const model: SemanticModel = {
      ...salesModel,
      tables: [
        ...salesModel.tables,
        {
          name: 'payments',
          columns: [
            { name: 'payment_id', type: 'number' },
            { name: 'order_id', type: 'number' },
            { name: 'amount', type: 'number' },
          ],
        },
        {
          name: 'shipments',
          columns: [
            { name: 'shipment_id', type: 'number' },
            { name: 'order_id', type: 'number' },
          ],
        },
      ],
      relationships: [
        ...salesModel.relationships,
        { from: 'payments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
        { from: 'shipments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
      ],
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'paid_shipped_revenue',
          table: 'orders',
          aggregation: 'sum',
          column: 'amount',
          filter: [
            { column: 'payments.order_id', op: 'is not null' },
            { column: 'shipments.order_id', op: 'is not null' },
          ],
          grain: ['order_id'],
          additivity: 'additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['paid_shipped_revenue'] }, model);
    expect(compiled.sql).toContain('EXISTS (SELECT 1 FROM "payments"');
    expect(compiled.sql).toContain('EXISTS (SELECT 1 FROM "shipments"');
    const gold =
      'select sum(o.amount) as paid_shipped_revenue from orders o where exists (select 1 from payments p where p.order_id = o.order_id) and exists (select 1 from shipments s where s.order_id = o.order_id)';
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });

  it('computes a median equal to the hand-written median', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'median_amount',
          table: 'orders',
          aggregation: 'median',
          column: 'amount',
          grain: ['order_id'],
          additivity: 'non_additive',
        },
      ],
    };
    const compiled = compileQuery({ metrics: ['median_amount'], dimensions: ['region'] }, model);
    expect(compiled.sql).toContain('median("amount")');
    const gold = 'select region, median(amount) as median_amount from orders group by region order by region';
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });
});

describe('share metrics and correlated aggregate filters', () => {
  it('computes a share of a total equal to the hand-written window ratio', async () => {
    const model: SemanticModel = {
      ...salesModel,
      metrics: [...salesModel.metrics, { kind: 'share', name: 'revenue_share', input: 'revenue' }],
    };
    const compiled = compileQuery({ metrics: ['revenue_share'], dimensions: ['region'] }, model);
    expect(compiled.sql).toContain('sum("revenue_share__in") over ()');
    const gold =
      "select region, sum(amount) filter (where status = 'completed') / sum(sum(amount) filter (where status = 'completed')) over () as revenue_share from orders group by region order by region";
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
  });

  it('counts the orders whose remittances do not reconcile with the order amount', async () => {
    await engine.run(
      'CREATE OR REPLACE TABLE remittances (remittance_id INTEGER, order_id INTEGER, amount DECIMAL(12,2), channel VARCHAR)',
    );
    await engine.run(
      "INSERT INTO remittances SELECT order_id * 10 + 1, order_id, amount, 'bank' FROM orders WHERE order_id <= 30 UNION ALL SELECT order_id * 10 + 2, order_id, 0.05, 'bank' FROM orders WHERE order_id IN (5, 17)",
    );
    const model: SemanticModel = {
      ...salesModel,
      tables: [
        ...salesModel.tables,
        {
          name: 'remittances',
          columns: [
            { name: 'remittance_id', type: 'number' },
            { name: 'order_id', type: 'number' },
            { name: 'amount', type: 'number' },
            { name: 'channel', type: 'string' },
          ],
        },
      ],
      relationships: [
        ...salesModel.relationships,
        { from: 'remittances', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
      ],
      metrics: [
        ...salesModel.metrics,
        {
          kind: 'simple',
          name: 'mismatched_orders',
          table: 'orders',
          aggregation: 'count',
          column: 'order_id',
          filter: [
            { column: 'remittances.order_id', op: 'is not null' },
            {
              kind: 'aggregate',
              aggregation: 'sum',
              column: 'remittances.amount',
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
    const compiled = compileQuery({ metrics: ['mismatched_orders'] }, model);
    expect(compiled.sql).toContain('abs((SELECT sum("remittances"."amount") FROM "remittances"');
    const gold =
      'select count(*) as mismatched_orders from orders o join (select order_id, sum(amount) as paid from remittances group by 1) r on r.order_id = o.order_id where abs(o.amount - r.paid) > 0.01';
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
    expect(Number((await rowsOf(compiled.sql))[0]?.mismatched_orders)).toBe(2);
  });
});

describe('set operations and general window plans', () => {
  it('executes a union over two reads and matches the hand-written union', async () => {
    const left: PlanNode = {
      kind: 'read',
      id: 'u_left',
      table: 'orders',
      predicates: [{ table: 'orders', column: 'amount', op: '>', value: 200 }],
      outputs: ['region', 'amount'],
    };
    const right: PlanNode = {
      kind: 'read',
      id: 'u_right',
      table: 'orders',
      predicates: [{ table: 'orders', column: 'amount', op: '<', value: 50 }],
      outputs: ['region', 'amount'],
    };
    const plan: PlanNode = { kind: 'setOp', id: 'u_root', op: 'union', all: false, left, right, outputs: ['region', 'amount'] };
    const sql = renderSqlPlan(lowerPlan(plan, ['region', 'amount']));
    const gold = 'select region, amount from orders where amount > 200 union select region, amount from orders where amount < 50';
    expect(same(await rowsOf(sql), await rowsOf(gold))).toBe(true);
  });

  it('executes a vectorised window over a planned read and matches hand-written rank', async () => {
    const plan: PlanNode = {
      kind: 'window',
      id: 'w_root',
      input: { kind: 'read', id: 'w_read', table: 'orders', predicates: [], outputs: ['region', 'amount'] },
      alias: 'ranked',
      spec: { fn: 'rank', partitionBy: ['region'], orderBy: [{ column: 'amount', direction: 'desc' }] },
      outputs: ['region', 'amount', 'ranked'],
    };
    const sql = renderSqlPlan(lowerPlan(plan, ['region', 'amount', 'ranked']));
    const gold = 'select region, amount, rank() over (partition by region order by amount desc) as ranked from orders';
    expect(same(await rowsOf(sql), await rowsOf(gold))).toBe(true);
  });
});

describe('multi-stage expressions in DuckDB', () => {
  const multiModel: SemanticModel = {
    ...salesModel,
    dimensions: [
      ...salesModel.dimensions,
      {
        name: 'amount_band',
        table: 'orders',
        kind: 'categorical',
        expr: "case when amount >= 25 then 'high' when amount >= 15 then 'medium' else 'low' end",
      },
    ],
    metrics: [
      ...salesModel.metrics,
      { kind: 'time_shift', name: 'revenue_prev_month', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' },
      { kind: 'rank', name: 'channel_rank', input: 'revenue', partitionBy: ['region'], direction: 'desc' },
    ],
  };

  it('groups by a derived dimension and matches the hand-written case', async () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['amount_band'] }, multiModel);
    const gold =
      "select case when amount >= 25 then 'high' when amount >= 15 then 'medium' else 'low' end as amount_band, sum(amount) filter (where status = 'completed') as revenue from orders group by 1";
    const rows = await rowsOf(compiled.sql);
    expect(same(rows, await rowsOf(gold))).toBe(true);
    expect(rows.length).toBeGreaterThanOrEqual(2);
  });

  it('applies a per-metric inner filter without filtering the other metric', async () => {
    const compiled = compileQuery(
      {
        metrics: ['revenue', 'orders'],
        dimensions: ['region'],
        metricFilters: { revenue: [{ column: 'orders.channel', op: '=', value: 'web' }] },
      },
      multiModel,
    );
    const gold =
      "select region, sum(amount) filter (where status = 'completed' and channel = 'web') as revenue, count(order_id) as orders from orders group by region";
    expect(same(await rowsOf(compiled.sql), await rowsOf(gold))).toBe(true);
    const unfiltered = await rowsOf(
      compileQuery({ metrics: ['revenue', 'orders'], dimensions: ['region'] }, multiModel).sql,
    );
    expect(same(await rowsOf(compiled.sql), unfiltered)).toBe(false);
  });

  it('honours a grain override structurally while preserving additive totals', async () => {
    const base = compileQuery({ metrics: ['revenue'], dimensions: ['region'] }, multiModel);
    const overridden = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], metricGrain: { revenue: ['order_id', 'channel'] } },
      multiModel,
    );
    expect(overridden.sql).toContain('GROUP BY "order_id", "channel", "region"');
    expect(base.sql).not.toContain('"channel", "region"');
    expect(same(await rowsOf(base.sql), await rowsOf(overridden.sql))).toBe(true);
  });

  it('shifts a metric by one calendar month and matches lag over dense months', async () => {
    const compiled = compileQuery({ metrics: ['revenue', 'revenue_prev_month'], dimensions: ['month'] }, multiModel);
    const gold =
      "with monthly as (select date_trunc('month', order_date) as month, sum(amount) filter (where status = 'completed') as revenue from orders group by 1) select month, revenue, lag(revenue) over (order by month) as revenue_prev_month from monthly";
    const rows = await rowsOf(compiled.sql);
    expect(rows.length).toBe(5);
    expect(same(rows, await rowsOf(gold))).toBe(true);
  });

  it('leaves a gap period NULL rather than reading the previous existing row', async () => {
    await engine.run(
      "create or replace table gap_sales as select * from (values (DATE '2026-01-10', 10), (DATE '2026-02-12', 20), (DATE '2026-04-15', 30)) t(sold_on, amount)",
    );
    const gapModel: SemanticModel = {
      name: 'gap',
      tables: [{ name: 'gap_sales', columns: [{ name: 'sold_on', type: 'date' }, { name: 'amount', type: 'number' }] }],
      relationships: [],
      dimensions: [{ name: 'month', table: 'gap_sales', column: 'sold_on', kind: 'time', grain: 'month' }],
      metrics: [
        { kind: 'simple', name: 'revenue', table: 'gap_sales', aggregation: 'sum', column: 'amount', grain: ['sold_on'], additivity: 'additive' },
        { kind: 'time_shift', name: 'revenue_prev_month', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' },
      ],
    };
    const compiled = compileQuery({ metrics: ['revenue', 'revenue_prev_month'], dimensions: ['month'] }, gapModel);
    const gold =
      "with agg as (select date_trunc('month', sold_on) as month, sum(amount) as revenue from gap_sales group by 1) select cur.month, cur.revenue, prev.revenue as revenue_prev_month from agg cur left join agg prev on prev.month = cur.month - INTERVAL 1 MONTH order by 1";
    const rows = await rowsOf(compiled.sql);
    expect(same(rows, await rowsOf(gold))).toBe(true);
    const april = rows.find((row) => String(row.month).startsWith('2026-04'));
    expect(april?.revenue_prev_month).toBeNull();
    const lagged = await rowsOf(
      "with agg as (select date_trunc('month', sold_on) as month, sum(amount) as revenue from gap_sales group by 1) select month, lag(revenue) over (order by month) as revenue_prev_month from agg order by 1",
    );
    expect(lagged.find((row) => String(row.month).startsWith('2026-04'))?.revenue_prev_month).toBe(20);
  });

  it('filters groups to the top two ranked channels per region', async () => {
    const compiled = compileQuery(
      {
        metrics: ['revenue', 'channel_rank'],
        dimensions: ['region', 'channel'],
        having: [{ metric: 'channel_rank', op: '<=', value: 2 }],
        orderBy: [{ field: 'region', direction: 'asc' }, { field: 'revenue', direction: 'desc' }],
      },
      multiModel,
    );
    const gold =
      "with per_group as (select region, channel, sum(amount) filter (where status = 'completed') as revenue from orders group by 1, 2), ranked as (select region, channel, revenue, rank() over (partition by region order by revenue desc) as channel_rank from per_group) select region, channel, revenue, channel_rank from ranked where channel_rank <= 2 order by region asc, revenue desc";
    const rows = await rowsOf(compiled.sql);
    expect(same(rows, await rowsOf(gold))).toBe(true);
    expect(rows.every((row) => Number(row.channel_rank) <= 2)).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
  });
});
