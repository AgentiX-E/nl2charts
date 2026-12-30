/**
 * Deterministic conversation-script benchmark over the semantic fixture — zero model calls.
 *
 * Each script starts from a base `MetricQuery` and asks 1–3 follow-ups. Rule scripts exercise the
 * closed classifier and edit algebra; adversarial scripts expect a named refusal. Every successful
 * edit is checked twice: exact `MetricQuery` match against the gold query, and executed-row match
 * on the same DuckDB fixture the semantic benchmarks use.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { createConversation } from '@agentix-e/nl2charts-ai';
import type { AskPipeline } from '@agentix-e/nl2charts-ai';
import { canonicalJson, createMemoryConversationStore } from '@agentix-e/nl2charts-core/conversation';
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import type { SchemaTable } from '@agentix-e/nl2charts-ai';
import { ROOT } from './run.js';
import { benchModel } from './semantic-bench.js';

/** The 49-question benchmark model plus the share form the "as a share" script asks for. */
export const conversationModel: SemanticModel = {
  ...benchModel,
  metrics: [
    ...benchModel.metrics,
    { kind: 'share', name: 'revenue_share', input: 'revenue' },
  ],
};

export const conversationSchema: readonly SchemaTable[] = conversationModel.tables.map((table) => ({
  table: table.name,
  columns: table.columns,
}));

export interface ConversationTurnSpec {
  readonly question: string;
  readonly expected: MetricQuery | { readonly refusal: 'AMBIGUOUS_FOLLOWUP' | 'UNRESOLVED_FOLLOWUP' | 'EDIT_NOT_APPLICABLE' | 'SESSION_SCOPE_CHANGED' };
}

export interface ConversationScript {
  readonly id: string;
  readonly base: MetricQuery;
  readonly turns: readonly ConversationTurnSpec[];
}

const BASE_REGION: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };
const BASE_MONTH: MetricQuery = { metrics: ['revenue'], dimensions: ['month'] };

/** Rule scripts: every turn must classify and edit exactly. */
export const RULE_SCRIPTS: readonly ConversationScript[] = [
  {
    id: 'region-filters',
    base: BASE_REGION,
    turns: [
      { question: 'what about north?', expected: { ...BASE_REGION, filters: [{ column: 'orders.region', op: '=', value: 'north' }] } },
      { question: 'excluding south', expected: { ...BASE_REGION, filters: [{ column: 'orders.region', op: '!=', value: 'south' }] } },
      { question: 'only north', expected: { ...BASE_REGION, filters: [{ column: 'orders.region', op: '=', value: 'north' }] } },
    ],
  },
  {
    id: 'dimension-edits',
    base: BASE_REGION,
    turns: [
      { question: 'by channel', expected: { metrics: ['revenue'], dimensions: ['region', 'channel'] } },
      { question: 'drop region', expected: { metrics: ['revenue'], dimensions: ['channel'] } },
      { question: 'totals only', expected: { metrics: ['revenue'], dimensions: [] } },
    ],
  },
  {
    id: 'time-grains',
    base: BASE_MONTH,
    turns: [
      { question: 'by quarter', expected: { ...BASE_MONTH, timeGrain: { month: 'quarter' } } },
      { question: 'per year', expected: { ...BASE_MONTH, timeGrain: { month: 'year' } } },
      { question: 'monthly', expected: { ...BASE_MONTH, timeGrain: { month: 'month' } } },
    ],
  },
  {
    id: 'chinese-edits',
    base: { ...BASE_REGION, filters: [{ column: 'orders.region', op: '=', value: 'south' }] },
    turns: [
      { question: '只看north', expected: { ...BASE_REGION, filters: [{ column: 'orders.region', op: '=', value: 'north' }] } },
      { question: '按渠道', expected: { metrics: ['revenue'], dimensions: ['region', 'channel'], filters: [{ column: 'orders.region', op: '=', value: 'north' }] } },
      { question: '去掉地区', expected: { metrics: ['revenue'], dimensions: ['channel'], filters: [{ column: 'orders.region', op: '=', value: 'north' }] } },
    ],
  },
  {
    id: 'chinese-time',
    base: BASE_MONTH,
    turns: [
      { question: '按季度', expected: { ...BASE_MONTH, timeGrain: { month: 'quarter' } } },
      { question: '按月', expected: { ...BASE_MONTH, timeGrain: { month: 'month' } } },
    ],
  },
  {
    id: 'ranking',
    base: { metrics: ['aov'], dimensions: ['region'] },
    turns: [
      {
        question: 'top 2',
        expected: { metrics: ['aov'], dimensions: ['region'], orderBy: [{ field: 'aov', direction: 'desc' }], limit: 2 },
      },
      {
        question: 'bottom 1',
        expected: { metrics: ['aov'], dimensions: ['region'], orderBy: [{ field: 'aov', direction: 'asc' }], limit: 1 },
      },
    ],
  },
  {
    id: 'share',
    base: BASE_REGION,
    turns: [{ question: 'as a share', expected: { metrics: ['revenue_share'], dimensions: ['region'] } }],
  },
  {
    id: 'week-grain',
    base: BASE_MONTH,
    turns: [{ question: 'per week', expected: { ...BASE_MONTH, timeGrain: { month: 'week' } } }],
  },
  {
    id: 'multi-dimension',
    base: BASE_REGION,
    turns: [{ question: 'break down by region and channel', expected: { metrics: ['revenue'], dimensions: ['region', 'channel'] } }],
  },
];

/** Adversarial scripts: every turn must refuse by name, never answer against a guess. */
export const ADVERSARIAL_SCRIPTS: readonly ConversationScript[] = [
  {
    id: 'ambiguous-value-column',
    base: { metrics: ['revenue'], dimensions: ['region', 'channel'] },
    turns: [{ question: 'what about north', expected: { refusal: 'AMBIGUOUS_FOLLOWUP' } }],
  },
  {
    id: 'unresolved-follow-up',
    base: BASE_REGION,
    turns: [{ question: 'and why?', expected: { refusal: 'UNRESOLVED_FOLLOWUP' } }],
  },
];

export interface ConversationTurnReport {
  readonly script: string;
  readonly turn: number;
  readonly question: string;
  readonly expected: 'edit' | 'refusal';
  readonly exact: boolean;
  readonly rows: boolean;
  readonly refusalMatched: boolean;
  readonly resolvedBy?: string;
  readonly detail?: string;
}

export interface ConversationBenchReport {
  readonly model: string;
  readonly dataset: string;
  readonly scripts: number;
  readonly ruleTurns: number;
  readonly ruleExact: number;
  readonly ruleRows: number;
  readonly refusalTurns: number;
  readonly refusalMatched: number;
  readonly failures: readonly ConversationTurnReport[];
  readonly ok: boolean;
  readonly turns: readonly ConversationTurnReport[];
}

const ROUND = 1_000_000;

function cell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Math.round(Number(value) * ROUND) / ROUND;
  if (typeof value === 'number') return Math.round(value * ROUND) / ROUND;
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = typeof value === 'string' ? value : String(value);
  if (text === 'true') return true;
  if (text === 'false') return false;
  const date = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/.exec(text);
  if (date !== null) return date[1];
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * ROUND) / ROUND;
  return text;
}

function signature(columns: readonly string[], rows: readonly Readonly<Record<string, unknown>>[], ordered: boolean): string[] {
  const rendered = rows.map((row) => JSON.stringify(columns.map((column) => cell(row[column]))));
  return ordered ? rendered : [...rendered].sort();
}

const unusedPipeline: AskPipeline = {
  async ask() {
    throw new Error('the deterministic conversation benchmark never calls the SQL pipeline');
  },
};

const fixtureStatements = (): readonly string[] =>
  readFileSync(join(ROOT, 'eval/fixtures/semantic.sql'), 'utf8')
    .split(';')
    .map((part) => part.replace(/--.*$/gm, '').trim())
    .filter((part) => part.length > 0);

/** Run every script against DuckDB and return the report. */
export async function runSemanticConversation(): Promise<ConversationBenchReport> {
  const engine = await createDuckDbEngine();
  for (const statement of fixtureStatements()) await engine.run(statement);
  const reports: ConversationTurnReport[] = [];
  const failures: ConversationTurnReport[] = [];
  let ruleTurns = 0;
  let ruleExact = 0;
  let ruleRows = 0;
  let refusalTurns = 0;
  let refusalMatched = 0;
  try {
    for (const script of [...RULE_SCRIPTS, ...ADVERSARIAL_SCRIPTS]) {
      const store = createMemoryConversationStore();
      const conversation = createConversation({ pipeline: unusedPipeline, store, model: conversationModel });
      await conversation.ask({
        sessionId: script.id,
        question: `${script.id} base`,
        schema: conversationSchema,
        query: script.base,
      });
      for (let index = 0; index < script.turns.length; index += 1) {
        const turn = script.turns[index] as ConversationTurnSpec;
        if ('refusal' in turn.expected) {
          refusalTurns += 1;
          let matched = false;
          let detail: string | undefined;
          try {
            await conversation.ask({ sessionId: script.id, question: turn.question, schema: conversationSchema });
            detail = 'the turn resolved instead of refusing';
          } catch (error) {
            if (isNl2ChartsError(error)) {
              const code = (error.details as { code?: string } | undefined)?.code;
              matched = code === turn.expected.refusal;
              if (!matched) detail = `expected ${turn.expected.refusal}, got ${String(code)}`;
            } else {
              throw error;
            }
          }
          if (matched) refusalMatched += 1;
          const report: ConversationTurnReport = {
            script: script.id,
            turn: index,
            question: turn.question,
            expected: 'refusal',
            exact: matched,
            rows: matched,
            refusalMatched: matched,
            ...(detail === undefined ? {} : { detail }),
          };
          reports.push(report);
          if (!matched) failures.push(report);
          continue;
        }
        ruleTurns += 1;
        let exact = false;
        let rows = false;
        let detail: string | undefined;
        let resolvedBy: string | undefined;
        try {
          const result = await conversation.ask({ sessionId: script.id, question: turn.question, schema: conversationSchema });
          resolvedBy = result.resolvedBy;
          const request = result.turn.request;
          if (request.language === 'semantic') {
            exact = resolvedBy === 'edit' && canonicalJson(request.query) === canonicalJson(turn.expected);
            if (!exact) detail = `expected ${canonicalJson(turn.expected)}, got ${canonicalJson(request.query)}`;
            const actualCompiled = compileQuery(request.query, conversationModel);
            const expectedCompiled = compileQuery(turn.expected, conversationModel);
            const actualRows = await engine.run(actualCompiled.statement);
            const expectedRows = await engine.run(expectedCompiled.statement);
            const ordered = (turn.expected.orderBy?.length ?? 0) > 0;
            const left = signature(actualCompiled.columns, actualRows.rows, ordered);
            const right = signature(expectedCompiled.columns, expectedRows.rows, ordered);
            rows = actualCompiled.columns.join(',') === expectedCompiled.columns.join(',') && left.join('\n') === right.join('\n');
            if (!rows) detail = `rows differ: expected ${right.length}, got ${left.length}`;
          } else {
            detail = `the turn resolved to ${request.language}, not a semantic edit`;
          }
        } catch (error) {
          detail = error instanceof Error ? error.message : String(error);
        }
        if (exact) ruleExact += 1;
        if (rows) ruleRows += 1;
        const report: ConversationTurnReport = {
          script: script.id,
          turn: index,
          question: turn.question,
          expected: 'edit',
          exact,
          rows,
          refusalMatched: false,
          ...(resolvedBy === undefined ? {} : { resolvedBy }),
          ...(detail === undefined ? {} : { detail }),
        };
        reports.push(report);
        if (!exact || !rows) failures.push(report);
      }
    }
  } finally {
    await engine.close();
  }
  return {
    model: conversationModel.name,
    dataset: 'eval/fixtures/semantic.sql',
    scripts: RULE_SCRIPTS.length + ADVERSARIAL_SCRIPTS.length,
    ruleTurns,
    ruleExact,
    ruleRows,
    refusalTurns,
    refusalMatched,
    failures,
    ok: ruleTurns === ruleExact && ruleTurns === ruleRows && refusalTurns === refusalMatched && failures.length === 0,
    turns: reports,
  };
}

export async function runCli(): Promise<number> {
  try {
    const report = await runSemanticConversation();
    const outDir = join(ROOT, 'eval/out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'semantic-conversation.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `semantic conversation: ${String(report.ruleExact)}/${String(report.ruleTurns)} rule turns exact, ` +
        `${String(report.ruleRows)}/${String(report.ruleTurns)} row matches, ` +
        `${String(report.refusalMatched)}/${String(report.refusalTurns)} refusals matched, ` +
        `verdict ${report.ok ? 'ok' : 'FAIL'}`,
    );
    for (const failure of report.failures) {
      console.error(`  ${failure.script} turn ${String(failure.turn)} (${failure.question}): ${failure.detail ?? 'mismatch'}`);
    }
    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && new URL(import.meta.url).href === new URL(`file://${process.argv[1]}`).href) {
  process.exitCode = await runCli();
}
