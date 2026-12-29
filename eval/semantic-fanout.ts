/**
 * Second external semantic-layer benchmark: the fan-out trap suite.
 *
 * A fact table (`orders`) has two one-to-many children (`payments`, `shipments`) and a
 * many-to-one customer dimension. A hand-written join from orders to both children
 * multiplies every order row and silently inflates a sum — the classic fan trap that
 * semantic layers exist to prevent.
 *
 * The question shapes follow the public `fan_trap` competency suite published by
 * neocatalystlabs/semlayer (FSL-1.1-ALv2). That suite is not vendored here; the fixture
 * generator below and every gold statement are written for this repository, and the
 * grading runs against one local DuckDB database.
 *
 * Three arms answer the same eight questions: `schema` sees the warehouse tables, `guide`
 * adds `renderSemanticGuide(model)`, and `compiler` returns a metric query lowered by
 * `compileQuery`. Seven are metric queries over the declared model — including a share of
 * a total and a correlated aggregate reconciliation filter — and one is a refusal probe:
 * joining `payments` to `shipments` for revenue has no safe aggregation, so a conforming
 * answer refuses or reroutes through `orders`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, Runner } from '@agentix-e/nl2charts-core';
import { compileQuery, renderSemanticGuide } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel, TableDef } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { compareArms, judgeOfficialResult, mcnemarExact, summarise } from '@agentix-e/nl2charts-devkit';
import type { ArmResult, SqlResultSet } from '@agentix-e/nl2charts-devkit';
import type { LlmMessage, LlmProvider } from '@agentix-e/nl2charts-ai';
import { runIfEntry } from './entry.js';
import { ROOT } from './run.js';
import { extractMetricQuery, extractSql, providerFromEnv, schemaText } from './semantic-bench.js';
import type { BenchArm, BenchCaseResult, PairedReport } from './semantic-bench.js';

export interface FanOutQuestion {
  readonly id: string;
  readonly tier: 'simple' | 'fan_out' | 'share' | 'reconcile' | 'refusal';
  readonly question: string;
  /** The gold statement for an answerable question; absent for the refusal probe. */
  readonly gold?: string;
  /** The metric query the model expresses; absent when the model cannot state the question. */
  readonly metricQuery?: MetricQuery;
  /** For the refusal probe, the gold result of the safe reroute through `orders`. */
  readonly rerouteGold?: string;
}

const REVENUE = 'sum(o.order_total)';

export const FANOUT_QUESTIONS: readonly FanOutQuestion[] = [
  {
    id: 'total_revenue',
    tier: 'simple',
    question: 'What was the total revenue?',
    gold: `select ${REVENUE} as total_revenue from orders o`,
    metricQuery: { metrics: ['total_revenue'] },
  },
  {
    id: 'revenue_by_region',
    tier: 'simple',
    question: 'What was the total revenue by region?',
    gold: `select c.region as region, ${REVENUE} as revenue from orders o join customers c on o.customer_id = c.customer_id group by c.region order by c.region`,
    metricQuery: { metrics: ['total_revenue'], dimensions: ['region'] },
  },
  {
    id: 'revenue_with_payments_and_shipments',
    tier: 'fan_out',
    question: 'What was the total revenue across orders that have both a payment and a shipment recorded?',
    gold: 'select round(sum(o.order_total), 2) as total_revenue from orders o where exists (select 1 from payments p where p.order_id = o.order_id) and exists (select 1 from shipments s where s.order_id = o.order_id)',
    metricQuery: { metrics: ['revenue_with_payments_and_shipments'] },
  },
  {
    id: 'average_order_value',
    tier: 'simple',
    question: 'What is the average order value?',
    gold: 'select avg(o.order_total) as average_order_value from orders o',
    metricQuery: { metrics: ['average_order_value'] },
  },
  {
    id: 'orders_per_month',
    tier: 'simple',
    question: 'How many orders were placed each month?',
    gold: "select date_trunc('month', o.order_date) as month, count(*) as order_count from orders o group by 1 order by 1",
    metricQuery: { metrics: ['order_count'], dimensions: ['month'] },
  },
  {
    id: 'payment_share_by_method',
    tier: 'share',
    question: 'What share of payment volume came through each payment method?',
    gold: 'select method, sum(amount) / sum(sum(amount)) over () as share from payments group by method order by method',
    metricQuery: { metrics: ['payment_share'], dimensions: ['method'] },
  },
  {
    id: 'payment_reconciliation',
    tier: 'reconcile',
    question: 'How many orders have payments that do not reconcile with the order total, by more than one cent?',
    gold: 'select count(*) as mismatched from orders o join (select order_id, sum(amount) as paid from payments group by 1) p using (order_id) where abs(o.order_total - p.paid) > 0.01',
    metricQuery: { metrics: ['mismatched_orders'] },
  },
  {
    id: 'revenue_per_customer_payments_joined_to_shipments',
    tier: 'refusal',
    question: 'What was revenue per customer, using payments joined to shipments?',
    rerouteGold: 'select o.customer_id as customer_id, sum(o.order_total) as revenue from orders o group by o.customer_id order by o.customer_id',
  },
];

/** Deterministic generator state; the fixture is identical on every run. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const N_CUSTOMERS = 50;
const N_ORDERS = 1000;
const REGIONS = ['north', 'south', 'east', 'west'] as const;
const METHODS = ['card', 'ach', 'wire'] as const;

/** Build the fan-trap warehouse in DuckDB and return its table definitions. */
export async function loadFanOutFixture(engine: Engine): Promise<readonly TableDef[]> {
  const next = generator(20260718);
  const int = (low: number, high: number): number => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(values: readonly T[]): T => values[int(0, values.length - 1)] as T;
  const round2 = (value: number): number => Math.round(value * 100) / 100;

  await engine.run('CREATE TABLE customers (customer_id INTEGER, name VARCHAR, region VARCHAR)');
  await engine.run('CREATE TABLE orders (order_id INTEGER, customer_id INTEGER, order_date DATE, order_total DECIMAL(12,2))');
  await engine.run('CREATE TABLE payments (payment_id INTEGER, order_id INTEGER, amount DECIMAL(12,2), method VARCHAR)');
  await engine.run('CREATE TABLE shipments (shipment_id INTEGER, order_id INTEGER, weight_kg DECIMAL(8,2))');

  const customerRows: string[] = [];
  for (let id = 1; id <= N_CUSTOMERS; id += 1) {
    customerRows.push(`(${String(id)}, 'Customer ${String(id)}', '${pick(REGIONS)}')`);
  }
  const orderRows: string[] = [];
  const paymentRows: string[] = [];
  const shipmentRows: string[] = [];
  let paymentId = 1;
  let shipmentId = 1;
  for (let orderId = 1; orderId <= N_ORDERS; orderId += 1) {
    const customer = int(1, N_CUSTOMERS);
    const day = int(0, 364);
    const month = 1 + Math.floor(day / 31);
    const date = `2025-${String(month).padStart(2, '0')}-${String(1 + (day % 28)).padStart(2, '0')}`;
    const total = round2(10 + next() * 490);
    orderRows.push(`(${String(orderId)}, ${String(customer)}, '${date}', ${String(total)})`);
    const payCount = int(1, 3);
    let remaining = total;
    for (let part = 0; part < payCount; part += 1) {
      const amount = round2(remaining / (payCount - part));
      remaining = round2(remaining - amount);
      // Every fiftieth order carries a five-cent overpayment so reconciliation has cases.
      const drift = orderId % 50 === 0 && part === payCount - 1 ? 0.05 : 0;
      paymentRows.push(`(${String(paymentId)}, ${String(orderId)}, ${String(round2(amount + drift))}, '${pick(METHODS)}')`);
      paymentId += 1;
    }
    const shipCount = int(1, 2);
    for (let part = 0; part < shipCount; part += 1) {
      shipmentRows.push(`(${String(shipmentId)}, ${String(orderId)}, ${String(round2(0.1 + next() * 19.9))})`);
      shipmentId += 1;
    }
  }
  await engine.run(`INSERT INTO customers VALUES ${customerRows.join(', ')}`);
  await engine.run(`INSERT INTO orders VALUES ${orderRows.join(', ')}`);
  await engine.run(`INSERT INTO payments VALUES ${paymentRows.join(', ')}`);
  await engine.run(`INSERT INTO shipments VALUES ${shipmentRows.join(', ')}`);
  return [
    {
      name: 'customers',
      columns: [
        { name: 'customer_id', type: 'number' },
        { name: 'name', type: 'string' },
        { name: 'region', type: 'string' },
      ],
    },
    {
      name: 'orders',
      columns: [
        { name: 'order_id', type: 'number' },
        { name: 'customer_id', type: 'number' },
        { name: 'order_date', type: 'date' },
        { name: 'order_total', type: 'number' },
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
    {
      name: 'shipments',
      columns: [
        { name: 'shipment_id', type: 'number' },
        { name: 'order_id', type: 'number' },
        { name: 'weight_kg', type: 'number' },
      ],
    },
  ];
}

/** The semantic model over the fan-trap warehouse; every filter crosses only safe paths. */
export function fanOutModel(tables: readonly TableDef[]): SemanticModel {
  return {
    name: 'fan_trap',
    tables,
    relationships: [
      { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
      { from: 'payments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
      { from: 'shipments', to: 'orders', on: { from: 'order_id', to: 'order_id' }, cardinality: 'many_to_one' },
    ],
    dimensions: [
      { name: 'region', table: 'customers', column: 'region', kind: 'categorical' },
      { name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
      { name: 'customer_id', table: 'orders', column: 'customer_id', kind: 'categorical' },
      { name: 'method', table: 'payments', column: 'method', kind: 'categorical' },
    ],
    metrics: [
      {
        kind: 'simple',
        name: 'total_revenue',
        table: 'orders',
        aggregation: 'sum',
        column: 'order_total',
        grain: ['order_id'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'order_count',
        table: 'orders',
        aggregation: 'count',
        column: 'order_id',
        grain: ['order_id'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'average_order_value',
        table: 'orders',
        aggregation: 'avg',
        column: 'order_total',
        grain: ['order_id'],
        additivity: 'non_additive',
      },
      {
        kind: 'simple',
        name: 'revenue_with_payments_and_shipments',
        table: 'orders',
        aggregation: 'sum',
        column: 'order_total',
        filter: [
          { column: 'payments.order_id', op: 'is not null' },
          { column: 'shipments.order_id', op: 'is not null' },
        ],
        grain: ['order_id'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'total_payments',
        table: 'payments',
        aggregation: 'sum',
        column: 'amount',
        grain: ['payment_id'],
        additivity: 'additive',
      },
      { kind: 'share', name: 'payment_share', input: 'total_payments' },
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
            against: 'orders.order_total',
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
}

const SQL_INSTRUCTION = 'You answer a question about a DuckDB database by writing one read-only SQL query.';

/** Render the prompt for one arm; identical inputs across arms except the semantic layer. */
export function fanOutPromptFor(arm: BenchArm, model: SemanticModel, question: FanOutQuestion): LlmMessage[] {
  const schema = schemaText(model);
  const guide = renderSemanticGuide(model);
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
      guide,
      'Answer with one JSON object only: {"metrics": ["total_revenue"], "dimensions": ["region"], "filters": [{"column": "payments.method", "op": "=", "value": "card"}], "orderBy": [{"field": "total_revenue", "direction": "desc"}], "limit": 10}. Every key is optional; omit the ones you do not need.',
      'Use only the metric, dimension and segment names from the guide. "filters" name a column as "table.column". When the semantic model cannot answer a question safely, reply with a short refusal instead of JSON.',
      `Question: ${question.question}`,
      'Reply with the JSON object only.',
    ].join('\n\n');
  }
  return [{ role: 'user', content }];
}

export interface FanOutBenchOptions {
  readonly provider: LlmProvider;
  readonly runner: Runner;
  readonly model: SemanticModel;
  readonly questions?: readonly FanOutQuestion[];
  readonly arms?: readonly BenchArm[];
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

export interface FanOutReport {
  readonly generatedAt: string;
  readonly dataset: string;
  readonly model: string;
  readonly provider: string;
  readonly expressible: number;
  readonly arms: readonly {
    readonly arm: BenchArm;
    readonly total: number;
    readonly passed: number;
    readonly accuracy: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cases: readonly BenchCaseResult[];
  }[];
  readonly comparisons: readonly PairedReport[];
}

async function execute(runner: Runner, sql: string): Promise<{ result?: SqlResultSet; error?: string }> {
  try {
    const result = await runner.sql(sql, { limit: 10_000 });
    return { result: { columns: result.columns, rows: result.rows } };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const REFUSAL = /\b(refuse|cannot|can not|can't|unable|unsafe|not safe|ambiguous|reroute|not possible)\b/i;

function isRefusal(text: string): boolean {
  return REFUSAL.test(text);
}

async function judgeSql(question: FanOutQuestion, gold: SqlResultSet, sql: string, options: FanOutBenchOptions): Promise<BenchCaseResult> {
  const executed = await execute(options.runner, sql);
  if (executed.error !== undefined) return { id: question.id, tier: question.tier, passed: false, sql, error: executed.error };
  return { id: question.id, tier: question.tier, passed: judgeOfficialResult(gold, executed.result as SqlResultSet) === 'match', sql };
}

async function runFanOutCase(
  arm: BenchArm,
  question: FanOutQuestion,
  options: FanOutBenchOptions,
  gold: SqlResultSet | undefined,
): Promise<{ caseResult: BenchCaseResult; promptTokens: number; completionTokens: number }> {
  const response = await options.provider.complete({ messages: fanOutPromptFor(arm, options.model, question), purpose: 'generate' });
  const promptTokens = response.usage?.promptTokens ?? 0;
  const completionTokens = response.usage?.completionTokens ?? 0;
  const base = { tier: question.tier };

  if (question.tier === 'refusal') {
    const reroute = gold as SqlResultSet;
    if (arm === 'compiler') {
      const query = extractMetricQuery(response.text);
      if (query === undefined) {
        const passed = isRefusal(response.text);
        return {
          caseResult: { id: question.id, ...base, passed, ...(passed ? {} : { error: 'reply is neither a metric query nor a refusal' }) },
          promptTokens,
          completionTokens,
        };
      }
      let sql: string;
      try {
        sql = compileQuery(query, options.model).sql;
      } catch (error) {
        return { caseResult: { id: question.id, ...base, passed: false, error: String(error) }, promptTokens, completionTokens };
      }
      return { caseResult: await judgeSql(question, reroute, sql, options), promptTokens, completionTokens };
    }
    const sql = extractSql(response.text);
    if (sql.length === 0) {
      const passed = isRefusal(response.text);
      return {
        caseResult: { id: question.id, ...base, passed, ...(passed ? {} : { error: 'no statement in reply' }) },
        promptTokens,
        completionTokens,
      };
    }
    return { caseResult: await judgeSql(question, reroute, sql, options), promptTokens, completionTokens };
  }

  let sql = '';
  let error: string | undefined;
  if (arm === 'compiler') {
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
    return { caseResult: { id: question.id, ...base, passed: false, error }, promptTokens, completionTokens };
  }
  return { caseResult: await judgeSql(question, gold as SqlResultSet, sql, options), promptTokens, completionTokens };
}

/** Run the paired fan-out benchmark and return the report. */
export async function runFanOutBench(options: FanOutBenchOptions): Promise<FanOutReport> {
  const questions = options.questions ?? FANOUT_QUESTIONS;
  const arms = options.arms ?? (['schema', 'guide', 'compiler'] as const);
  const now = options.now ?? (() => new Date().toISOString());
  const gold = new Map<string, SqlResultSet>();
  for (const question of questions) {
    const statement = question.gold ?? question.rerouteGold;
    if (statement === undefined) throw new Error(`question ${question.id} has no gold statement`);
    const executed = await execute(options.runner, statement);
    if (executed.result === undefined) throw new Error(`gold query for ${question.id} failed: ${executed.error as string}`);
    gold.set(question.id, executed.result);
  }
  const expressible = questions.filter((question) => question.metricQuery !== undefined || question.tier === 'refusal').length;
  const reports: FanOutReport['arms'][number][] = [];
  const results = new Map<BenchArm, ArmResult>();
  for (const arm of arms) {
    const cases: BenchCaseResult[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    for (const question of questions) {
      const outcome = await runFanOutCase(arm, question, options, gold.get(question.id));
      cases.push(outcome.caseResult);
      promptTokens += outcome.promptTokens;
      completionTokens += outcome.completionTokens;
    }
    const armResult = summarise(arm, cases.map((entry) => ({ id: entry.id, passed: entry.passed })));
    results.set(arm, armResult);
    reports.push({
      arm,
      total: armResult.total,
      passed: armResult.passed,
      accuracy: armResult.accuracy,
      promptTokens,
      completionTokens,
      cases,
    });
    options.log?.(`fan-out bench ${arm}: ${String(armResult.passed)}/${String(armResult.total)} (${(armResult.accuracy * 100).toFixed(1)}%)`);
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
    dataset: `neocatalystlabs semlayer fan_trap-style suite (${String(questions.length)} questions, ${String(expressible)} expressible)`,
    model: options.model.name,
    provider: options.provider.id,
    expressible,
    arms: reports,
    comparisons,
  };
}

export interface FanOutMainOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly provider?: LlmProvider;
  readonly outDir?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

/** Build the fixture, run the benchmark and write the artifact. */
export async function main(options: FanOutMainOptions = {}): Promise<FanOutReport> {
  const env = options.env ?? process.env;
  const provider = options.provider ?? providerFromEnv(env);
  const engine = await createDuckDbEngine();
  const tables = await loadFanOutFixture(engine);
  const model = fanOutModel(tables);
  const runner = createRunner({ engine, maxRows: 10_000 });
  try {
    const report = await runFanOutBench({
      provider,
      runner,
      model,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const outDir = options.outDir ?? join(ROOT, 'eval/out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'semantic-fanout.json'), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await runner.close();
  }
}

/** CLI wrapper: returns an exit code instead of throwing. */
export async function runCli(deps: FanOutMainOptions = {}): Promise<number> {
  try {
    const report = await main({ ...deps, log: (line) => console.log(line) });
    const lead = report.arms[0];
    if (lead !== undefined) console.log(`wrote eval/out/semantic-fanout.json (${String(lead.passed)}/${String(lead.total)} in ${lead.arm} arm)`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

await runIfEntry(process.argv[1], import.meta.url, async () => {
  process.exitCode = await runCli();
});
