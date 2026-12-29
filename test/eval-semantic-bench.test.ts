/**
 * The paired semantic-layer benchmark, tested offline.
 *
 * The fixture is executed by DuckDB, so the gold consistency test is the real proof
 * that every question's gold SQL agrees with its metric query. The scripted provider
 * drives every arm through the error paths a live run can hit — no statement, a SQL
 * error, malformed JSON, an unknown metric — without a network call.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { judgeOfficialResult } from '@agentix-e/nl2charts-devkit';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import {
  BENCH_ARMS,
  QUESTIONS,
  benchModel,
  extractMetricQuery,
  extractSql,
  main,
  promptFor,
  providerFromEnv,
  runCli,
  runSemanticBench,
  schemaText,
} from '../eval/semantic-bench.js';
import type { BenchQuestion, SemanticBenchOptions } from '../eval/semantic-bench.js';
import { startEndpoint } from './helpers/endpoint.js';

let runner: Runner;
const outDir = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-bench-'));

beforeAll(async () => {
  const engine = await createDuckDbEngine();
  const fixture = readFileSync(new URL('../eval/fixtures/semantic.sql', import.meta.url), 'utf8');
  for (const statement of fixture.split(';').map((part) => part.trim()).filter((part) => part.length > 0)) {
    await engine.run(statement);
  }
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

function questionOf(content: string): BenchQuestion {
  const found = QUESTIONS.find((question) => content.includes(question.question));
  if (found === undefined) throw new Error('no question matched the prompt');
  return found;
}

const compiledSql = (question: BenchQuestion): string => compileQuery(question.metricQuery, benchModel).sql;

async function runOne(sql: string) {
  return runner.sql(sql, { limit: 10_000 });
}

describe('question set and gold SQL', () => {
  it('covers every metric kind and every question has a unique id', () => {
    expect(new Set(QUESTIONS.map((question) => question.id)).size).toBe(QUESTIONS.length);
    expect(new Set(QUESTIONS.map((question) => question.tier))).toEqual(
      new Set(['simple', 'ratio', 'derived', 'window', 'join', 'filter', 'complex', 'temporal', 'segment', 'snapshot', 'nested', 'offset', 'week', 'multi']),
    );
    expect(QUESTIONS.length).toBe(49);
  });

  it('executes every gold query to the same result as its metric query', async () => {
    for (const question of QUESTIONS) {
      const gold = await runOne(question.gold);
      const compiled = await runOne(compiledSql(question));
      expect(
        judgeOfficialResult({ columns: gold.columns, rows: gold.rows }, { columns: compiled.columns, rows: compiled.rows }),
        question.id,
      ).toBe('match');
    }
  });
});

describe('prompts and parsing', () => {
  const question = QUESTIONS[0] as BenchQuestion;

  it('builds the schema list without masked columns', () => {
    const schema = schemaText(benchModel);
    expect(schema).toContain('- orders(order_id number');
    expect(schema).toContain('- regions(region_name string, zone string)');
    expect(schema).not.toContain('email');
  });

  it('builds one message per arm with the expected context', () => {
    for (const arm of BENCH_ARMS) {
      const messages = promptFor(arm, benchModel, question);
      expect(messages).toHaveLength(1);
      expect(messages[0]?.role).toBe('user');
    }
    const schema = promptFor('schema', benchModel, question)[0]?.content as string;
    expect(schema).not.toContain('Semantic model:');
    const guide = promptFor('guide', benchModel, question)[0]?.content as string;
    expect(guide).toContain('# Semantic model: sales');
    const compiler = promptFor('compiler', benchModel, question)[0]?.content as string;
    expect(compiler).toContain('JSON object only');
    expect(compiler).not.toContain('Tables (DuckDB)');
    const compact = promptFor('compiler-compact', benchModel, question)[0]?.content as string;
    expect(compact).toContain('JSON object only');
    expect(compact.length).toBeLessThan(compiler.length);
    expect(compact).not.toContain('order_id: number');
    expect(compact).toContain('order_id, customer_id');
  });

  it('shows a concrete time grain in the compiler prompt', () => {
    const compiler = promptFor('compiler', benchModel, question)[0]?.content as string;
    expect(compiler).toContain('"timeGrain": {"month": "quarter"}');
    expect(compiler).not.toContain('{"dimension":');
    expect(compiler).toContain('every key is a time dimension you selected');
    expect(compiler).toContain('do not add a dimension, ordering or limit');
  });

  it('extracts a statement from plain, fenced and prose replies', () => {
    expect(extractSql('SELECT 1')).toBe('SELECT 1');
    expect(extractSql('```sql\nselect 1;\n```')).toBe('select 1');
    expect(extractSql('Here it is:\nWITH x AS (SELECT 1)\nselect * from x')).toBe('WITH x AS (SELECT 1)\nselect * from x');
    expect(extractSql('SELECT 1; SELECT 2')).toBe('SELECT 1');
    expect(extractSql('I cannot answer that')).toBe('');
  });

  it('parses a metric query and rejects every malformed shape', () => {
    expect(extractMetricQuery('{"metrics":["revenue"]}')).toEqual({ metrics: ['revenue'] });
    expect(
      extractMetricQuery('prefix {"metrics":["revenue"],"dimensions":["region"],"filters":[],"limit":5} suffix'),
    ).toEqual({ metrics: ['revenue'], dimensions: ['region'], filters: [], limit: 5 });
    expect(extractMetricQuery('no json at all')).toBeUndefined();
    expect(extractMetricQuery('not {json')).toBeUndefined();
    expect(extractMetricQuery('{bad}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":"revenue"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":[1]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"dimensions":"region"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"dimensions":[1]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"filters":{}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"limit":"5"}')).toBeUndefined();
    expect(
      extractMetricQuery(
        '{"metrics":["aov"],"dimensions":["segment"],"having":[{"metric":"aov","op":">","value":7}],"orderBy":[{"field":"aov","direction":"desc"}],"limit":2}',
      ),
    ).toEqual({
      metrics: ['aov'],
      dimensions: ['segment'],
      having: [{ metric: 'aov', op: '>', value: 7 }],
      orderBy: [{ field: 'aov', direction: 'desc' }],
      limit: 2,
    });
    expect(extractMetricQuery('{"metrics":["revenue"],"having":"aov > 7"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"having":[{"metric":"aov","op":"~","value":7}]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"having":[{"metric":"aov","op":">","value":"7"}]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"having":[null]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"orderBy":"revenue"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"orderBy":[{"field":"revenue","direction":"up"}]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"orderBy":[{"field":""}]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"orderBy":[7]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"orderBy":[null]}')).toBeUndefined();
    expect(
      extractMetricQuery(
        '{"metrics":["revenue"],"dimensions":["month"],"segments":["web"],"timeGrain":{"month":"quarter"}}',
      ),
    ).toEqual({
      metrics: ['revenue'],
      dimensions: ['month'],
      segments: ['web'],
      timeGrain: { month: 'quarter' },
    });
    expect(extractMetricQuery('{"metrics":["revenue"],"segments":"web"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"segments":[1]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"timeGrain":"quarter"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"timeGrain":[]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"dimensions":["month"],"timeGrain":{"month":"week"}}')).toEqual({
      metrics: ['revenue'],
      dimensions: ['month'],
      timeGrain: { month: 'week' },
    });
    expect(extractMetricQuery('{"metrics":["revenue"],"timeGrain":{"month":"hour"}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"timeGrain":{"":"month"}}')).toBeUndefined();
    expect(
      extractMetricQuery(
        '{"metrics":["revenue","orders"],"metricFilters":{"revenue":[{"column":"orders.channel","op":"=","value":"web"}]},"metricGrain":{"revenue":["order_id","channel"]}}',
      ),
    ).toEqual({
      metrics: ['revenue', 'orders'],
      metricFilters: { revenue: [{ column: 'orders.channel', op: '=', value: 'web' }] },
      metricGrain: { revenue: ['order_id', 'channel'] },
    });
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":"web"}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":[]}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":[]}}')).toEqual({
      metrics: ['revenue'],
      metricFilters: { revenue: [] },
    });
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":[{"column":"","op":"="}]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":[{"column":"orders.channel","op":"~"}]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":{}}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":[null]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":[[]]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricFilters":{"revenue":["web"]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricGrain":{"revenue":"order_id"}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricGrain":{"revenue":[]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricGrain":{"revenue":[1]}}')).toBeUndefined();
    expect(extractMetricQuery('{"metrics":["revenue"],"metricGrain":["order_id"]}')).toBeUndefined();
  });
});

describe('provider configuration', () => {
  it('refuses a missing or empty key and reads defaults and overrides', () => {
    expect(() => providerFromEnv({})).toThrow(/DEEPSEEK_API_KEY or NL2CHARTS_API_KEY is required/);
    expect(() => providerFromEnv({ DEEPSEEK_API_KEY: '' })).toThrow(/required/);
    expect(providerFromEnv({ NL2CHARTS_API_KEY: 'k' }).model).toBe('deepseek-chat');
    expect(providerFromEnv({ DEEPSEEK_API_KEY: 'k', LLM_MODEL: 'custom-model', LLM_BASE_URL: 'http://example.test/v1' }).model).toBe(
      'custom-model',
    );
  });

  it('retries a 5xx inside the configured bounds', async () => {
    const endpoint = await startEndpoint({
      reply: (_request, index) => (index === 0 ? { status: 500 } : { content: 'select 1' }),
    });
    try {
      const provider = providerFromEnv({
        DEEPSEEK_API_KEY: 'k',
        LLM_BASE_URL: endpoint.url,
        NL2CHARTS_LLM_RETRIES: '2',
        NL2CHARTS_LLM_RETRY_DELAY_MS: '1',
        NL2CHARTS_LLM_TIMEOUT_MS: '5000',
      });
      const response = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
      expect(response.text).toBe('select 1');
      expect(endpoint.requests.length).toBe(2);
    } finally {
      await endpoint.close();
    }
  });
});

describe('runSemanticBench with a scripted provider', () => {
  const ids = ['total_revenue', 'revenue_by_region', 'revenue_by_zone', 'tax_share_by_region'];
  const subset = QUESTIONS.filter((question) => ids.includes(question.id));
  const subsetIds = new Set(ids);

  const provider = scripted((request) => {
    const content = request.messages[0]?.content as string;
    const arm = armOf(content);
    const question = questionOf(content);
    if (!subsetIds.has(question.id)) throw new Error('unexpected question');
    if (question.id === 'total_revenue') {
      if (arm === 'schema') return { text: 'select 0 as revenue', usage: { promptTokens: 10, completionTokens: 5 } };
      if (arm === 'guide') return { text: compiledSql(question) };
      return { text: JSON.stringify(question.metricQuery) };
    }
    if (question.id === 'revenue_by_region') {
      if (arm === 'schema') return { text: question.gold };
      if (arm === 'guide') return { text: compiledSql(question) };
      return { text: JSON.stringify(question.metricQuery) };
    }
    if (question.id === 'revenue_by_zone') {
      if (arm === 'schema') return { text: 'select * from ghost_table' };
      if (arm === 'guide') return { text: 'I cannot answer that' };
      return { text: 'not json' };
    }
    if (arm === 'schema') return { text: question.gold };
    if (arm === 'guide') return { text: compiledSql(question) };
    return { text: '{"metrics":["ghost"]}' };
  });

  it('scores arms, pairs them and records token usage and errors', async () => {
    const lines: string[] = [];
    const report = await runSemanticBench({
      provider,
      runner,
      model: benchModel,
      questions: subset,
      log: (line) => lines.push(line),
      now: () => '2026-12-29T00:00:00.000Z',
    });
    expect(report.generatedAt).toBe('2026-12-29T00:00:00.000Z');
    expect(report.provider).toBe('scripted');
    expect(report.arms.map((arm) => [arm.arm, arm.passed, arm.total])).toEqual([
      ['schema', 2, 4],
      ['guide', 3, 4],
      ['compiler', 2, 4],
      ['compiler-compact', 2, 4],
    ]);
    const schema = report.arms[0];
    expect(schema?.promptTokens).toBe(10);
    expect(schema?.completionTokens).toBe(5);
    expect(schema?.byTier).toMatchObject({ simple: { total: 2, passed: 1 }, join: { total: 1, passed: 0 }, ratio: { total: 1, passed: 1 } });
    expect(schema?.cases.find((entry) => entry.id === 'revenue_by_zone')?.error).toBeTruthy();
    const guide = report.arms[1];
    expect(guide?.cases.find((entry) => entry.id === 'revenue_by_zone')?.error).toBe('no statement in reply');
    const compiler = report.arms[2];
    expect(compiler?.cases.find((entry) => entry.id === 'revenue_by_zone')?.error).toBe('reply is not a metric query');
    expect(compiler?.cases.find((entry) => entry.id === 'tax_share_by_region')?.error).toMatch(/unknown metric/);
    expect(report.comparisons).toHaveLength(6);
    const schemaVsGuide = report.comparisons.find((entry) => entry.first === 'schema' && entry.second === 'guide');
    expect(schemaVsGuide).toMatchObject({ onlyFirst: 0, onlySecond: 1, delta: 0.25 });
    expect(schemaVsGuide?.p).toBeGreaterThan(0);
    expect(lines.some((line) => line.includes('semantic bench schema'))).toBe(true);
    expect(lines.some((line) => line.includes('schema vs guide'))).toBe(true);
  });

  it('supports a single arm and reports a non-Error rejection from the runner', async () => {
    const rejecting: Runner = {
      ...runner,
      sql: (sql, options) => (sql.includes('boom') ? Promise.reject('boom from runner') : runner.sql(sql, options)),
    } as Runner;
    const one = scripted(() => ({ text: 'select boom' }));
    const report = await runSemanticBench({
      provider: one,
      runner: rejecting,
      model: benchModel,
      questions: [QUESTIONS[0] as BenchQuestion],
      arms: ['schema'],
    });
    expect(report.arms).toHaveLength(1);
    expect(report.comparisons).toEqual([]);
    expect(report.arms[0]?.cases[0]?.error).toBe('boom from runner');
  });

  it('refuses when a gold query cannot execute', async () => {
    const down: Runner = { ...runner, sql: () => Promise.reject(new Error('down')) } as unknown as Runner;
    const options: SemanticBenchOptions = { provider, runner: down, model: benchModel, questions: [QUESTIONS[0] as BenchQuestion] };
    await expect(runSemanticBench(options)).rejects.toThrow(/gold query for total_revenue failed: down/);
  });
});

describe('the command entry point', () => {
  const allCorrect = scripted((request) => {
    const content = request.messages[0]?.content as string;
    const arm = armOf(content);
    const question = questionOf(content);
    return { text: arm === 'compiler' ? JSON.stringify(question.metricQuery) : compiledSql(question) };
  });

  it('runs all arms against the fixture and writes the artifact', async () => {
    const directory = join(outDir, 'main');
    const lines: string[] = [];
    const report = await main({
      provider: allCorrect,
      outDir: directory,
      log: (line) => lines.push(line),
      now: () => '2026-12-29T00:00:00.000Z',
    });
    expect(report.arms.every((arm) => arm.passed === arm.total && arm.total === QUESTIONS.length)).toBe(true);
    expect(report.comparisons.every((entry) => entry.delta === 0 && entry.p === 1)).toBe(true);
    expect(existsSync(join(directory, 'semantic-bench.json'))).toBe(true);
    expect(lines.length).toBeGreaterThan(0);
  });

  it('refuses without a key and reports the exit code from the CLI wrapper', async () => {
    await expect(main({ env: {} })).rejects.toThrow(/required/);
    const okDir = join(outDir, 'cli');
    expect(await runCli({ provider: allCorrect, outDir: okDir })).toBe(0);
    expect(existsSync(join(okDir, 'semantic-bench.json'))).toBe(true);
    expect(await runCli({ env: {} })).toBe(1);
  });

  it('uses the default output path and timestamps when the caller omits them', async () => {
    const target = join(process.cwd(), 'eval/out/semantic-bench.json');
    try {
      const report = await main({ provider: allCorrect });
      expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(target, { force: true });
    }
  });

  it('reports a non-Error provider failure through the CLI wrapper', async () => {
    const failing: LlmProvider = {
      id: 'failing',
      model: 'failing-model',
      complete: () => Promise.reject('plain failure'),
    };
    expect(await runCli({ provider: failing, outDir: join(outDir, 'failing') })).toBe(1);
  });
});
