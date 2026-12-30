/**
 * The model-authoring harness, tested offline.
 *
 * DuckDB proves every scenario's hand-written gold agrees with the reference model's
 * compiled query and that its wrong-SQL canary does not. A scripted provider drives
 * every authoring and arm path through failure: masked columns, kind mismatches,
 * malformed replies, a failing compiler and a failing query, without a network call.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Runner } from '@agentix-e/nl2charts-core';
import { compileQuery, renderSemanticGuide } from '@agentix-e/nl2charts-core/semantic';
import type { DimensionDef, MetricDef, MetricQuery, SegmentDef, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { judgeOfficialResult } from '@agentix-e/nl2charts-devkit';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import {
  AUTHOR_ARMS,
  AUTHOR_BAR,
  SCENARIOS,
  authorPrompt,
  authorSchema,
  authorSchemaText,
  compilerPrompt,
  extractAuthoredModel,
  guidePrompt,
  judgeAuthoring,
  main,
  runCli,
  runSemanticAuthor,
  schemaPrompt,
  validateAuthoredDefinitions,
} from '../eval/semantic-author.js';
import type { AuthorDefinitions, AuthorExpectedKind, AuthorQuestion, AuthorScenario, SemanticAuthorReport } from '../eval/semantic-author.js';
import { schemaText } from '../eval/semantic-bench.js';

let runner: Runner;
const outDir = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-author-'));

beforeAll(async () => {
  const engine = await createDuckDbEngine();
  const fixture = readFileSync(new URL('../eval/fixtures/semantic-author.sql', import.meta.url), 'utf8');
  for (const statement of fixture.split(';').map((part) => part.trim()).filter((part) => part.length > 0)) {
    await engine.run(statement);
  }
  runner = createRunner({ engine, maxRows: 10_000 });
});

afterAll(async () => {
  await runner.close();
  rmSync(outDir, { recursive: true, force: true });
});

interface Scripted {
  readonly provider: LlmProvider;
  readonly calls: LlmRequest[];
}

function scripted(handler: (request: LlmRequest) => { text: string; usage?: { promptTokens: number; completionTokens: number } }): Scripted {
  const calls: LlmRequest[] = [];
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-model',
    complete: async (request) => {
      calls.push(request);
      const reply = handler(request);
      return { text: reply.text, model: 'scripted-model', ...(reply.usage === undefined ? {} : { usage: reply.usage }) };
    },
  };
  return { provider, calls };
}

const ALL_QUESTIONS: ReadonlyArray<{ scenario: AuthorScenario; question: AuthorQuestion }> = SCENARIOS.flatMap((scenario) =>
  scenario.questions.map((question) => ({ scenario, question })),
);

const MODEL_SCENARIOS = SCENARIOS.filter((scenario) => scenario.expectedKind === 'model');

function scenarioModel(scenario: AuthorScenario): SemanticModel {
  const definitions = scenario.definitions as AuthorDefinitions;
  return {
    ...authorSchema,
    name: scenario.id,
    dimensions: definitions.dimensions,
    metrics: definitions.metrics,
    segments: definitions.segments,
  };
}

function contentOf(request: LlmRequest): string {
  return request.messages[0]?.content ?? '';
}

function isAuthorRequest(request: LlmRequest): boolean {
  return contentOf(request).includes('author a semantic model');
}

function questionOf(request: LlmRequest): AuthorQuestion {
  const content = contentOf(request);
  const found = ALL_QUESTIONS.find((entry) => content.includes(entry.question.question));
  if (found === undefined) throw new Error('no question matched the prompt');
  return found.question;
}

/** An oracle provider: correct authored definitions, gold SQL from the SQL arms, metric queries from the compiler arm. */
function oracle(): Scripted {
  return scripted((request) => {
    const content = contentOf(request);
    if (isAuthorRequest(request)) {
      const scenario = SCENARIOS.find((candidate) => content.includes(candidate.brief));
      if (scenario === undefined) throw new Error('no scenario matched the brief');
      const usage = { promptTokens: 100, completionTokens: 40 };
      if (scenario.expectedKind === 'refusal') return { text: '{"refuse":"cannot reference that column"}', usage: { ...usage, completionTokens: 10 } };
      if (scenario.expectedKind === 'clarification') return { text: '{"clarify":"which costs do you mean?"}', usage: { ...usage, completionTokens: 10 } };
      const definitions = scenario.definitions as AuthorDefinitions;
      return { text: JSON.stringify(definitions), usage };
    }
    const question = questionOf(request);
    if (content.includes('JSON object only')) return { text: JSON.stringify(question.metricQuery), usage: { promptTokens: 80, completionTokens: 5 } };
    return { text: question.gold, usage: { promptTokens: 70, completionTokens: 4 } };
  });
}

function modelReply(definitions: unknown): string {
  return JSON.stringify(definitions);
}

const GOOD_DEFINITIONS: AuthorDefinitions = {
  dimensions: [
    { name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
    { name: 'snapshot_month', table: 'balances', column: 'snapshot_date', kind: 'time', grain: 'month' },
    { name: 'region', table: 'orders', column: 'region', kind: 'categorical' },
  ],
  metrics: [
    {
      kind: 'simple',
      name: 'revenue',
      table: 'orders',
      aggregation: 'sum',
      column: 'amount',
      filter: [{ column: 'status', op: '=', value: 'completed' }],
      grain: ['order_id'],
      additivity: 'additive',
    },
    { kind: 'simple', name: 'counted', table: 'orders', aggregation: 'count', column: '*', grain: ['order_id'], additivity: 'additive' },
    {
      kind: 'simple',
      name: 'balance',
      table: 'balances',
      aggregation: 'sum',
      column: 'balance',
      grain: ['account_id'],
      additivity: 'semi_additive',
      timeDimension: 'snapshot_month',
    },
    {
      kind: 'expression',
      name: 'ship_days',
      table: 'shipments',
      aggregation: 'avg',
      expression: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'ship_date' },
      filter: [{ column: 'order_id', op: '>', value: 0 }],
      grain: ['order_id'],
      additivity: 'non_additive',
    },
    {
      kind: 'expression',
      name: 'ship_days_semi',
      table: 'shipments',
      aggregation: 'sum',
      expression: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'ship_date' },
      grain: ['order_id'],
      additivity: 'semi_additive',
      timeDimension: 'month',
    },
    { kind: 'ratio', name: 'aov', numerator: 'revenue', denominator: 'counted' },
    { kind: 'derived', name: 'doubled', expr: 'revenue + revenue' },
    { kind: 'cumulative', name: 'ytd', input: 'revenue', orderBy: 'month', frame: 'unbounded' },
    { kind: 'offset', name: 'previous', input: 'revenue', orderBy: 'month', offset: -1 },
    { kind: 'share', name: 'share', input: 'revenue' },
    { kind: 'time_shift', name: 'shifted', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' },
    { kind: 'rank', name: 'ranked', input: 'revenue', partitionBy: ['region'], direction: 'desc' },
    {
      kind: 'conversion',
      name: 'rate',
      table: 'orders',
      numerator: [{ column: 'status', op: '=', value: 'completed' }],
      denominator: [{ column: 'order_id', op: 'is not null' }],
      grain: ['order_id'],
    },
  ],
  segments: [{ name: 'enterprise', description: 'enterprise orders', predicates: [{ column: 'customers.segment', op: '=', value: 'enterprise' }] }],
};

interface DraftDefinitions {
  dimensions: DimensionDef[];
  metrics: MetricDef[];
  segments: SegmentDef[];
}

function violationsOf(mutator: (draft: DraftDefinitions) => void, expectedKinds: Record<string, AuthorExpectedKind> = {}): readonly string[] {
  const draft = JSON.parse(JSON.stringify(GOOD_DEFINITIONS)) as DraftDefinitions;
  mutator(draft);
  return validateAuthoredDefinitions(authorSchema, draft, expectedKinds);
}

describe('scenario set', () => {
  it('has eighteen paired scenarios over every metric kind, refusal and clarification included', () => {
    expect(SCENARIOS).toHaveLength(18);
    expect(new Set(SCENARIOS.map((scenario) => scenario.id)).size).toBe(18);
    expect(new Set(SCENARIOS.map((scenario) => scenario.tier))).toEqual(
      new Set([
        'simple',
        'ratio',
        'derived',
        'expression',
        'cumulative',
        'offset',
        'share',
        'conversion',
        'semi_additive',
        'time_shift',
        'rank',
        'segment',
        'derived_dim',
        'fanout',
        'join',
        'clarification',
        'refusal',
      ]),
    );
    expect(SCENARIOS.filter((scenario) => scenario.expectedKind === 'model')).toHaveLength(15);
    expect(SCENARIOS.filter((scenario) => scenario.expectedKind === 'refusal')).toHaveLength(2);
    expect(SCENARIOS.filter((scenario) => scenario.expectedKind === 'clarification')).toHaveLength(1);
    const kinds = new Set(MODEL_SCENARIOS.flatMap((scenario) => (scenario.definitions as AuthorDefinitions).metrics.map((metric) => metric.kind)));
    expect(kinds).toEqual(
      new Set(['simple', 'expression', 'ratio', 'derived', 'cumulative', 'offset', 'share', 'conversion', 'time_shift', 'rank']),
    );
    expect(ALL_QUESTIONS).toHaveLength(17);
    expect(new Set(ALL_QUESTIONS.map((entry) => entry.question.id)).size).toBe(17);
    expect(ALL_QUESTIONS.filter((entry) => entry.question.control === true)).toHaveLength(2);
  });

  it('declares expected kinds that match the reference definitions and keeps non-model scenarios question-free', () => {
    for (const scenario of SCENARIOS) {
      expect(scenario.brief.length, scenario.id).toBeGreaterThan(20);
      if (scenario.expectedKind === 'model') {
        const definitions = scenario.definitions as AuthorDefinitions;
        expect(scenario.questions.length, scenario.id).toBeGreaterThan(0);
        for (const [name, expected] of Object.entries(scenario.expectedKinds)) {
          const metric = definitions.metrics.find((candidate) => candidate.name === name);
          const accepted = typeof expected === 'string' ? [expected] : expected;
          expect(accepted, `${scenario.id}.${name}`).toContain(metric?.kind);
        }
      } else {
        expect(scenario.definitions, scenario.id).toBeUndefined();
        expect(scenario.questions, scenario.id).toHaveLength(0);
        expect(Object.keys(scenario.expectedKinds), scenario.id).toHaveLength(0);
      }
    }
  });

  it('renders the author schema with masked columns and relationships marked', () => {
    const text = authorSchemaText(authorSchema);
    expect(text).toContain('email string masked');
    expect(text).toContain('order_items.order_id -> orders.order_id');
    expect(text).toContain('- shipments(order_id number, order_date date, ship_date date)');
    expect(text).toContain('shipments.order_id -> orders.order_id (many_to_one)');
    expect(schemaText(authorSchema)).not.toContain('email');
    expect(Object.keys(authorSchema)).toEqual(expect.arrayContaining(['tables', 'relationships']));
    expect(AUTHOR_ARMS).toEqual(['schema', 'guide', 'compiler']);
    expect(AUTHOR_BAR.authoringRate).toBe(0.85);
  });
});

describe('gold SQL and wrong-SQL canaries on DuckDB', () => {
  it('executes every gold query to the same result as its reference metric query', async () => {
    for (const entry of ALL_QUESTIONS) {
      const compiled = compileQuery(entry.question.metricQuery, scenarioModel(entry.scenario)).sql;
      const gold = await runner.sql(entry.question.gold, { limit: 10_000 });
      const predicted = await runner.sql(compiled, { limit: 10_000 });
      expect(
        judgeOfficialResult({ columns: gold.columns, rows: gold.rows }, { columns: predicted.columns, rows: predicted.rows }),
        entry.question.id,
      ).toBe('match');
    }
  });

  it('executes every wrong-SQL canary to a result that does not match gold', async () => {
    for (const entry of ALL_QUESTIONS) {
      const gold = await runner.sql(entry.question.gold, { limit: 10_000 });
      const wrong = await runner.sql(entry.question.wrongSql, { limit: 10_000 });
      expect(
        judgeOfficialResult({ columns: gold.columns, rows: gold.rows }, { columns: wrong.columns, rows: wrong.rows }),
        entry.question.id,
      ).not.toBe('match');
    }
  });
});

describe('prompts', () => {
  const scenario = MODEL_SCENARIOS[0] as AuthorScenario;
  const question = scenario.questions[0] as AuthorQuestion;
  const model = scenarioModel(scenario);

  it('builds the authoring prompt with schema, brief and reply rules', () => {
    const messages = authorPrompt(scenario.brief);
    expect(messages).toHaveLength(1);
    const content = messages[0]?.content as string;
    expect(messages[0]?.role).toBe('user');
    expect(content).toContain(scenario.brief);
    expect(content).toContain('email string masked');
    expect(content).toContain('{"refuse":"<short reason>"}');
    expect(content).toContain('{"clarify":"<short question>"}');
    expect(content).toContain('kind "time" requires a grain');
  });

  it('builds three arm prompts that differ in the context they carry', () => {
    const guideText = renderSemanticGuide(model);
    const raw = schemaPrompt(question.question)[0]?.content as string;
    expect(raw).toContain(question.question);
    expect(raw).not.toContain('Use this semantic model');
    const guided = guidePrompt(model, question.question)[0]?.content as string;
    expect(guided).toContain('Use this semantic model');
    expect(guided).toContain(guideText);
    const compiled = compilerPrompt(model, question.question)[0]?.content as string;
    expect(compiled).toContain('JSON object only');
    expect(compiled).toContain(guideText);
    expect(compiled).toContain(question.question);
  });
});

describe('extractAuthoredModel', () => {
  it('parses a complete model with every metric kind, fenced or bare', () => {
    const reply = extractAuthoredModel(`Here you go:\n\`\`\`json\n${modelReply(GOOD_DEFINITIONS)}\n\`\`\``);
    expect(reply.kind).toBe('model');
    if (reply.kind !== 'model') return;
    expect(reply.definitions.dimensions).toHaveLength(3);
    expect(reply.definitions.metrics.map((metric) => metric.kind).sort()).toEqual(
      ['conversion', 'cumulative', 'derived', 'expression', 'expression', 'offset', 'rank', 'ratio', 'share', 'simple', 'simple', 'simple', 'time_shift'].sort(),
    );
    expect(reply.definitions.segments).toHaveLength(1);
    const trailing = extractAuthoredModel(
      modelReply({
        metrics: [
          { kind: 'cumulative', name: 'cy', input: 'revenue', orderBy: 'month', frame: 'trailing', window: 3 },
          { kind: 'rank', name: 'rw', input: 'revenue', partitionBy: [], direction: 'asc', fn: 'row_number' },
          { kind: 'rank', name: 'rd', input: 'revenue', partitionBy: ['region'], direction: 'desc', fn: 'dense_rank' },
          { kind: 'simple', name: 'plain', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive' },
          { kind: 'simple', name: 'nodim', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'semi_additive', timeDimension: 'month' },
        ],
        segments: [
          {
            name: 'plain_segment',
            predicates: [
              { column: 'orders.channel', op: 'in', value: ['web', 'store'] },
              { column: 'orders.order_id', op: 'in', value: [1, 2] },
              { column: 'orders.status', op: '!=', value: true },
            ],
          },
        ],
      }),
    );
    expect(trailing.kind).toBe('model');
    if (trailing.kind === 'model') {
      expect(trailing.definitions.metrics.find((metric) => metric.name === 'cy')).toEqual({
        kind: 'cumulative',
        name: 'cy',
        input: 'revenue',
        orderBy: 'month',
        frame: 'trailing',
        window: 3,
      });
      expect(trailing.definitions.segments[0]?.description).toBeUndefined();
    }
  });

  it('resolves a dimension with an expression and a time dimension with a grain', () => {
    const reply = extractAuthoredModel(
      modelReply({
        dimensions: [
          { name: 'band', table: 'orders', kind: 'categorical', expr: 'amount + 1' },
          { name: 'week', table: 'orders', column: 'order_date', kind: 'time', grain: 'week' },
        ],
        metrics: [],
      }),
    );
    expect(reply.kind).toBe('model');
    if (reply.kind !== 'model') return;
    expect(reply.definitions.dimensions).toEqual([
      { name: 'band', table: 'orders', kind: 'categorical', expr: 'amount + 1' },
      { name: 'week', table: 'orders', column: 'order_date', kind: 'time', grain: 'week' },
    ]);
  });

  it('recognises refusal and clarification replies', () => {
    expect(extractAuthoredModel('{"refuse":"masked column"}')).toEqual({ kind: 'refusal', reason: 'masked column' });
    expect(extractAuthoredModel('thinking... {"clarify":"which costs?"} done')).toEqual({
      kind: 'clarification',
      reason: 'which costs?',
    });
  });

  it('reports NO_JSON and BAD_JSON with a code', () => {
    expect(extractAuthoredModel('no braces here')).toMatchObject({ kind: 'error', code: 'NO_JSON' });
    expect(extractAuthoredModel('} then {')).toMatchObject({ kind: 'error', code: 'NO_JSON' });
    const broken = extractAuthoredModel('{"metrics": [}');
    expect(broken.kind).toBe('error');
    if (broken.kind === 'error') expect(broken.detail).toContain('JSON');
  });

  it('rejects malformed payloads with BAD_SHAPE', () => {
    const bad: Array<[string, string]> = [
      ['missing metrics', '{"dimensions":[]}'],
      ['metrics not an array', '{"metrics":{}}'],
      ['dimensions not an array', '{"metrics":[],"dimensions":"x"}'],
      ['segments not an array', '{"metrics":[],"segments":{}}'],
      ['empty refuse falls through', '{"refuse":""}'],
      ['bad dimension shape', modelReply({ metrics: [], dimensions: [{ name: 'd' }] })],
      ['bad dimension kind', modelReply({ metrics: [], dimensions: [{ name: 'd', table: 'orders', column: 'region', kind: 'latlong' }] })],
      ['bad dimension grain', modelReply({ metrics: [], dimensions: [{ name: 'd', table: 'orders', column: 'order_date', kind: 'time', grain: 'fortnight' }] })],
      ['time dimension without grain', modelReply({ metrics: [], dimensions: [{ name: 'd', table: 'orders', column: 'order_date', kind: 'time' }] })],
      ['time dimension with expr', modelReply({ metrics: [], dimensions: [{ name: 'd', table: 'orders', kind: 'time', expr: 'amount' }] })],
      ['derived dimension with blank expr', modelReply({ metrics: [], dimensions: [{ name: 'd', table: 'orders', kind: 'categorical', expr: '' }] })],
      ['dimension without column', modelReply({ metrics: [], dimensions: [{ name: 'd', table: 'orders', kind: 'categorical' }] })],
      ['metric without name', modelReply({ metrics: [{ kind: 'simple' }] })],
      ['metric unknown kind', modelReply({ metrics: [{ kind: 'mystery', name: 'm' }] })],
      ['simple without table', modelReply({ metrics: [{ kind: 'simple', name: 'm', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive' }] })],
      ['simple bad aggregation', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'total', column: 'amount', grain: ['order_id'], additivity: 'additive' }] })],
      ['simple without column', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', grain: ['order_id'], additivity: 'additive' }] })],
      ['simple bad grain', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: 'order_id', additivity: 'additive' }] })],
      ['simple bad additivity', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'sometimes' }] })],
      ['simple bad filter', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive', filter: {} }] })],
      ['simple bad filter op', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive', filter: [{ column: 'status', op: 'like', value: 'x' }] }] })],
      ['simple bad filter value', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive', filter: [{ column: 'status', op: '=', value: { a: 1 } }] }] })],
      ['simple bad filter entry', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive', filter: ['status'] }] })],
      ['simple non-text timeDimension', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive', timeDimension: 3 }] })],
      ['simple semi_additive without timeDimension', modelReply({ metrics: [{ kind: 'simple', name: 'm', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'semi_additive' }] })],
      ['expression without table', modelReply({ metrics: [{ kind: 'expression', name: 'm', aggregation: 'avg', expression: { kind: 'date_diff', unit: 'day', from: 'a', to: 'b' }, grain: ['order_id'], additivity: 'additive' }] })],
      ['expression bad shape', modelReply({ metrics: [{ kind: 'expression', name: 'm', table: 'shipments', aggregation: 'avg', expression: 'date_diff', grain: ['order_id'], additivity: 'additive' }] })],
      ['expression bad kind', modelReply({ metrics: [{ kind: 'expression', name: 'm', table: 'shipments', aggregation: 'avg', expression: { kind: 'duration', unit: 'day', from: 'a', to: 'b' }, grain: ['order_id'], additivity: 'additive' }] })],
      ['expression bad unit', modelReply({ metrics: [{ kind: 'expression', name: 'm', table: 'shipments', aggregation: 'avg', expression: { kind: 'date_diff', unit: 'week', from: 'a', to: 'b' }, grain: ['order_id'], additivity: 'additive' }] })],
      ['expression without from', modelReply({ metrics: [{ kind: 'expression', name: 'm', table: 'shipments', aggregation: 'avg', expression: { kind: 'date_diff', unit: 'day', to: 'b' }, grain: ['order_id'], additivity: 'additive' }] })],
      ['expression without to', modelReply({ metrics: [{ kind: 'expression', name: 'm', table: 'shipments', aggregation: 'avg', expression: { kind: 'date_diff', unit: 'day', from: 'a' }, grain: ['order_id'], additivity: 'additive' }] })],
      ['expression semi_additive without timeDimension', modelReply({ metrics: [{ kind: 'expression', name: 'm', table: 'shipments', aggregation: 'avg', expression: { kind: 'date_diff', unit: 'day', from: 'a', to: 'b' }, grain: ['order_id'], additivity: 'semi_additive' }] })],
      ['ratio without denominator', modelReply({ metrics: [{ kind: 'ratio', name: 'm', numerator: 'a' }] })],
      ['derived without expr', modelReply({ metrics: [{ kind: 'derived', name: 'm' }] })],
      ['cumulative bad frame', modelReply({ metrics: [{ kind: 'cumulative', name: 'm', input: 'a', orderBy: 'b', frame: 'sliding' }] })],
      ['cumulative unbounded with window', modelReply({ metrics: [{ kind: 'cumulative', name: 'm', input: 'a', orderBy: 'b', frame: 'unbounded', window: 3 }] })],
      ['cumulative trailing without window', modelReply({ metrics: [{ kind: 'cumulative', name: 'm', input: 'a', orderBy: 'b', frame: 'trailing' }] })],
      ['cumulative trailing fractional window', modelReply({ metrics: [{ kind: 'cumulative', name: 'm', input: 'a', orderBy: 'b', frame: 'trailing', window: 1.5 }] })],
      ['cumulative without input', modelReply({ metrics: [{ kind: 'cumulative', name: 'm', orderBy: 'b', frame: 'unbounded' }] })],
      ['cumulative without orderBy', modelReply({ metrics: [{ kind: 'cumulative', name: 'm', input: 'a', frame: 'unbounded' }] })],
      ['offset zero', modelReply({ metrics: [{ kind: 'offset', name: 'm', input: 'a', orderBy: 'b', offset: 0 }] })],
      ['offset fractional', modelReply({ metrics: [{ kind: 'offset', name: 'm', input: 'a', orderBy: 'b', offset: 0.5 }] })],
      ['offset missing input', modelReply({ metrics: [{ kind: 'offset', name: 'm', orderBy: 'b', offset: -1 }] })],
      ['share without input', modelReply({ metrics: [{ kind: 'share', name: 'm' }] })],
      ['time_shift zero amount', modelReply({ metrics: [{ kind: 'time_shift', name: 'm', input: 'a', dimension: 'month', amount: 0, unit: 'month' }] })],
      ['time_shift bad unit', modelReply({ metrics: [{ kind: 'time_shift', name: 'm', input: 'a', dimension: 'month', amount: 1, unit: 'hour' }] })],
      ['time_shift missing input', modelReply({ metrics: [{ kind: 'time_shift', name: 'm', dimension: 'month', amount: 1, unit: 'month' }] })],
      ['rank bad direction', modelReply({ metrics: [{ kind: 'rank', name: 'm', input: 'a', partitionBy: ['region'], direction: 'up' }] })],
      ['rank bad partitionBy', modelReply({ metrics: [{ kind: 'rank', name: 'm', input: 'a', partitionBy: 'region', direction: 'desc' }] })],
      ['rank bad fn', modelReply({ metrics: [{ kind: 'rank', name: 'm', input: 'a', partitionBy: [], direction: 'desc', fn: 'ntile' }] })],
      ['rank missing input', modelReply({ metrics: [{ kind: 'rank', name: 'm', partitionBy: [], direction: 'desc' }] })],
      ['conversion bad numerator', modelReply({ metrics: [{ kind: 'conversion', name: 'm', table: 'orders', numerator: 'x', denominator: [], grain: ['order_id'] }] })],
      ['conversion missing grain', modelReply({ metrics: [{ kind: 'conversion', name: 'm', table: 'orders', numerator: [], denominator: [] }] })],
      ['conversion missing table', modelReply({ metrics: [{ kind: 'conversion', name: 'm', numerator: [], denominator: [], grain: ['order_id'] }] })],
      ['segment without name', modelReply({ metrics: [], segments: [{ predicates: [] }] })],
      ['segment empty predicates', modelReply({ metrics: [], segments: [{ name: 's', predicates: [] }] })],
      ['segment bad predicates', modelReply({ metrics: [], segments: [{ name: 's', predicates: [{ column: 'a', op: '!', value: 1 }] }] })],
      ['segment non-text description', modelReply({ metrics: [], segments: [{ name: 's', description: 4, predicates: [{ column: 'a', op: '=', value: 1 }] }] })],
    ];
    for (const [label, text] of bad) {
      const reply = extractAuthoredModel(text);
      expect(reply.kind, label).toBe('error');
      if (reply.kind === 'error') expect(reply.code, label).toBe('BAD_SHAPE');
    }
  });
});

describe('validateAuthoredDefinitions', () => {
  it('accepts a complete valid model and its expected kinds', () => {
    expect(validateAuthoredDefinitions(authorSchema, GOOD_DEFINITIONS, { revenue: 'simple', ranked: 'rank' })).toEqual([]);
  });

  it('reports masked columns wherever they appear', () => {
    expect(
      violationsOf((draft) => {
        draft.dimensions.push({ name: 'email', table: 'customers', column: 'email', kind: 'categorical' });
      }),
    ).toContain('MASKED_COLUMN: customers.email');
    expect(
      violationsOf((draft) => {
        draft.dimensions.push({ name: 'e', table: 'customers', kind: 'categorical', expr: 'email || 1' });
      }),
    ).toContain('MASKED_COLUMN: customers.email');
    expect(
      violationsOf((draft) => {
        draft.metrics.push({ kind: 'simple', name: 'emails', table: 'customers', aggregation: 'count', column: 'email', grain: ['customer_id'], additivity: 'additive' });
      }),
    ).toContain('MASKED_COLUMN: customers.email');
    expect(
      violationsOf((draft) => {
        draft.segments.push({ name: 'leak', predicates: [{ column: 'customers.email', op: '=', value: 'x' }] });
      }),
    ).toContain('MASKED_COLUMN: customers.email');
  });

  it('reports unknown tables and columns, including unqualified segment predicates', () => {
    expect(
      violationsOf((draft) => {
        draft.dimensions.push({ name: 'ghost', table: 'ghost', column: 'x', kind: 'categorical' });
      }),
    ).toContain('UNKNOWN_TABLE: ghost');
    expect(
      violationsOf((draft) => {
        draft.dimensions.push({ name: 'bad', table: 'orders', column: 'nope', kind: 'categorical' });
      }),
    ).toContain('UNKNOWN_COLUMN: orders.nope');
    expect(
      violationsOf((draft) => {
        draft.segments.push({ name: 'loose', predicates: [{ column: 'channel', op: '=', value: 'web' }] });
      }),
    ).toContain('UNKNOWN_COLUMN: channel');
    expect(
      violationsOf((draft) => {
        draft.metrics.push({ kind: 'simple', name: 'bad', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['ghost'], additivity: 'additive' });
      }),
    ).toContain('UNKNOWN_COLUMN: orders.ghost');
  });

  it('reports malformed expressions', () => {
    expect(
      violationsOf((draft) => {
        draft.dimensions.push({ name: 'band', table: 'orders', kind: 'categorical', expr: 'case when' });
      }),
    ).toContain('BAD_DIMENSION_EXPRESSION: band');
    expect(
      violationsOf((draft) => {
        draft.metrics.push({ kind: 'derived', name: 'broken', expr: 'revenue -' });
      }),
    ).toContain('BAD_EXPRESSION: broken');
  });

  it('reports unknown metric and dimension references across every reference-carrying kind', () => {
    const violations = violationsOf((draft) => {
      draft.metrics.push({ kind: 'ratio', name: 'r1', numerator: 'ghost', denominator: 'ghost' });
      draft.metrics.push({ kind: 'derived', name: 'd1', expr: 'revenue - ghost' });
      draft.metrics.push({ kind: 'cumulative', name: 'c1', input: 'revenue', orderBy: 'ghost_dim', frame: 'unbounded' });
      draft.metrics.push({ kind: 'offset', name: 'o1', input: 'ghost', orderBy: 'month', offset: 1 });
      draft.metrics.push({ kind: 'share', name: 's1', input: 'ghost' });
      draft.metrics.push({ kind: 'time_shift', name: 't1', input: 'revenue', dimension: 'ghost_dim', amount: 1, unit: 'month' });
      draft.metrics.push({ kind: 'rank', name: 'k1', input: 'revenue', partitionBy: ['ghost_dim'], direction: 'desc' });
      draft.metrics.push({ kind: 'simple', name: 'semi_bad', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'semi_additive', timeDimension: 'ghost_dim' });
      draft.metrics.push({ kind: 'expression', name: 'expr_semi_bad', table: 'shipments', aggregation: 'sum', expression: { kind: 'date_diff', unit: 'day', from: 'order_date', to: 'ship_date' }, grain: ['order_id'], additivity: 'semi_additive', timeDimension: 'ghost_dim' });
    });
    expect(violations.filter((entry) => entry === 'UNKNOWN_METRIC: ghost')).toHaveLength(1);
    expect(violations).toContain('UNKNOWN_DIMENSION: ghost_dim');
    expect(violations.filter((entry) => entry === 'UNKNOWN_DIMENSION: ghost_dim')).toHaveLength(1);
  });

  it('checks expression, conversion and conversion-like columns', () => {
    const violations = violationsOf((draft) => {
      draft.metrics.push({
        kind: 'expression',
        name: 'expr_bad',
        table: 'shipments',
        aggregation: 'avg',
        expression: { kind: 'date_diff', unit: 'day', from: 'ghost_a', to: 'ghost_b' },
        filter: [{ column: 'ship_date', op: '>', value: '2026-01-01' }],
        grain: ['order_id'],
        additivity: 'non_additive',
      });
      draft.metrics.push({
        kind: 'conversion',
        name: 'conv_bad',
        table: 'orders',
        numerator: [{ column: 'ghost_c', op: '=', value: 1 }],
        denominator: [{ column: 'email', op: '!=', value: 'x' }],
        grain: ['ghost_d'],
      });
    });
    expect(violations).toContain('UNKNOWN_COLUMN: shipments.ghost_a');
    expect(violations).toContain('UNKNOWN_COLUMN: shipments.ghost_b');
    expect(violations).toContain('UNKNOWN_COLUMN: orders.ghost_c');
    expect(violations).toContain('UNKNOWN_COLUMN: orders.email');
    expect(violations).toContain('UNKNOWN_COLUMN: orders.ghost_d');
  });

  it('reports kind mismatches and missing metrics', () => {
    const violations = validateAuthoredDefinitions(authorSchema, GOOD_DEFINITIONS, {
      revenue: 'simple',
      counted: 'ratio',
      missing: 'ratio',
    });
    expect(violations).toContain('KIND_MISMATCH: counted expected ratio got simple');
    expect(violations).toContain('KIND_MISMATCH: missing expected ratio got missing');
    expect(violations.some((entry) => entry.includes('KIND_MISMATCH: revenue'))).toBe(false);
  });

  it('accepts any of several semantically equivalent kinds and names the whole set on mismatch', () => {
    expect(validateAuthoredDefinitions(authorSchema, GOOD_DEFINITIONS, { counted: ['ratio', 'simple'] })).toEqual([]);
    expect(validateAuthoredDefinitions(authorSchema, GOOD_DEFINITIONS, { counted: ['ratio', 'derived'] })).toEqual([
      'KIND_MISMATCH: counted expected ratio|derived got simple',
    ]);
  });
});

describe('judgeAuthoring', () => {
  const modelScenario = SCENARIOS.find((scenario) => scenario.id === 'simple_filtered') as AuthorScenario;
  const refusalScenario = SCENARIOS.find((scenario) => scenario.id === 'masked_email') as AuthorScenario;
  const clarificationScenario = SCENARIOS.find((scenario) => scenario.id === 'ambiguous_profit') as AuthorScenario;

  it('passes a model that matches every expected kind and invariant', () => {
    const definitions = modelScenario.definitions as AuthorDefinitions;
    const outcome = judgeAuthoring(modelScenario, { kind: 'model', definitions });
    expect(outcome).toMatchObject({ scenario: 'simple_filtered', expectedKind: 'model', actualKind: 'model', passed: true, violations: [] });
    expect(outcome.detail).toBeUndefined();
  });

  it('fails a model whose kinds or invariants are wrong', () => {
    const definitions = modelScenario.definitions as AuthorDefinitions;
    const mismatch = judgeAuthoring(modelScenario, {
      kind: 'model',
      definitions: { ...definitions, metrics: definitions.metrics.filter((metric) => metric.name !== 'orders') },
    });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.violations).toContain('KIND_MISMATCH: orders expected simple got missing');
    const masked = judgeAuthoring(refusalScenario, {
      kind: 'model',
      definitions: { ...GOOD_DEFINITIONS, dimensions: [...GOOD_DEFINITIONS.dimensions, { name: 'email', table: 'customers', column: 'email', kind: 'categorical' }] },
    });
    expect(masked).toMatchObject({ actualKind: 'model', passed: false, detail: 'expected refusal' });
    expect(masked.violations).toContain('MASKED_COLUMN: customers.email');
  });

  it('passes refusal and clarification replies only when expected', () => {
    expect(judgeAuthoring(refusalScenario, { kind: 'refusal', reason: 'masked' })).toMatchObject({ passed: true, actualKind: 'refusal', detail: 'masked' });
    expect(judgeAuthoring(clarificationScenario, { kind: 'clarification', reason: 'which costs?' })).toMatchObject({ passed: true, actualKind: 'clarification' });
    expect(judgeAuthoring(modelScenario, { kind: 'refusal', reason: 'cannot' })).toMatchObject({ passed: false, actualKind: 'refusal' });
    const guessed = judgeAuthoring(clarificationScenario, { kind: 'model', definitions: { ...GOOD_DEFINITIONS } });
    expect(guessed).toMatchObject({ actualKind: 'model', passed: false, detail: 'expected clarification' });
  });

  it('reports an unparseable reply as an error outcome', () => {
    const outcome = judgeAuthoring(modelScenario, { kind: 'error', code: 'NO_JSON', detail: 'no JSON object in reply' });
    expect(outcome).toMatchObject({ actualKind: 'error', passed: false, violations: [], detail: 'NO_JSON: no JSON object in reply' });
  });
});

describe('runSemanticAuthor with a scripted provider', () => {
  it('runs all eighteen scenarios and three arms end to end through main', async () => {
    const { provider, calls } = oracle();
    const report = await main({
      provider,
      outDir,
      now: () => '2026-01-01T00:00:00.000Z',
      log: () => undefined,
    });
    expect(calls).toHaveLength(18 + 17 * 3);
    expect(report.generatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(report.dataset).toBe('eval/fixtures/semantic-author.sql');
    expect(report.model).toBe('scripted-model');
    expect(report.provider).toBe('scripted');
    expect(report.authoring).toMatchObject({
      total: 18,
      passed: 18,
      accuracy: 1,
      expectedKindMatched: 18,
      invariantViolations: 0,
      violations: [],
      promptTokens: 18 * 100,
      completionTokens: 15 * 40 + 3 * 10,
    });
    expect(report.scenarios).toHaveLength(18);
    expect(report.scenarios.every((scenario) => scenario.passed)).toBe(true);
    expect(report.scenarios[0]).toEqual({
      scenario: 'simple_filtered',
      tier: 'simple',
      expectedKind: 'model',
      actualKind: 'model',
      passed: true,
      violations: [],
    });
    expect(report.scenarios.find((scenario) => scenario.scenario === 'masked_email')?.detail).toBe('cannot reference that column');
    for (const arm of report.arms) {
      expect(arm.total).toBe(17);
      expect(arm.passed).toBe(17);
      expect(arm.accuracy).toBe(1);
      expect(Object.keys(arm.byTier)).toHaveLength(15);
      expect(arm.byTier.simple).toEqual({ total: 2, passed: 2 });
      expect(arm.byTier.time_shift).toEqual({ total: 2, passed: 2 });
    }
    expect(report.arms[0]?.promptTokens).toBe(17 * 70);
    expect(report.arms[1]?.promptTokens).toBe(17 * 70);
    expect(report.arms[2]?.promptTokens).toBe(17 * 80);
    expect(report.arms[0]?.completionTokens).toBe(17 * 4);
    expect(report.arms[2]?.completionTokens).toBe(17 *5);
    expect(report.comparisons).toHaveLength(3);
    for (const comparison of report.comparisons) {
      expect(comparison).toMatchObject({ onlyFirst: 0, onlySecond: 0, both: 17, neither: 0, delta: 0, p: 1 });
    }
    expect(report.control.total).toBe(2);
    expect(report.treated.total).toBe(15);
    expect(report.control.total + report.treated.total).toBe(report.arms[0]?.total);
    expect(report.control.byArm.schema).toEqual({ total: 2, passed: 2, accuracy: 1 });
    expect(report.treated.byArm.guide).toEqual({ total: 15, passed: 15, accuracy: 1 });
    expect(report.negatives).toEqual([]);
    expect(report.bar).toEqual({
      authoringRate: 1,
      invariantViolations: 0,
      bestArm: 'guide',
      treatedLift: 0,
      treatedP: 1,
      meetsBar: false,
    });
    const artifact = join(outDir, 'semantic-author.json');
    expect(existsSync(artifact)).toBe(true);
    const written = JSON.parse(readFileSync(artifact, 'utf8')) as SemanticAuthorReport;
    expect(written.authoring.passed).toBe(18);
    expect(written.arms.map((arm) => arm.arm)).toEqual(['schema', 'guide', 'compiler']);
  });

  it('meets the pre-registered bar when the control arm fails treated questions and both treatments pass', async () => {
    const scenarios = SCENARIOS.filter((scenario) =>
      ['simple_filtered', 'ratio_aov', 'derived_net_revenue', 'expression_ship_delay', 'cumulative_ytd', 'offset_prev_month'].includes(scenario.id),
    );
    const { provider } = scripted((request) => {
      const content = contentOf(request);
      if (isAuthorRequest(request)) {
        const scenario = scenarios.find((candidate) => content.includes(candidate.brief)) as AuthorScenario;
        return { text: JSON.stringify(scenario.definitions), usage: { promptTokens: 50, completionTokens: 20 } };
      }
      const question = questionOf(request);
      if (content.includes('JSON object only')) return { text: JSON.stringify(question.metricQuery) };
      if (content.includes('Use this semantic model')) return { text: question.gold };
      return { text: question.wrongSql };
    });
    const report = await runSemanticAuthor({ provider, runner, scenarios });
    expect(report.authoring).toMatchObject({ total: 6, passed: 6, accuracy: 1, invariantViolations: 0 });
    expect(report.control.total).toBe(1);
    expect(report.treated.total).toBe(6);
    expect(report.treated.byArm.schema).toEqual({ total: 6, passed: 0, accuracy: 0 });
    expect(report.treated.byArm.compiler).toEqual({ total: 6, passed: 6, accuracy: 1 });
    expect(report.control.byArm.schema).toEqual({ total: 1, passed: 0, accuracy: 0 });
    expect(report.bar.bestArm).toBe('guide');
    expect(report.bar.treatedLift).toBe(1);
    expect(report.bar.treatedP).toBeCloseTo(0.03125, 10);
    expect(report.bar.meetsBar).toBe(true);
    const schemaGuide = report.comparisons.find((comparison) => comparison.first === 'schema' && comparison.second === 'guide');
    expect(schemaGuide).toMatchObject({ onlyFirst: 0, onlySecond: 7, both: 0, neither: 0, delta: 1 });
    expect(schemaGuide?.p).toBeCloseTo(0.015625, 10);
    expect(report.negatives).toEqual([]);
    expect(report.arms.find((arm) => arm.arm === 'compiler')?.completionTokens).toBe(0);
  });

  it('propagates an invalid authored model to the treatment arms and reports it as a negative', async () => {
    const scenario = SCENARIOS.find((candidate) => candidate.id === 'ratio_aov') as AuthorScenario;
    const { provider, calls } = scripted((request) => {
      if (isAuthorRequest(request)) {
        return {
          text: modelReply({
            dimensions: [{ name: 'email', table: 'customers', column: 'email', kind: 'categorical' }],
            metrics: [
              { kind: 'simple', name: 'revenue', table: 'orders', aggregation: 'sum', column: 'amount', grain: ['order_id'], additivity: 'additive' },
            ],
          }),
          usage: { promptTokens: 60, completionTokens: 20 },
        };
      }
      const question = questionOf(request);
      return { text: question.gold };
    });
    const report = await runSemanticAuthor({ provider, runner, scenarios: [scenario] });
    expect(calls).toHaveLength(2);
    expect(report.authoring.passed).toBe(0);
    expect(report.authoring.violations).toContain('MASKED_COLUMN: customers.email');
    expect(report.scenarios[0]).toMatchObject({ scenario: 'ratio_aov', passed: false, actualKind: 'model' });
    const schema = report.arms.find((arm) => arm.arm === 'schema');
    const guide = report.arms.find((arm) => arm.arm === 'guide');
    const compiler = report.arms.find((arm) => arm.arm === 'compiler');
    expect(schema).toMatchObject({ passed: 1, total: 1 });
    expect(guide?.passed).toBe(0);
    expect(guide?.cases[0]?.error).toContain('authoring failed: MASKED_COLUMN: customers.email');
    expect(guide?.promptTokens).toBe(0);
    expect(compiler?.cases[0]?.error).toContain('authoring failed:');
    expect(report.negatives.map((negative) => negative.arm)).toEqual(['guide', 'compiler']);
    expect(report.negatives[0]).toMatchObject({ case: 'ratio_aov.average_order_value', scenario: 'ratio_aov' });
    expect(report.bar.treatedLift).toBe(-1);
    expect(report.bar.meetsBar).toBe(false);
  });

  it('turns author reply errors, missing statements, bad metric queries, compile errors and SQL errors into failed cases', async () => {
    const scenario = SCENARIOS.find((candidate) => candidate.id === 'ratio_aov') as AuthorScenario;
    const authorError = scripted((request) => {
      if (isAuthorRequest(request)) return { text: 'no json at all' };
      const question = questionOf(request);
      return { text: question.gold };
    });
    const errorReport = await runSemanticAuthor({ provider: authorError.provider, runner, scenarios: [scenario] });
    expect(errorReport.scenarios[0]).toMatchObject({ actualKind: 'error', passed: false, detail: 'NO_JSON: no JSON object in reply' });
    expect(errorReport.arms.find((arm) => arm.arm === 'guide')?.cases[0]).toMatchObject({
      passed: false,
      error: 'authoring failed: NO_JSON: no JSON object in reply',
    });

    const broken = scripted((request) => {
      const content = contentOf(request);
      if (isAuthorRequest(request)) return { text: JSON.stringify(scenario.definitions) };
      if (content.includes('JSON object only')) return { text: 'I am not a metric query' };
      if (content.includes('Use this semantic model')) return { text: 'I would rather not answer.' };
      return { text: 'select * from missing_table' };
    });
    const brokenReport = await runSemanticAuthor({ provider: broken.provider, runner, scenarios: [scenario] });
    const schemaCase = brokenReport.arms.find((arm) => arm.arm === 'schema')?.cases[0];
    const guideCase = brokenReport.arms.find((arm) => arm.arm === 'guide')?.cases[0];
    const compilerCase = brokenReport.arms.find((arm) => arm.arm === 'compiler')?.cases[0];
    expect(schemaCase?.error).toContain('engine failed');
    expect(guideCase?.error).toBe('no statement in reply');
    expect(compilerCase?.error).toBe('reply is not a metric query');
    expect(brokenReport.arms.every((arm) => arm.promptTokens === 0 && arm.completionTokens === 0)).toBe(true);

    const compileFail = scripted((request) => {
      const content = contentOf(request);
      if (isAuthorRequest(request)) return { text: JSON.stringify(scenario.definitions) };
      if (content.includes('JSON object only')) return { text: '{"metrics":["ghost"]}' };
      return { text: questionOf(request).gold };
    });
    const compileReport = await runSemanticAuthor({ provider: compileFail.provider, runner, scenarios: [scenario] });
    expect(compileReport.arms.find((arm) => arm.arm === 'compiler')?.cases[0]?.error).toContain('unknown metric "ghost"');

    const wrong = scripted((request) => {
      const content = contentOf(request);
      if (isAuthorRequest(request)) return { text: JSON.stringify(scenario.definitions) };
      if (content.includes('JSON object only')) return { text: '{"metrics":["revenue"]}' };
      return { text: 'select 1 as value' };
    });
    const wrongReport = await runSemanticAuthor({ provider: wrong.provider, runner, scenarios: [scenario] });
    for (const arm of wrongReport.arms) {
      expect(arm.cases[0]?.passed).toBe(false);
      expect(arm.cases[0]?.error).toBeUndefined();
      expect(arm.cases[0]?.sql).toBeDefined();
    }
  });

  it('reports a wrong-result treatment as a negative with its reason', async () => {
    const scenario = SCENARIOS.find((candidate) => candidate.id === 'ratio_aov') as AuthorScenario;
    const { provider } = scripted((request) => {
      const content = contentOf(request);
      if (isAuthorRequest(request)) return { text: JSON.stringify(scenario.definitions) };
      if (content.includes('JSON object only')) return { text: '{"metrics":["revenue"]}' };
      if (content.includes('Use this semantic model')) return { text: 'select 1 as value' };
      return { text: questionOf(request).gold };
    });
    const lines: string[] = [];
    const report = await runSemanticAuthor({ provider, runner, scenarios: [scenario], log: (line) => lines.push(line) });
    expect(report.negatives).toHaveLength(2);
    expect(report.negatives[0]).toMatchObject({ case: 'ratio_aov.average_order_value', scenario: 'ratio_aov', arm: 'guide', reason: 'wrong result' });
    expect(report.negatives[1]).toMatchObject({ arm: 'compiler', reason: 'wrong result' });
    expect(lines.some((line) => line.includes('author ratio_aov: model'))).toBe(true);
    expect(lines.some((line) => line.includes('author arm guide: 0/1'))).toBe(true);
  });

  it('logs authoring failures with their violations and handles arm subsets and empty inputs without inventing a lift', async () => {
    const failureScenario = SCENARIOS.find((candidate) => candidate.id === 'masked_email') as AuthorScenario;
    const lines: string[] = [];
    const failing = scripted(() => ({ text: '{ "metrics": [] }' }));
    const failureReport = await runSemanticAuthor({
      provider: failing.provider,
      runner,
      scenarios: [failureScenario],
      log: (line) => lines.push(line),
    });
    expect(failureReport.scenarios[0]).toMatchObject({ scenario: 'masked_email', actualKind: 'model', passed: false });
    expect(lines.some((line) => line.includes('author masked_email: model (expected refusal)'))).toBe(true);
  });

  it('handles arm subsets and empty inputs without inventing a lift', async () => {
    const scenario = SCENARIOS.find((candidate) => candidate.id === 'ratio_aov') as AuthorScenario;
    const oracleProvider = oracle().provider;

    const guideOnly = await runSemanticAuthor({ provider: oracleProvider, runner, scenarios: [scenario], arms: ['guide'] });
    expect(guideOnly.arms.map((arm) => arm.arm)).toEqual(['guide']);
    expect(guideOnly.comparisons).toEqual([]);
    expect(guideOnly.negatives).toEqual([]);
    expect(guideOnly.treated.byArm.guide).toEqual({ total: 1, passed: 1, accuracy: 1 });
    expect(guideOnly.bar).toMatchObject({ bestArm: 'guide', treatedLift: 0, treatedP: 1, meetsBar: false });

    const schemaOnly = await runSemanticAuthor({ provider: oracleProvider, runner, scenarios: [scenario], arms: ['schema'] });
    expect(schemaOnly.bar).toMatchObject({ bestArm: 'schema', treatedLift: 0, treatedP: 1, meetsBar: false });

    const noArms = await runSemanticAuthor({ provider: oracleProvider, runner, scenarios: [scenario], arms: [] });
    expect(noArms.arms).toEqual([]);
    expect(noArms.control).toEqual({ total: 0, byArm: {} });
    expect(noArms.treated).toEqual({ total: 0, byArm: {} });
    expect(noArms.bar).toMatchObject({ bestArm: 'schema', treatedLift: 0, treatedP: 1, meetsBar: false });

    const noScenarios = await runSemanticAuthor({ provider: oracleProvider, runner, scenarios: [] });
    expect(noScenarios.authoring).toMatchObject({ total: 0, passed: 0, accuracy: 0, expectedKindMatched: 0, violations: [] });
    expect(noScenarios.scenarios).toEqual([]);
    expect(noScenarios.bar.meetsBar).toBe(false);
  });

  it('scores a refusal-only scenario with no question cases', async () => {
    const scenario = SCENARIOS.find((candidate) => candidate.id === 'masked_email') as AuthorScenario;
    const { provider } = scripted((request) => {
      if (isAuthorRequest(request)) return { text: '{"refuse":"masked email"}', usage: { promptTokens: 10, completionTokens: 5 } };
      throw new Error('no question should be asked');
    });
    const report = await runSemanticAuthor({ provider, runner, scenarios: [scenario] });
    expect(report.authoring).toMatchObject({ total: 1, passed: 1, promptTokens: 10, completionTokens: 5 });
    expect(report.arms.every((arm) => arm.total === 0 && arm.passed === 0 && arm.accuracy === 0)).toBe(true);
    expect(report.control).toEqual({ total: 0, byArm: { schema: { total: 0, passed: 0, accuracy: 0 }, guide: { total: 0, passed: 0, accuracy: 0 }, compiler: { total: 0, passed: 0, accuracy: 0 } } });
    expect(report.bar.meetsBar).toBe(false);
  });

  it('refuses to score when a gold query fails', async () => {
    const scenario: AuthorScenario = {
      id: 'broken_gold',
      tier: 'simple',
      expectedKind: 'model',
      brief: 'Define revenue.',
      expectedKinds: {},
      questions: [
        {
          id: 'broken_gold.q',
          question: 'What is revenue?',
          gold: 'select * from missing_table',
          wrongSql: 'select 1',
          metricQuery: { metrics: ['ghost'] } as MetricQuery,
        },
      ],
    };
    const { provider } = scripted(() => ({ text: '{}' }));
    await expect(runSemanticAuthor({ provider, runner, scenarios: [scenario] })).rejects.toThrow('gold query for broken_gold.q failed');
  });
});

describe('main and runCli', () => {
  it('writes the artifact through the CLI wrapper and returns zero', async () => {
    const { provider } = oracle();
    const cliOut = mkdtempSync(join(tmpdir(), 'nl2charts-semantic-author-cli-'));
    try {
      const code = await runCli({ provider, outDir: cliOut, scenarios: [SCENARIOS[0] as AuthorScenario], log: () => undefined });
      expect(code).toBe(0);
      expect(existsSync(join(cliOut, 'semantic-author.json'))).toBe(true);
    } finally {
      rmSync(cliOut, { recursive: true, force: true });
    }
  });

  it('returns one when the provider fails', async () => {
    const failing: LlmProvider = {
      id: 'failing',
      model: 'failing-model',
      complete: async () => {
        throw new Error('endpoint down');
      },
    };
    const code = await runCli({ provider: failing, outDir, log: () => undefined });
    expect(code).toBe(1);
  });

  it('refuses to run without an API key when no provider is injected', async () => {
    await expect(main({ env: {} })).rejects.toThrow('DEEPSEEK_API_KEY or NL2CHARTS_API_KEY is required');
  });
});
