/**
 * The external dbt ACME benchmark, tested offline.
 *
 * DuckDB executes the vendored ACME warehouse, so the conformance test proves every
 * expressible dbt question compiles to a statement whose result equals the published
 * gold SQL. A scripted provider then drives every arm and error path without a network
 * call.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, Runner } from '@agentix-e/nl2charts-core';
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { judgeOfficialResult } from '@agentix-e/nl2charts-devkit';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import {
  DB_QUESTIONS,
  acmeModel,
  dbtPromptFor,
  loadAcmeModel,
  main,
  runCli,
  runDbtBench,
  scalarOf,
} from '../eval/semantic-dbt.js';
import type { DbtBenchOptions, DbtQuestion } from '../eval/semantic-dbt.js';

let engine: Engine;
let runner: Runner;
let model: Awaited<ReturnType<typeof loadAcmeModel>>['model'];
const outDir = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-dbt-'));

beforeAll(async () => {
  engine = await createDuckDbEngine();
  const loaded = await loadAcmeModel(engine);
  model = loaded.model;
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

function questionOf(content: string): DbtQuestion {
  const found = DB_QUESTIONS.find((question) => content.includes(question.question));
  if (found === undefined) throw new Error('no question matched the prompt');
  return found;
}

const compiledSql = (question: DbtQuestion): string => compileQuery(question.metricQuery as NonNullable<DbtQuestion['metricQuery']>, model).sql;

async function runOne(sql: string) {
  return runner.sql(sql, { limit: 10_000 });
}

describe('the ACME warehouse and its published question set', () => {
  it('loads all 29 tables with lowercased identifiers and mapped scalar types', async () => {
    expect(model.tables).toHaveLength(29);
    expect(model.tables.every((table) => table.name === table.name.toLowerCase())).toBe(true);
    expect(model.tables.every((table) => table.columns.every((column) => column.name === column.name.toLowerCase()))).toBe(true);
    const policy = model.tables.find((table) => table.name === 'policy');
    expect(policy?.columns.map((column) => column.name)).toContain('policy_number');
    expect(policy?.columns.find((column) => column.name === 'policy_identifier')?.type).toBe('number');
    expect(scalarOf('BOOLEAN')).toBe('boolean');
    expect(scalarOf('DECIMAL(15,2)')).toBe('number');
    expect(scalarOf('TIMESTAMP')).toBe('date');
    expect(scalarOf('VARCHAR')).toBe('string');
    expect(acmeModel(model.tables).name).toBe('acme_insurance');
  });

  it('publishes eleven unique questions, all expressible as metric queries', () => {
    expect(DB_QUESTIONS).toHaveLength(11);
    expect(new Set(DB_QUESTIONS.map((question) => question.id)).size).toBe(11);
    expect(DB_QUESTIONS.filter((question) => question.metricQuery !== undefined)).toHaveLength(11);
    expect(DB_QUESTIONS.find((question) => question.id === 'average_time_to_settle')?.metricQuery?.metrics).toEqual([
      'average_time_to_settle_days',
    ]);
  });

  it('compiles the average-duration question to a datediff aggregate and shows it in the guide', () => {
    const question = DB_QUESTIONS.find((entry) => entry.id === 'average_time_to_settle') as DbtQuestion;
    expect(compiledSql(question)).toContain(`avg(date_diff('day', "claim_open_date", "claim_close_date"))`);
    const guide = dbtPromptFor('guide', model, question)[0]?.content as string;
    expect(guide).toContain(
      `- average_time_to_settle_days = avg(date_diff('day', claim_open_date, claim_close_date)) on claim; grain claim_identifier; non_additive`,
    );
  });

  it('executes every published gold query against the ACL warehouse', async () => {
    for (const question of DB_QUESTIONS) {
      const gold = await runOne(question.gold);
      expect(gold.columns.length, question.id).toBeGreaterThan(0);
    }
  });

  it('matches every expressible question against its published gold result', async () => {
    for (const question of DB_QUESTIONS) {
      if (question.metricQuery === undefined) continue;
      const gold = await runOne(question.gold);
      const compiled = await runOne(compiledSql(question));
      expect(
        judgeOfficialResult({ columns: gold.columns, rows: gold.rows }, { columns: compiled.columns, rows: compiled.rows }),
        question.id,
      ).toBe('match');
    }
  });
});

describe('prompts for the three arms', () => {
  const question = DB_QUESTIONS[0] as DbtQuestion;

  it('gives the schema arm the tables only, the guide arm the guide and the compiler arm the JSON contract', () => {
    const schema = dbtPromptFor('schema', model, question)[0]?.content as string;
    expect(schema).toContain('Tables (DuckDB)');
    expect(schema).not.toContain('Semantic model:');
    const guide = dbtPromptFor('guide', model, question)[0]?.content as string;
    expect(guide).toContain('# Semantic model: acme_insurance');
    expect(guide).toContain('Segments:');
    const compiler = dbtPromptFor('compiler', model, question)[0]?.content as string;
    expect(compiler).toContain('JSON object only');
    expect(compiler).toContain('"premiums"');
    expect(compiler).not.toContain('Tables (DuckDB)');
  });
});

describe('runDbtBench with a scripted provider', () => {
  const ids = ['total_policies', 'total_claims', 'policies_per_policy_holder'];
  const subset = DB_QUESTIONS.filter((question) => ids.includes(question.id));

  const provider = scripted((request) => {
    const content = request.messages[0]?.content as string;
    const arm = armOf(content);
    const question = questionOf(content);
    if (!ids.includes(question.id)) throw new Error('unexpected question');
    if (question.id === 'total_policies') {
      if (arm === 'schema') return { text: 'select 0 as no_of_policy', usage: { promptTokens: 10, completionTokens: 5 } };
      if (arm === 'guide') return { text: compiledSql(question), usage: { promptTokens: 20, completionTokens: 4 } };
      return { text: JSON.stringify(question.metricQuery), usage: { promptTokens: 30, completionTokens: 3 } };
    }
    if (question.id === 'total_claims') {
      if (arm === 'schema') return { text: 'select * from ghost_table' };
      if (arm === 'guide') return { text: 'I cannot answer that' };
      return { text: 'not json' };
    }
    if (arm === 'schema') return { text: question.gold };
    if (arm === 'guide') return { text: compiledSql(question) };
    return { text: '{"metrics":["ghost"]}' };
  });

  it('scores the arms, pairs them and records token usage and every failure shape', async () => {
    const lines: string[] = [];
    const report = await runDbtBench({
      provider,
      runner,
      model,
      questions: subset,
      log: (line) => lines.push(line),
      now: () => '2026-12-29T00:00:00.000Z',
    });
    expect(report.generatedAt).toBe('2026-12-29T00:00:00.000Z');
    expect(report.provider).toBe('scripted');
    expect(report.dataset).toContain('dbt-labs ACME Insurance');
    expect(report.arms.map((arm) => [arm.arm, arm.passed, arm.total])).toEqual([
      ['schema', 1, 3],
      ['guide', 2, 3],
      ['compiler', 1, 3],
    ]);
    expect(report.arms[0]?.promptTokens).toBe(10);
    expect(report.arms[0]?.completionTokens).toBe(5);
    expect(report.arms[1]?.promptTokens).toBe(20);
    expect(report.arms[0]?.cases.find((entry) => entry.id === 'total_claims')?.error).toBeTruthy();
    expect(report.arms[1]?.cases.find((entry) => entry.id === 'total_claims')?.error).toBe('no statement in reply');
    expect(report.arms[2]?.cases.find((entry) => entry.id === 'total_claims')?.error).toBe('reply is not a metric query');
    expect(report.arms[2]?.cases.find((entry) => entry.id === 'policies_per_policy_holder')?.error).toMatch(/unknown metric/);
    expect(report.comparisons).toHaveLength(3);
    const guideVsCompiler = report.comparisons.find((entry) => entry.first === 'guide' && entry.second === 'compiler');
    expect(guideVsCompiler).toMatchObject({ onlyFirst: 1, onlySecond: 0 });
    expect(lines.some((line) => line.includes('dbt bench schema'))).toBe(true);
    expect(lines.some((line) => line.includes('schema vs guide'))).toBe(true);
  });

  it('supports a single arm and reports a non-Error rejection from the runner', async () => {
    const question = DB_QUESTIONS.find((entry) => entry.id === 'total_policies') as DbtQuestion;
    const rejecting: Runner = {
      ...runner,
      sql: (sql, options) => (sql.includes('boom') ? Promise.reject('boom from runner') : runner.sql(sql, options)),
    } as Runner;
    const one = scripted(() => ({ text: 'select boom' }));
    const options: DbtBenchOptions = { provider: one, runner: rejecting, model, questions: [question], arms: ['schema'] };
    const report = await runDbtBench(options);
    expect(report.arms).toHaveLength(1);
    expect(report.comparisons).toEqual([]);
    expect(report.arms[0]?.cases[0]?.error).toBe('boom from runner');
  });

  it('refuses when a gold query cannot execute', async () => {
    const down: Runner = { ...runner, sql: () => Promise.reject(new Error('down')) } as unknown as Runner;
    const options: DbtBenchOptions = { provider, runner: down, model, questions: [DB_QUESTIONS[0] as DbtQuestion] };
    await expect(runDbtBench(options)).rejects.toThrow(/gold query for policies_per_policy_holder failed: down/);
  });
});

describe('the command entry point', () => {
  const allCorrect = scripted((request) => {
    const content = request.messages[0]?.content as string;
    const arm = armOf(content);
    const question = questionOf(content);
    if (question.metricQuery === undefined) return { text: 'select 1' };
    return { text: arm === 'compiler' ? JSON.stringify(question.metricQuery) : compiledSql(question) };
  });

  it('runs all arms against the vendored warehouse and writes the artifact', async () => {
    const directory = join(outDir, 'main');
    const report = await main({ provider: allCorrect, env: {}, outDir: directory });
    expect(report.arms.map((arm) => [arm.arm, arm.passed, arm.total])).toEqual([
      ['schema', 11, 11],
      ['guide', 11, 11],
      ['compiler', 11, 11],
    ]);
    expect(existsSync(join(directory, 'semantic-dbt.json'))).toBe(true);
    const artifact = JSON.parse(readFileSync(join(directory, 'semantic-dbt.json'), 'utf8')) as { dataset: string; arms: unknown[] };
    expect(artifact.dataset).toContain('ACME');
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

    const defaultPath = join(process.cwd(), 'eval/out/semantic-dbt.json');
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
    expect(logs.some((line) => line.includes('wrote eval/out/semantic-dbt.json'))).toBe(true);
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
