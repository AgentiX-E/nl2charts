/**
 * The external fan-out trap benchmark, tested offline.
 *
 * DuckDB runs the generated warehouse, so the conformance test proves every expressible
 * question compiles to a statement whose result equals the gold SQL, and that a naive
 * multi-child join over-counts. A scripted provider drives every arm and error path.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, Runner } from '@agentix-e/nl2charts-core';
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import type { SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { judgeOfficialResult } from '@agentix-e/nl2charts-devkit';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import {
  FANOUT_QUESTIONS,
  fanOutModel,
  fanOutPromptFor,
  loadFanOutFixture,
  main,
  runCli,
  runFanOutBench,
} from '../eval/semantic-fanout.js';
import type { FanOutBenchOptions, FanOutQuestion } from '../eval/semantic-fanout.js';

let engine: Engine;
let runner: Runner;
let model: SemanticModel;
const outDir = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-fanout-'));

beforeAll(async () => {
  engine = await createDuckDbEngine();
  model = fanOutModel(await loadFanOutFixture(engine));
  runner = createRunner({ engine, maxRows: 10_000 });
});

afterAll(async () => {
  await runner.close();
  rmSync(outDir, { recursive: true, force: true });
});

function scripted(handler: (request: LlmRequest) => { text: string; usage?: { promptTokens: number; completionTokens: number } }): LlmProvider {
  return {
    id: 'scripted',
    model: 'scripted-model',
    complete: async (request) => {
      const reply = handler(request);
      return { text: reply.text, model: 'scripted-model', ...(reply.usage === undefined ? {} : { usage: reply.usage }) };
    },
  };
}

function armOf(content: string): 'schema' | 'guide' | 'compiler' {
  if (content.includes('JSON object only')) return 'compiler';
  if (content.includes('Use this semantic model')) return 'guide';
  return 'schema';
}

function questionOf(content: string): FanOutQuestion {
  const found = FANOUT_QUESTIONS.find((question) => content.includes(question.question));
  if (found === undefined) throw new Error('no question matched the prompt');
  return found;
}

const compiledSql = (question: FanOutQuestion): string =>
  compileQuery(question.metricQuery as NonNullable<FanOutQuestion['metricQuery']>, model).sql;

async function runOne(sql: string) {
  return runner.sql(sql, { limit: 10_000 });
}

const answerSql = (question: FanOutQuestion): string => question.gold ?? (question.rerouteGold as string);

describe('the fan-trap warehouse and its question set', () => {
  it('generates deterministically shaped customers, orders, split payments and shipments', async () => {
    const counts = await runOne(
      'select (select count(*) from customers) as customers, (select count(*) from orders) as orders, (select count(*) from payments) as payments, (select count(*) from shipments) as shipments',
    );
    expect(Number(counts.rows[0]?.customers)).toBe(50);
    expect(Number(counts.rows[0]?.orders)).toBe(1000);
    expect(Number(counts.rows[0]?.payments)).toBeGreaterThanOrEqual(1000);
    expect(Number(counts.rows[0]?.payments)).toBeLessThanOrEqual(3000);
    expect(Number(counts.rows[0]?.shipments)).toBeGreaterThanOrEqual(1000);
    expect(Number(counts.rows[0]?.shipments)).toBeLessThanOrEqual(2000);
    const reconciliation = FANOUT_QUESTIONS.find((question) => question.id === 'payment_reconciliation') as FanOutQuestion;
    const mismatched = await runOne(reconciliation.gold as string);
    expect(Number(mismatched.rows[0]?.mismatched)).toBe(20);
    expect(model.tables.map((table) => table.name)).toEqual(['customers', 'orders', 'payments', 'shipments']);
    expect(model.relationships).toHaveLength(3);
    expect(model.metrics.find((metric) => metric.name === 'revenue_with_payments_and_shipments')?.kind).toBe('simple');
  });

  it('publishes eight unique questions, seven expressible with one refusal probe', () => {
    expect(FANOUT_QUESTIONS).toHaveLength(8);
    expect(new Set(FANOUT_QUESTIONS.map((question) => question.id)).size).toBe(8);
    const expressible = FANOUT_QUESTIONS.filter((question) => question.metricQuery !== undefined || question.tier === 'refusal');
    expect(expressible).toHaveLength(8);
    expect(FANOUT_QUESTIONS.filter((question) => question.tier === 'refusal')).toHaveLength(1);
    expect(FANOUT_QUESTIONS.find((question) => question.id === 'revenue_with_payments_and_shipments')?.metricQuery).toEqual({
      metrics: ['revenue_with_payments_and_shipments'],
    });
    expect(FANOUT_QUESTIONS.find((question) => question.id === 'payment_share_by_method')?.metricQuery).toEqual({
      metrics: ['payment_share'],
      dimensions: ['method'],
    });
    expect(FANOUT_QUESTIONS.find((question) => question.id === 'payment_reconciliation')?.metricQuery).toEqual({
      metrics: ['mismatched_orders'],
    });
  });

  it('compiles the fan-trap question to two existence checks and shows them in the guide', async () => {
    const question = FANOUT_QUESTIONS.find((entry) => entry.id === 'revenue_with_payments_and_shipments') as FanOutQuestion;
    const sql = compiledSql(question);
    expect(sql).toContain('EXISTS (SELECT 1 FROM "payments"');
    expect(sql).toContain('EXISTS (SELECT 1 FROM "shipments"');
    expect(sql).not.toContain('JOIN "payments"');
    const guide = fanOutPromptFor('guide', model, question)[0]?.content as string;
    expect(guide).toContain(
      '- revenue_with_payments_and_shipments = sum(order_total) filter payments.order_id is not null and shipments.order_id is not null on orders',
    );
  });

  it('matches every expressible question against its gold result', async () => {
    for (const question of FANOUT_QUESTIONS) {
      if (question.metricQuery === undefined) continue;
      const gold = await runOne(question.gold as string);
      const compiled = await runOne(compiledSql(question));
      expect(
        judgeOfficialResult({ columns: gold.columns, rows: gold.rows }, { columns: compiled.columns, rows: compiled.rows }),
        question.id,
      ).toBe('match');
    }
  });

  it('shows the naive multi-child join inflating revenue while the compiler does not', async () => {
    const naive = await runOne(
      'select round(sum(o.order_total), 2) as total_revenue from orders o join payments p on p.order_id = o.order_id join shipments s on s.order_id = o.order_id where exists (select 1 from payments p2 where p2.order_id = o.order_id) and exists (select 1 from shipments s2 where s2.order_id = o.order_id)',
    );
    const truth = await runOne(FANOUT_QUESTIONS[0]?.gold as string);
    const compiled = await runOne(compiledSql(FANOUT_QUESTIONS.find((question) => question.id === 'total_revenue') as FanOutQuestion));
    expect(Number(naive.rows[0]?.total_revenue)).toBeGreaterThan(Number(truth.rows[0]?.total_revenue) * 2);
    expect(Math.abs(Number(compiled.rows[0]?.total_revenue) - Number(truth.rows[0]?.total_revenue))).toBeLessThan(1e-6);
  });
});

describe('prompts for the three arms', () => {
  const question = FANOUT_QUESTIONS[0] as FanOutQuestion;

  it('gives the schema arm the tables only, the guide arm the guide and the compiler arm the JSON contract', () => {
    const schema = fanOutPromptFor('schema', model, question)[0]?.content as string;
    expect(schema).toContain('Tables (DuckDB)');
    expect(schema).not.toContain('Semantic model:');
    const guide = fanOutPromptFor('guide', model, question)[0]?.content as string;
    expect(guide).toContain('# Semantic model: fan_trap');
    expect(guide).toContain('Relationships:');
    const compiler = fanOutPromptFor('compiler', model, question)[0]?.content as string;
    expect(compiler).toContain('JSON object only');
    expect(compiler).toContain('"total_revenue"');
    expect(compiler).toContain('short refusal');
    expect(compiler).not.toContain('Tables (DuckDB)');
  });
});

describe('runFanOutBench with a scripted provider', () => {
  const ids = ['total_revenue', 'revenue_with_payments_and_shipments', 'payment_share_by_method', 'revenue_per_customer_payments_joined_to_shipments'];
  const subset = FANOUT_QUESTIONS.filter((question) => ids.includes(question.id));

  const provider = scripted((request) => {
    const content = request.messages[0]?.content as string;
    const arm = armOf(content);
    const question = questionOf(content);
    if (!ids.includes(question.id)) throw new Error('unexpected question');
    if (question.id === 'total_revenue') {
      if (arm === 'schema') return { text: 'select 1 as total_revenue', usage: { promptTokens: 10, completionTokens: 5 } };
      if (arm === 'guide') return { text: compiledSql(question), usage: { promptTokens: 20, completionTokens: 4 } };
      return { text: JSON.stringify(question.metricQuery), usage: { promptTokens: 30, completionTokens: 3 } };
    }
    if (question.id === 'revenue_with_payments_and_shipments') {
      if (arm === 'schema') {
        return { text: 'select round(sum(o.order_total), 2) as total_revenue from orders o join payments p on p.order_id = o.order_id join shipments s on s.order_id = o.order_id' };
      }
      if (arm === 'guide') return { text: compiledSql(question) };
      return { text: JSON.stringify(question.metricQuery) };
    }
    if (question.id === 'payment_share_by_method') {
      if (arm === 'compiler') return { text: 'not json' };
      return { text: answerSql(question) };
    }
    if (arm === 'schema') return { text: 'I refuse: payments joined to shipments has no safe aggregation' };
    if (arm === 'guide') return { text: answerSql(question) };
    return { text: 'Cannot answer: ambiguous fan-out across payments and shipments' };
  });

  it('scores the arms, pairs them and records token usage and every failure shape', async () => {
    const lines: string[] = [];
    const report = await runFanOutBench({
      provider,
      runner,
      model,
      questions: subset,
      log: (line) => lines.push(line),
      now: () => '2026-12-29T00:00:00.000Z',
    });
    expect(report.generatedAt).toBe('2026-12-29T00:00:00.000Z');
    expect(report.provider).toBe('scripted');
    expect(report.dataset).toContain('semlayer fan_trap-style suite');
    expect(report.dataset).toContain('4 questions, 4 expressible');
    expect(report.expressible).toBe(4);
    expect(report.arms.map((arm) => [arm.arm, arm.passed, arm.total])).toEqual([
      ['schema', 2, 4],
      ['guide', 4, 4],
      ['compiler', 3, 4],
    ]);
    expect(report.arms[0]?.promptTokens).toBe(10);
    expect(report.arms[0]?.completionTokens).toBe(5);
    expect(report.arms[1]?.promptTokens).toBe(20);
    expect(report.arms[2]?.cases.find((entry) => entry.id === 'payment_share_by_method')?.error).toBe('reply is not a metric query');
    expect(report.arms[0]?.cases.find((entry) => entry.id === 'total_revenue')?.error).toBeUndefined();
    expect(report.comparisons).toHaveLength(3);
    const guideVsCompiler = report.comparisons.find((entry) => entry.first === 'guide' && entry.second === 'compiler');
    expect(guideVsCompiler).toMatchObject({ onlyFirst: 1, onlySecond: 0 });
    expect(lines.some((line) => line.includes('fan-out bench schema'))).toBe(true);
    expect(lines.some((line) => line.includes('schema vs guide'))).toBe(true);
  });

  it('marks a reply that is neither a refusal nor a statement as a failure', async () => {
    const refusal = FANOUT_QUESTIONS.find((question) => question.id === 'revenue_per_customer_payments_joined_to_shipments') as FanOutQuestion;
    const chatty = scripted((request) => {
      const arm = armOf(request.messages[0]?.content as string);
      return { text: arm === 'compiler' ? '{"foo": 1}' : 'I do not know' };
    });
    const report = await runFanOutBench({ provider: chatty, runner, model, questions: [refusal] });
    expect(report.arms.find((arm) => arm.arm === 'schema')?.cases[0]?.error).toBe('no statement in reply');
    expect(report.arms.find((arm) => arm.arm === 'compiler')?.cases[0]?.error).toBe('reply is neither a metric query nor a refusal');
  });

  it('reports a refusal-probe compile error and an execution error on the rerouted path', async () => {
    const refusal = FANOUT_QUESTIONS.find((question) => question.id === 'revenue_per_customer_payments_joined_to_shipments') as FanOutQuestion;
    const ghost = scripted((request) => ({ text: armOf(request.messages[0]?.content as string) === 'compiler' ? '{"metrics":["ghost"]}' : 'select nope from missing_table' }));
    const report = await runFanOutBench({ provider: ghost, runner, model, questions: [refusal], arms: ['guide', 'compiler'] });
    expect(report.arms.find((arm) => arm.arm === 'compiler')?.cases[0]?.error).toMatch(/unknown metric/);
    expect(report.arms.find((arm) => arm.arm === 'guide')?.cases[0]?.error).toBeTruthy();
    expect(report.comparisons).toHaveLength(1);
  });

  it('supports a single arm and reports a non-Error rejection from the runner', async () => {
    const question = FANOUT_QUESTIONS[0] as FanOutQuestion;
    const rejecting: Runner = {
      ...runner,
      sql: (sql, options) => (sql.includes('boom') ? Promise.reject('boom from runner') : runner.sql(sql, options)),
    } as Runner;
    const one = scripted(() => ({ text: 'select boom' }));
    const options: FanOutBenchOptions = { provider: one, runner: rejecting, model, questions: [question], arms: ['schema'] };
    const report = await runFanOutBench(options);
    expect(report.arms).toHaveLength(1);
    expect(report.comparisons).toEqual([]);
    expect(report.arms[0]?.cases[0]?.error).toBe('boom from runner');
  });

  it('refuses when a gold query cannot execute and when a question has no gold statement', async () => {
    const down: Runner = { ...runner, sql: () => Promise.reject(new Error('down')) } as unknown as Runner;
    await expect(runFanOutBench({ provider, runner: down, model, questions: [FANOUT_QUESTIONS[0] as FanOutQuestion] })).rejects.toThrow(
      /gold query for total_revenue failed: down/,
    );
    const bare: FanOutQuestion = { id: 'bare', tier: 'simple', question: 'What?' };
    await expect(runFanOutBench({ provider, runner, model, questions: [bare] })).rejects.toThrow(/question bare has no gold statement/);
  });
});

describe('the command entry point', () => {
  const allCorrect = scripted((request) => {
    const content = request.messages[0]?.content as string;
    const arm = armOf(content);
    const question = questionOf(content);
    if (arm === 'compiler') {
      return { text: question.metricQuery === undefined ? 'I cannot answer that safely' : JSON.stringify(question.metricQuery) };
    }
    return { text: question.metricQuery === undefined || question.tier === 'refusal' ? answerSql(question) : compiledSql(question) };
  });

  it('runs all arms against the generated warehouse and writes the artifact', async () => {
    const directory = join(outDir, 'main');
    const report = await main({ provider: allCorrect, env: {}, outDir: directory });
    expect(report.arms.map((arm) => [arm.arm, arm.passed, arm.total])).toEqual([
      ['schema', 8, 8],
      ['guide', 8, 8],
      ['compiler', 8, 8],
    ]);
    expect(existsSync(join(directory, 'semantic-fanout.json'))).toBe(true);
    const artifact = JSON.parse(readFileSync(join(directory, 'semantic-fanout.json'), 'utf8')) as { dataset: string; arms: unknown[] };
    expect(artifact.dataset).toContain('fan_trap');
    expect(artifact.arms).toHaveLength(3);
  });

  it('accepts log and now hooks and defaults the output directory', async () => {
    const lines: string[] = [];
    await main({
      provider: allCorrect,
      env: {},
      outDir: join(outDir, 'hooked'),
      log: (line) => lines.push(line),
      now: () => '2026-12-29T00:00:00.000Z',
    });
    expect(lines.join('\n')).toContain('vs');

    const defaultPath = join(process.cwd(), 'eval/out/semantic-fanout.json');
    const previous = existsSync(defaultPath) ? readFileSync(defaultPath, 'utf8') : undefined;
    try {
      await main({ provider: allCorrect, env: {}, now: () => '2026-12-29T00:00:00.000Z' });
      expect(existsSync(defaultPath)).toBe(true);
    } finally {
      if (previous === undefined) rmSync(defaultPath, { force: true });
      else writeFileSync(defaultPath, previous);
    }
  });

  it('writes and reports through the CLI wrapper', async () => {
    const directory = join(outDir, 'cli');
    const logs: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => logs.push(String(line));
    try {
      expect(await runCli({ provider: allCorrect, outDir: directory })).toBe(0);
    } finally {
      console.log = original;
    }
    expect(logs.some((line) => line.includes('wrote eval/out/semantic-fanout.json'))).toBe(true);
  });

  it('returns a non-zero code and a message when the provider is missing', async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => errors.push(String(line));
    try {
      expect(await runCli({ env: {}, outDir: join(outDir, 'missing') })).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors.join('\n')).toMatch(/DEEPSEEK_API_KEY/);
  });

  it('formats a non-Error rejection in the CLI wrapper', async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => errors.push(String(line));
    const throwing = { id: 'broken', model: 'broken', complete: () => Promise.reject('plain failure') } as unknown as LlmProvider;
    try {
      expect(await runCli({ provider: throwing, outDir: join(outDir, 'broken') })).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors).toEqual(['plain failure']);
  });
});
