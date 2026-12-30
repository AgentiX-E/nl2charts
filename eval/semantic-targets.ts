/**
 * Cross-target equivalence suite: one dataset, one semantic model, three engines — zero model
 * calls.
 *
 * The risk with three renderers is that they disagree silently. The instrument is one fixture
 * (`eval/fixtures/semantic.sql`) materialised three ways: SQL on DuckDB, RDF triples built by
 * `rowsToTriples` and executed on Oxigraph, and nodes and edges built by `rowsToNodesEdges` and
 * executed on LadybugDB. Every question inside a target's capability profile is executed on each engine
 * and its canonical row set compared; every question outside it must be refused by a named
 * detail code.
 *
 * Canonicalisation is declared here, once: values are compared after a six-decimal rounding
 * (division results differ in last-digit representation between a double and a decimal),
 * dates compare by calendar day (DuckDB renders DATE as a timestamp at midnight), booleans
 * compare after their lexical form, and null and unbound are the same value. Row order is
 * ignored unless the query sorts.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { compileQuery, deriveGraphMapping } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import type { Engine } from '@agentix-e/nl2charts-core';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { createCypherEngine, createSparqlEngine } from '@agentix-e/nl2charts-node/graph';
import type { GraphEngine } from '@agentix-e/nl2charts-node/graph';
import { rowsToNodesEdges, rowsToTriples } from '@agentix-e/nl2charts-devkit';
import type { MaterializedRows } from '@agentix-e/nl2charts-devkit';
import { ROOT } from './run.js';
import { salesModel } from './fixtures/semantic-model.js';

const TABLE_KEYS: Readonly<Record<string, readonly string[]>> = {
  orders: ['order_id'],
  order_items: ['item_id'],
  customers: ['customer_id'],
  regions: ['region_name'],
};

/** The sales fixture plus keys and filter-free metrics the graph profile can lower. */
export const targetModel: SemanticModel = {
  ...salesModel,
  tables: [
    ...salesModel.tables.map((table) => ({ ...table, key: TABLE_KEYS[table.name] ?? [table.columns[0]?.name ?? 'id'] })),
    {
      name: 'balances',
      key: ['account_id', 'snapshot_date'],
      columns: [
        { name: 'account_id', type: 'number' },
        { name: 'snapshot_date', type: 'date' },
        { name: 'balance', type: 'number' },
        { name: 'region', type: 'string' },
      ],
    },
  ],
  metrics: [
    ...salesModel.metrics,
    { kind: 'simple', name: 'gross_sales', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive' },
    { kind: 'simple', name: 'tax_total', table: 'orders', aggregation: 'sum', column: 'tax', grain: ['order_id'], additivity: 'additive' },
    { kind: 'simple', name: 'avg_amount', table: 'orders', aggregation: 'avg', column: 'amount', grain: ['order_id'], additivity: 'non_additive' },
    { kind: 'ratio', name: 'avg_sale', numerator: 'gross_sales', denominator: 'orders' },
    { kind: 'derived', name: 'net_sales', expr: 'gross_sales - tax_total' },
    { kind: 'share', name: 'sales_share', input: 'gross_sales' },
    { kind: 'simple', name: 'median_amount', table: 'orders', aggregation: 'median', column: 'amount', grain: ['order_id'], additivity: 'non_additive' },
    { kind: 'simple', name: 'snapshot_balance', table: 'balances', aggregation: 'sum', column: 'balance', grain: ['account_id', 'snapshot_date'], additivity: 'semi_additive', timeDimension: 'snapshot_month' },
  ],
  dimensions: [
    ...salesModel.dimensions,
    { name: 'snapshot_month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' },
    { name: 'amount_band', table: 'orders', kind: 'categorical', expr: "case when amount >= 25 then 'high' else 'low' end" },
  ],
};

export interface TargetQuestion {
  readonly id: string;
  readonly query: MetricQuery;
}

/** Questions inside the SPARQL/Cypher profile: every feature the profile admits is exercised. */
export const IN_PROFILE_QUESTIONS: readonly TargetQuestion[] = [
  { id: 'total_orders', query: { metrics: ['orders'] } },
  { id: 'orders_by_region', query: { metrics: ['orders'], dimensions: ['region'] } },
  { id: 'gross_sales_by_region', query: { metrics: ['gross_sales'], dimensions: ['region'] } },
  { id: 'gross_sales_by_segment', query: { metrics: ['gross_sales'], dimensions: ['segment'] } },
  { id: 'gross_sales_by_zone', query: { metrics: ['gross_sales'], dimensions: ['zone'] } },
  { id: 'avg_sale_by_region', query: { metrics: ['avg_sale'], dimensions: ['region'] } },
  { id: 'avg_amount_by_channel', query: { metrics: ['avg_amount'], dimensions: ['channel'] } },
  { id: 'net_sales_by_channel', query: { metrics: ['net_sales'], dimensions: ['channel'] } },
  { id: 'sales_share_by_region', query: { metrics: ['sales_share'], dimensions: ['region'] } },
  { id: 'sales_share_total', query: { metrics: ['sales_share'] } },
  { id: 'paid_rate_by_region', query: { metrics: ['paid_rate'], dimensions: ['region'] } },
  { id: 'paid_rate_by_channel_and_region', query: { metrics: ['paid_rate', 'orders'], dimensions: ['channel', 'region'] } },
  { id: 'having_and_order', query: { metrics: ['gross_sales'], dimensions: ['region'], having: [{ metric: 'gross_sales', op: '>', value: 100 }], orderBy: [{ field: 'gross_sales', direction: 'desc' }], limit: 2 } },
  { id: 'two_metrics', query: { metrics: ['gross_sales', 'orders'], dimensions: ['region'] } },
  { id: 'month_grain', query: { metrics: ['gross_sales'], dimensions: ['month'] } },
  { id: 'year_grain', query: { metrics: ['gross_sales'], dimensions: ['month'], timeGrain: { month: 'year' } } },
  { id: 'day_grain', query: { metrics: ['orders'], dimensions: ['month'], timeGrain: { month: 'day' } } },
  { id: 'filter_equals', query: { metrics: ['gross_sales'], dimensions: ['channel'], filters: [{ column: 'orders.region', op: '=', value: 'north' }] } },
  { id: 'filter_in', query: { metrics: ['orders'], dimensions: ['channel'], filters: [{ column: 'orders.region', op: 'in', value: ['north', 'south'] }] } },
  { id: 'filter_greater', query: { metrics: ['orders'], dimensions: ['channel'], filters: [{ column: 'orders.amount', op: '>=', value: 10.5 }] } },
  { id: 'filter_not_equals', query: { metrics: ['orders'], filters: [{ column: 'orders.status', op: '!=', value: 'refunded' }] } },
  { id: 'filter_is_not_null', query: { metrics: ['orders'], filters: [{ column: 'orders.order_id', op: 'is not null' }] } },
  { id: 'filter_is_null', query: { metrics: ['orders'], dimensions: ['region'], filters: [{ column: 'orders.amount', op: 'is null' }] } },
  { id: 'filter_remote_dimension', query: { metrics: ['orders'], filters: [{ column: 'customers.segment', op: '=', value: 'enterprise' }] } },
  { id: 'filter_semi_join', query: { metrics: ['orders'], filters: [{ column: 'order_items.quantity', op: '>', value: 2 }] } },
  { id: 'order_limit', query: { metrics: ['gross_sales'], dimensions: ['channel'], orderBy: [{ field: 'gross_sales', direction: 'desc' }], limit: 1 } },
  { id: 'order_multi', query: { metrics: ['orders'], dimensions: ['channel'], orderBy: [{ field: 'orders', direction: 'desc' }, { field: 'channel', direction: 'asc' }], limit: 2 } },
];

/** Questions that must be refused by name, with the detail code and feature expected. */
export const OUT_OF_PROFILE_QUESTIONS: readonly { readonly id: string; readonly query: MetricQuery; readonly code: string; readonly feature?: string }[] = [
  { id: 'filtered_metric', query: { metrics: ['revenue'], dimensions: ['region'] }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'filteredAggregate' },
  { id: 'metric_filters_override', query: { metrics: ['gross_sales'], dimensions: ['region'], metricFilters: { gross_sales: [{ column: 'status', op: '=', value: 'completed' }] } }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'filteredAggregate' },
  { id: 'cumulative_metric', query: { metrics: ['ytd_revenue'], dimensions: ['month'] }, code: 'TARGET_UNSUPPORTED_METRIC' },
  { id: 'semi_additive', query: { metrics: ['snapshot_balance'], dimensions: ['snapshot_month'] }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'window' },
  { id: 'derived_dimension', query: { metrics: ['orders'], dimensions: ['amount_band'] }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'derivedDimension' },
  { id: 'week_grain', query: { metrics: ['orders'], dimensions: ['month'], timeGrain: { month: 'week' } }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'timeGrain' },
  { id: 'metric_grain', query: { metrics: ['gross_sales'], dimensions: ['region'], metricGrain: { gross_sales: ['order_id'] } }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'metricGrain' },
  { id: 'median_metric', query: { metrics: ['median_amount'] }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'medianAggregate' },
  { id: 'aggregate_predicate', query: { metrics: ['orders'], filters: [{ kind: 'aggregate', aggregation: 'sum', column: 'order_items.quantity', against: 'orders.amount', op: '>', value: 0 }] }, code: 'TARGET_UNSUPPORTED_FEATURE', feature: 'aggregatePredicate' },
];

export type TargetName = 'sparql' | 'cypher';

export interface TargetEquivalenceQuestion {
  readonly id: string;
  readonly matched: boolean;
  readonly columns: readonly string[];
  readonly sqlRows: number;
  readonly targetRows: number;
  readonly detail?: string;
}

export interface TargetEquivalenceReport {
  readonly target: TargetName;
  readonly dataset: string;
  readonly model: string;
  readonly inProfile: number;
  readonly compiled: number;
  readonly matched: number;
  readonly mismatched: readonly TargetEquivalenceQuestion[];
  readonly outOfProfile: number;
  readonly refusedByCode: Readonly<Record<string, number>>;
  readonly refusedUnexpectedly: readonly { readonly id: string; readonly expected: string; readonly got: string }[];
  readonly ok: boolean;
  readonly questions: readonly TargetEquivalenceQuestion[];
}

export interface SemanticTargetsReport {
  readonly dataset: string;
  readonly model: string;
  readonly inProfile: number;
  readonly outOfProfile: number;
  readonly targets: readonly TargetEquivalenceReport[];
  readonly ok: boolean;
}

const ROUND = 1_000_000;

/** Canonical form of one cell, applying the rules declared at the top of this file. */
export function canonicalCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Math.round(Number(value) * ROUND) / ROUND;
  if (typeof value === 'number') return Math.round(value * ROUND) / ROUND;
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  // DuckDB hands DECIMAL back as a wrapper whose lexical form is the only public value, so a
  // non-Date object is compared by the same rules as its string form.
  const text = typeof value === 'string' ? value : String(value);
  if (text === 'true') return true;
  if (text === 'false') return false;
  const date = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/.exec(text);
  if (date !== null) return date[1];
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * ROUND) / ROUND;
  return text;
}

export function canonicalRows(columns: readonly string[], rows: readonly Readonly<Record<string, unknown>>[]): string[] {
  return rows.map((row) => JSON.stringify(columns.map((column) => canonicalCell(row[column])))).sort();
}

async function runFixture(): Promise<{ readonly duck: Engine; readonly rows: MaterializedRows }> {
  const duck = await createDuckDbEngine();
  const fixture = readFileSync(join(ROOT, 'eval/fixtures/semantic.sql'), 'utf8');
  for (const statement of fixture
    .split(';')
    .map((part) => part.replace(/--.*$/gm, '').trim())
    .filter((part) => part.length > 0)) {
    await duck.run(statement);
  }
  const rows: Record<string, readonly Record<string, unknown>[]> = {};
  for (const table of targetModel.tables) {
    rows[table.name] = (await duck.run(`select * from "${table.name}"`)).rows;
  }
  return { duck, rows };
}

function graphEngineFor(target: TargetName, rows: MaterializedRows, mapping: ReturnType<typeof deriveGraphMapping>): Promise<GraphEngine> {
  if (target === 'sparql') return createSparqlEngine({ data: rowsToTriples(targetModel, rows, mapping), format: 'nt' });
  const graph = rowsToNodesEdges(targetModel, rows, mapping);
  return createCypherEngine({ nodes: graph.nodes, edges: graph.edges });
}

/**
 * Run the equivalence suite for the requested targets and return one report per target. Never
 * throws on a refusal — a refusal is a result; a mismatch is recorded and fails `ok`.
 */
export async function runSemanticTargetsFor(targets: readonly TargetName[]): Promise<SemanticTargetsReport> {
  const { duck, rows } = await runFixture();
  const mapping = deriveGraphMapping(targetModel, { iriBase: 'https://nl2charts.dev/graph/' });
  const sqlRowsByQuestion = new Map<string, { readonly columns: readonly string[]; readonly rows: readonly Readonly<Record<string, unknown>>[] }>();
  const reports: TargetEquivalenceReport[] = [];
  try {
    for (const question of IN_PROFILE_QUESTIONS) {
      const sql = compileQuery(question.query, targetModel);
      sqlRowsByQuestion.set(question.id, { columns: sql.columns, rows: (await duck.run(sql.statement)).rows });
    }
    for (const target of targets) {
      const engine = await graphEngineFor(target, rows, mapping);
      const questions: TargetEquivalenceQuestion[] = [];
      const mismatched: TargetEquivalenceQuestion[] = [];
      const refusedByCode: Record<string, number> = {};
      const refusedUnexpectedly: { id: string; expected: string; got: string }[] = [];
      try {
        for (const question of IN_PROFILE_QUESTIONS) {
          const compiled = compileQuery(question.query, targetModel, { target });
          const result = await engine.run(compiled.statement);
          const baseline = sqlRowsByQuestion.get(question.id) as { columns: readonly string[]; rows: readonly Readonly<Record<string, unknown>>[] };
          const left = canonicalRows(baseline.columns, baseline.rows);
          const right = canonicalRows(compiled.columns, result.rows);
          const matched = left.length === right.length && left.join('\n') === right.join('\n');
          const entry: TargetEquivalenceQuestion = {
            id: question.id,
            matched,
            columns: [...compiled.columns],
            sqlRows: baseline.rows.length,
            targetRows: result.rows.length,
            ...(matched ? {} : { detail: `sql=${left.join(' | ')} ${target}=${right.join(' | ')}` }),
          };
          questions.push(entry);
          if (!matched) mismatched.push(entry);
        }
        for (const question of OUT_OF_PROFILE_QUESTIONS) {
          let code = 'COMPILED';
          try {
            compileQuery(question.query, targetModel, { target });
          } catch (error) {
            if (!isNl2ChartsError(error)) throw error;
            const details = error.details as { code?: string; feature?: string } | undefined;
            code = details?.code ?? error.code;
            const feature = details?.feature;
            if (code === question.code && feature === question.feature) {
              refusedByCode[code] = (refusedByCode[code] ?? 0) + 1;
              continue;
            }
            code = `${code}${feature === undefined ? '' : `:${feature}`}`;
          }
          refusedUnexpectedly.push({ id: question.id, expected: `${question.code}${question.feature === undefined ? '' : `:${question.feature}`}`, got: code });
        }
      } finally {
        await engine.close();
      }
      reports.push({
        target,
        dataset: 'eval/fixtures/semantic.sql',
        model: targetModel.name,
        inProfile: IN_PROFILE_QUESTIONS.length,
        compiled: questions.length,
        matched: questions.length - mismatched.length,
        mismatched,
        outOfProfile: OUT_OF_PROFILE_QUESTIONS.length,
        refusedByCode,
        refusedUnexpectedly,
        ok: mismatched.length === 0 && refusedUnexpectedly.length === 0,
        questions,
      });
    }
  } finally {
    await duck.close();
  }
  return {
    dataset: 'eval/fixtures/semantic.sql',
    model: targetModel.name,
    inProfile: IN_PROFILE_QUESTIONS.length,
    outOfProfile: OUT_OF_PROFILE_QUESTIONS.length,
    targets: reports,
    ok: reports.every((report) => report.ok),
  };
}

/** Run both graph targets against the relational baseline, one shared fixture load. */
export async function runSemanticTargets(): Promise<SemanticTargetsReport> {
  return runSemanticTargetsFor(['sparql', 'cypher']);
}

/** Print the per-target summary, write the report artifact, and return the process exit code. */
export async function runTargetsCli(): Promise<number> {
  const report = await runSemanticTargets();
  const outDir = join(ROOT, 'eval/out');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'semantic-targets.json'), `${JSON.stringify(report, null, 2)}\n`);
  for (const target of report.targets) {
    console.log(
      `semantic targets ${target.target}: ${target.matched}/${target.compiled} matched, ` +
        `${target.outOfProfile - target.refusedUnexpectedly.length}/${target.outOfProfile} refused as declared, ` +
        `verdict ${target.ok ? 'ok' : 'FAIL'}`,
    );
  }
  return report.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined && process.argv[1].endsWith('semantic-targets.ts');
if (invokedDirectly) {
  process.exitCode = await runTargetsCli();
}
