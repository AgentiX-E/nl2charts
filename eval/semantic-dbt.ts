/**
 * External semantic-layer benchmark: the dbt Labs ACME Insurance question set.
 *
 * dbt labs publishes a semantic-layer benchmark pairing eleven business questions with gold
 * SQL against the ACME Insurance warehouse (`dbt-labs/semantic-layer-llm-benchmarking` and
 * `dbt-labs/dbt-llm-sl-bench`). This module ports that question set onto a local DuckDB copy
 * of the warehouse so the semantic layer can be measured on someone else's questions rather
 * than only on questions written alongside the compiler.
 *
 * The semantic model is a faithful translation of the dbt semantic models for the entities
 * these questions touch: shared primary entities become one-to-one relationships, foreign
 * entities become many-to-one relationships, dbt dimensions become dimensions, and dbt
 * measures become metrics. Nothing in the model is tuned to a question except the metric
 * filters that express a measure's entity constraint (`premium` rows exist for the amount),
 * which the model states as a filter on the related table.
 *
 * Three arms answer the same eleven questions on the same DuckDB database:
 * `schema` sees the warehouse tables, `guide` adds `renderSemanticGuide(model)`, and
 * `compiler` returns a metric query lowered by `compileQuery`. Every answer is graded by
 * executing it against the gold statement with the official result-set comparison.
 *
 * One question — average time to settle a claim — measures a duration between two dates on
 * each claim row; the model states it as an expression metric over `date_diff`, so all eleven
 * published questions have a metric query.
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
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

export interface DbtQuestion {
  readonly id: string;
  readonly question: string;
  readonly gold: string;
  /** The metric query the model expresses for this question; absent when the model cannot express it. */
  readonly metricQuery?: MetricQuery;
}

/**
 * The eleven ACME questions as dbt labs publishes them. The gold statements are copied from
 * `benchmark_questions.ttl` with one DuckDB-only spelling change: `DATEDIFF("day", a, b)` is
 * `date_diff('day', a, b)` on DuckDB. Question order follows the published challenge table.
 */
export const DB_QUESTIONS: readonly DbtQuestion[] = [
  {
    id: 'policies_per_policy_holder',
    question: 'How many policies does each policy holder have by policy holder id?',
    gold: "select party_identifier, count(policy.policy_number) as no_of_policies from agreement_party_role join policy on agreement_party_role.agreement_identifier = policy.policy_identifier where agreement_party_role.party_role_code = 'PH' group by party_identifier order by party_identifier",
    metricQuery: { metrics: ['policies'], dimensions: ['party_identifier'], segments: ['policy_holder'] },
  },
  {
    id: 'total_policies',
    question: 'How many policies do we have?',
    gold: 'SELECT COUNT(*) AS no_of_policy FROM policy',
    metricQuery: { metrics: ['policies'] },
  },
  {
    id: 'total_claims',
    question: 'How many claims do we have?',
    gold: 'SELECT COUNT(*) AS no_of_claims FROM claim',
    metricQuery: { metrics: ['claims'] },
  },
  {
    id: 'claims_by_policy_number',
    question: 'How many claims have been placed by policy number?',
    gold: 'select policy_number, count(company_claim_number) as no_of_claims from policy inner join policy_coverage_detail on policy.policy_identifier = policy_coverage_detail.policy_identifier inner join claim_coverage on claim_coverage.policy_coverage_detail_identifier = policy_coverage_detail.policy_coverage_detail_identifier inner join claim on claim.claim_identifier = claim_coverage.claim_identifier group by policy_number order by policy_number',
    metricQuery: { metrics: ['claims'], dimensions: ['policy_number'] },
  },
  {
    id: 'policies_per_agent',
    question: 'How many policies have agents sold by agent id?',
    gold: "select party_identifier as agent_id, count(policy.policy_number) as no_of_policies from agreement_party_role join policy on agreement_party_role.agreement_identifier = policy.policy_identifier where agreement_party_role.party_role_code = 'AG' group by party_identifier order by party_identifier",
    metricQuery: { metrics: ['policies'], dimensions: ['party_identifier'], segments: ['agent'] },
  },
  {
    id: 'premiums_by_policy_number_for_holder',
    question: 'What is the total amount of premiums that a policy holder has paid by policy number?',
    gold: "select policy_number, sum(policy_amount) from agreement_party_role join policy on agreement_party_role.agreement_identifier = policy.policy_identifier inner join policy_amount on policy.policy_identifier = policy_amount.policy_identifier inner join premium on premium.policy_amount_identifier = policy_amount.policy_amount_identifier where agreement_party_role.party_role_code = 'PH' group by policy_number order by policy_number",
    metricQuery: { metrics: ['premiums'], dimensions: ['policy_number'], segments: ['policy_holder'] },
  },
  {
    id: 'average_policy_size',
    question: 'What is the average policy size which is the total amount of premium divided by the number of policies?',
    gold: 'SELECT SUM(policy_amount) / COUNT(DISTINCT policy_number) AS avg_policy_size FROM policy_coverage_detail inner join policy on policy.policy_identifier = policy_coverage_detail.policy_identifier inner join policy_amount on policy_coverage_detail.policy_coverage_detail_identifier = policy_amount.policy_coverage_detail_identifier inner join premium on premium.policy_amount_identifier = policy_amount.policy_amount_identifier',
    metricQuery: { metrics: ['average_policy_size'] },
  },
  {
    id: 'premiums_by_policy_holder',
    question: 'What is the total amount of premiums that a policy holder has paid?',
    gold: "select party_identifier, sum(policy_amount) from agreement_party_role join policy on agreement_party_role.agreement_identifier = policy.policy_identifier inner join policy_amount on policy.policy_identifier = policy_amount.policy_identifier inner join premium on premium.policy_amount_identifier = policy_amount.policy_amount_identifier where agreement_party_role.party_role_code = 'PH' group by party_identifier order by party_identifier",
    metricQuery: { metrics: ['premiums'], dimensions: ['party_identifier'], segments: ['policy_holder'] },
  },
  {
    id: 'total_loss_by_claim',
    question: 'What is the total loss amounts, which is the sum of loss payment, loss reserve amount by claim number?',
    gold: 'SELECT company_claim_number, (ca_lp.claim_amount + ca_lr.claim_amount) as loss_amount FROM claim inner join claim_amount ca_lp on claim.claim_identifier = ca_lp.claim_identifier inner JOIN loss_payment ON ca_lp.claim_amount_identifier = loss_payment.claim_amount_identifier inner join claim_amount ca_lr on claim.claim_identifier = ca_lr.claim_identifier inner JOIN loss_reserve ON ca_lr.claim_amount_identifier = loss_reserve.claim_amount_identifier order by company_claim_number',
    metricQuery: { metrics: ['total_loss_amount'], dimensions: ['claim_number'] },
  },
  {
    id: 'average_time_to_settle',
    question: 'What is the average time to settle a claim by policy number?',
    gold: "select policy_number, avg(date_diff('day', claim_open_date, claim_close_date)) as avg_time_to_settle from claim inner join claim_coverage on claim.claim_identifier = claim_coverage.claim_identifier inner join policy_coverage_detail on claim_coverage.policy_coverage_detail_identifier = policy_coverage_detail.policy_coverage_detail_identifier inner join policy on policy.policy_identifier = policy_coverage_detail.policy_identifier where claim_close_date IS NOT NULL group by policy_number order by policy_number",
      metricQuery: {
      metrics: ['average_time_to_settle_days'],
      dimensions: ['policy_number'],
      filters: [{ column: 'claim.claim_close_date', op: 'is not null' }],
    },
  },
  {
    id: 'premiums_by_policy_number',
    question: 'What is the total amount of premiums paid by policy number?',
    gold: 'select policy_number, sum(policy_amount) as total_premium_amount from policy inner join policy_amount on policy.policy_identifier = policy_amount.policy_identifier inner join premium on premium.policy_amount_identifier = policy_amount.policy_amount_identifier group by policy_number order by policy_number',
    metricQuery: { metrics: ['premiums'], dimensions: ['policy_number'] },
  },
];

/** Map a warehouse column type to the semantic model's scalar type. */
export function scalarOf(type: string): 'string' | 'number' | 'date' | 'boolean' {
  const upper = type.toUpperCase();
  if (/^(BIGINT|INTEGER|INT|SMALLINT|TINYINT|HUGEINT|UBIGINT|DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC)/.test(upper)) return 'number';
  if (/^(DATE|TIMESTAMP)/.test(upper)) return 'date';
  if (/^(BOOLEAN)/.test(upper)) return 'boolean';
  return 'string';
}

/**
 * Load the vendored ACME warehouse CSVs into an in-memory DuckDB and build the semantic
 * model's table list from the loaded columns. Column and table names are lowercased because
 * the compiler quotes identifiers and DuckDB quotes match case.
 */
export async function loadAcmeModel(engine: Engine): Promise<{ model: SemanticModel; tables: readonly TableDef[] }> {
  const dir = join(ROOT, 'eval/fixtures/acme');
  const files = readdirSync(dir).filter((file) => file.endsWith('.csv')).sort();
  for (const file of files) {
    const table = file.replace(/\.csv$/, '').toLowerCase();
    const path = join(dir, file).replace(/'/g, "''");
    await engine.run(`CREATE TABLE "${table}" AS SELECT * FROM read_csv_auto('${path}', header=true)`);
    const columns = (await engine.run(`SELECT column_name FROM information_schema.columns WHERE table_name = '${table}'`)).rows;
    for (const column of columns) {
      const original = String(column.column_name);
      const lower = original.toLowerCase();
      if (original !== lower) await engine.run(`ALTER TABLE "${table}" RENAME COLUMN "${original.replace(/"/g, '""')}" TO "${lower}"`);
    }
  }
  const tables: TableDef[] = [];
  for (const file of files) {
    const table = file.replace(/\.csv$/, '').toLowerCase();
    const columns = (await engine.run(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${table}'`)).rows;
    tables.push({
      name: table,
      columns: columns.map((column) => ({ name: String(column.column_name), type: scalarOf(String(column.data_type)) })),
    });
  }
  return { model: acmeModel(tables), tables };
}

/** The translated dbt semantic model over the ACME warehouse tables. */
export function acmeModel(tables: readonly TableDef[]): SemanticModel {
  return {
    name: 'acme_insurance',
    tables,
    relationships: [
      { from: 'agreement_party_role', to: 'policy', on: { from: 'agreement_identifier', to: 'policy_identifier' }, cardinality: 'one_to_one' },
      { from: 'policy_amount', to: 'policy', on: { from: 'policy_identifier', to: 'policy_identifier' }, cardinality: 'many_to_one' },
      { from: 'policy_amount', to: 'premium', on: { from: 'policy_amount_identifier', to: 'policy_amount_identifier' }, cardinality: 'one_to_one' },
      { from: 'policy_coverage_detail', to: 'policy', on: { from: 'policy_identifier', to: 'policy_identifier' }, cardinality: 'many_to_one' },
      { from: 'claim_coverage', to: 'claim', on: { from: 'claim_identifier', to: 'claim_identifier' }, cardinality: 'many_to_one' },
      { from: 'claim_coverage', to: 'policy_coverage_detail', on: { from: 'policy_coverage_detail_identifier', to: 'policy_coverage_detail_identifier' }, cardinality: 'many_to_one' },
      { from: 'claim_amount', to: 'claim', on: { from: 'claim_identifier', to: 'claim_identifier' }, cardinality: 'many_to_one' },
      { from: 'claim_amount', to: 'loss_payment', on: { from: 'claim_amount_identifier', to: 'claim_amount_identifier' }, cardinality: 'one_to_one' },
      { from: 'claim_amount', to: 'loss_reserve', on: { from: 'claim_amount_identifier', to: 'claim_amount_identifier' }, cardinality: 'one_to_one' },
    ],
    dimensions: [
      { name: 'policy_number', table: 'policy', column: 'policy_number', kind: 'categorical' },
      { name: 'party_identifier', table: 'agreement_party_role', column: 'party_identifier', kind: 'categorical' },
      { name: 'claim_number', table: 'claim', column: 'company_claim_number', kind: 'categorical' },
      { name: 'amount_type_code', table: 'policy_amount', column: 'amount_type_code', kind: 'categorical' },
    ],
    segments: [
      {
        name: 'policy_holder',
        description: 'policies held by the party (party_role_code = PH)',
        predicates: [{ column: 'agreement_party_role.party_role_code', op: '=', value: 'PH' }],
      },
      {
        name: 'agent',
        description: 'policies sold by the agent (party_role_code = AG)',
        predicates: [{ column: 'agreement_party_role.party_role_code', op: '=', value: 'AG' }],
      },
    ],
    metrics: [
      { kind: 'simple', name: 'policies', table: 'policy', aggregation: 'count', column: '*', grain: ['policy_identifier'], additivity: 'additive' },
      { kind: 'simple', name: 'claims', table: 'claim', aggregation: 'count', column: '*', grain: ['claim_identifier'], additivity: 'additive' },
      {
        kind: 'simple',
        name: 'premiums',
        table: 'policy_amount',
        aggregation: 'sum',
        column: 'policy_amount',
        filter: [{ column: 'premium.policy_amount_identifier', op: 'is not null' }],
        grain: ['policy_amount_identifier'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'loss_payment_amount',
        table: 'claim_amount',
        aggregation: 'sum',
        column: 'claim_amount',
        filter: [{ column: 'loss_payment.claim_amount_identifier', op: 'is not null' }],
        grain: ['claim_amount_identifier'],
        additivity: 'additive',
      },
      {
        kind: 'simple',
        name: 'loss_reserve_amount',
        table: 'claim_amount',
        aggregation: 'sum',
        column: 'claim_amount',
        filter: [{ column: 'loss_reserve.claim_amount_identifier', op: 'is not null' }],
        grain: ['claim_amount_identifier'],
        additivity: 'additive',
      },
      { kind: 'derived', name: 'total_loss_amount', expr: 'loss_payment_amount + loss_reserve_amount' },
      {
        kind: 'simple',
        name: 'distinct_policies',
        table: 'policy',
        aggregation: 'count_distinct',
        column: 'policy_number',
        grain: ['policy_identifier'],
        additivity: 'additive',
      },
      { kind: 'ratio', name: 'average_policy_size', numerator: 'premiums', denominator: 'distinct_policies' },
      {
        kind: 'expression',
        name: 'average_time_to_settle_days',
        table: 'claim',
        aggregation: 'avg',
        expression: { kind: 'date_diff', unit: 'day', from: 'claim_open_date', to: 'claim_close_date' },
        grain: ['claim_identifier'],
        additivity: 'non_additive',
      },
    ],
  };
}

const SQL_INSTRUCTION = 'You answer a question about a DuckDB database by writing one read-only SQL query.';

/** Render the prompt for one arm; identical inputs across arms except the semantic layer. */
export function dbtPromptFor(arm: BenchArm, model: SemanticModel, question: DbtQuestion): LlmMessage[] {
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
      'Answer with one JSON object only: {"metrics": ["premiums"], "dimensions": ["policy_number"], "segments": ["policy_holder"], "filters": [{"column": "policy_amount.amount_type_code", "op": "=", "value": "Year"}], "orderBy": [{"field": "premiums", "direction": "desc"}], "limit": 10}. Every key is optional; omit the ones you do not need.',
      'Use only the metric, dimension and segment names from the guide. "filters" name a column as "table.column"; call one segment by its name when the question states the condition it describes.',
      `Question: ${question.question}`,
      'Reply with the JSON object only.',
    ].join('\n\n');
  }
  return [{ role: 'user', content }];
}

export interface DbtBenchOptions {
  readonly provider: LlmProvider;
  readonly runner: Runner;
  readonly model: SemanticModel;
  readonly questions?: readonly DbtQuestion[];
  readonly arms?: readonly BenchArm[];
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

export interface DbtReport {
  readonly generatedAt: string;
  readonly dataset: string;
  readonly model: string;
  readonly provider: string;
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

async function runDbtCase(
  arm: BenchArm,
  question: DbtQuestion,
  options: DbtBenchOptions,
  gold: SqlResultSet,
): Promise<{ caseResult: BenchCaseResult; promptTokens: number; completionTokens: number }> {
  const response = await options.provider.complete({ messages: dbtPromptFor(arm, options.model, question), purpose: 'generate' });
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
    return { caseResult: { id: question.id, tier: 'dbt', passed: false, error }, promptTokens, completionTokens };
  }
  const executed = await execute(options.runner, sql);
  if (executed.error !== undefined) {
    return {
      caseResult: { id: question.id, tier: 'dbt', passed: false, sql, error: executed.error },
      promptTokens,
      completionTokens,
    };
  }
  const passed = judgeOfficialResult(gold, executed.result as SqlResultSet) === 'match';
  return { caseResult: { id: question.id, tier: 'dbt', passed, sql }, promptTokens, completionTokens };
}

/** Run the paired external benchmark and return the report. */
export async function runDbtBench(options: DbtBenchOptions): Promise<DbtReport> {
  const questions = options.questions ?? DB_QUESTIONS;
  const arms = options.arms ?? (['schema', 'guide', 'compiler'] as const);
  const now = options.now ?? (() => new Date().toISOString());
  const gold = new Map<string, SqlResultSet>();
  for (const question of questions) {
    const executed = await execute(options.runner, question.gold);
    if (executed.result === undefined) throw new Error(`gold query for ${question.id} failed: ${executed.error as string}`);
    gold.set(question.id, executed.result);
  }
  const reports: DbtReport['arms'][number][] = [];
  const results = new Map<BenchArm, ArmResult>();
  for (const arm of arms) {
    const cases: BenchCaseResult[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    for (const question of questions) {
      const outcome = await runDbtCase(arm, question, options, gold.get(question.id) as SqlResultSet);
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
    options.log?.(`dbt bench ${arm}: ${String(armResult.passed)}/${String(armResult.total)} (${(armResult.accuracy * 100).toFixed(1)}%)`);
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
    dataset: 'dbt-labs ACME Insurance (11 questions)',
    model: options.model.name,
    provider: options.provider.id,
    arms: reports,
    comparisons,
  };
}

export interface DbtMainOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly provider?: LlmProvider;
  readonly outDir?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

/** Load the database and model, then run the benchmark and write the artifact. */
export async function main(options: DbtMainOptions = {}): Promise<DbtReport> {
  const env = options.env ?? process.env;
  const provider = options.provider ?? providerFromEnv(env);
  const engine = await createDuckDbEngine();
  const { model } = await loadAcmeModel(engine);
  const runner = createRunner({ engine, maxRows: 10_000 });
  try {
    const report = await runDbtBench({
      provider,
      runner,
      model,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const outDir = options.outDir ?? join(ROOT, 'eval/out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'semantic-dbt.json'), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await runner.close();
  }
}

/** CLI wrapper: returns an exit code instead of throwing. */
export async function runCli(deps: DbtMainOptions = {}): Promise<number> {
  try {
    const report = await main({ ...deps, log: (line) => console.log(line) });
    const lead = report.arms[0];
    if (lead !== undefined) console.log(`wrote eval/out/semantic-dbt.json (${String(lead.passed)}/${String(lead.total)} in ${lead.arm} arm)`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

await runIfEntry(process.argv[1], import.meta.url, async () => {
  process.exitCode = await runCli();
});
