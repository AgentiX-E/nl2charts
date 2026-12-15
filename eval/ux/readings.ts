/**
 * The first reproducible usability reading of the product path.
 *
 * Twelve questions over one SQLite file, answered through the real host: `nl2charts mcp --db … --llm …
 * --model …` reading its schema from the database catalog and serving JSON-RPC over stdio. A
 * deterministic scripted model stands in for the endpoint so the reading is zero-cost and byte-stable;
 * this is a reading of protocol steps, not of model accuracy, and the artifact says so.
 *
 * Three counters are recorded per question:
 *
 * - `steps` — client-visible exchanges after the session handshake until a terminal answer. One is
 *   the normal cost; a second is a retry.
 * - `toolCalls` — `tools/call` requests. Equals `steps` here because every client action is a tool
 *   call, and kept separately so a future host that takes a non-tool step does not merge the two.
 * - `retries` — tool calls after the first for the same question. Zero on a first-try answer.
 *
 * `serverAttempts` and `providerCalls` sit beside them because a server-side SQL repair is invisible
 * to the client step count: one step can spend two provider calls. The shipped recipe budgets zero
 * repair turns (`SqlRecipe.repairs`), so this instrument opts in explicitly with `--max-repairs 3`
 * to exercise the repair path it measures. Failure probes record the paths
 * that do not end in an answer — a missing argument recovered by a retry, a refused write recovered by
 * a read, an unknown tool refused, and two deployments where `ask_question` is not advertised
 * (no model configured, and an empty catalog).
 *
 *   pnpm bench:ux:readings
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { main as cliMain } from '../../packages/cli/src/main.js';
import { runIfEntry } from '../graph/entry.js';
import type { GoldSpec } from './gold.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

/** The dataset the twelve questions are asked against. */
export const FIXTURE_SQL = `
create table regions (id integer primary key, name text not null);
create table orders (
  id integer primary key,
  region_id integer not null references regions(id),
  channel text not null,
  amount real not null,
  quantity integer not null,
  sold_on text not null
);
insert into regions (id, name) values
  (1, 'north'), (2, 'south'), (3, 'east'), (4, 'west');
insert into orders (id, region_id, channel, amount, quantity, sold_on) values
  (1, 1, 'web', 120.5, 2, '2026-01-04'),
  (2, 1, 'store', 80.0, 1, '2026-01-18'),
  (3, 2, 'web', 200.0, 3, '2026-02-02'),
  (4, 3, 'store', 50.25, 1, '2026-02-11'),
  (5, 4, 'web', 310.0, 4, '2026-03-05'),
  (6, 2, 'store', 90.0, 2, '2026-03-21');
`;

/**
 * The second fixture: a support-ticket database with a categorical `priority` column and two
 * assignees who each have three tickets. It carries follow-up questions (a later question whose
 * answer depends on the previous answer through the conversation) and one question that asks for a
 * numeric average of a non-numeric column, which a correct answer declines to compute.
 */
export const TICKET_FIXTURE_SQL = `
create table teams (id integer primary key, name text not null);
create table tickets (
  id integer primary key,
  team_id integer not null references teams(id),
  assignee text not null,
  priority text not null,
  hours real not null,
  opened_on text not null
);
insert into teams (id, name) values
  (1, 'billing'), (2, 'platform'), (3, 'support');
insert into tickets (id, team_id, assignee, priority, hours, opened_on) values
  (1, 1, 'ada', 'high', 4.0, '2026-04-02'),
  (2, 1, 'bob', 'low', 2.5, '2026-04-03'),
  (3, 2, 'ada', 'high', 6.0, '2026-04-05'),
  (4, 2, 'ada', 'low', 1.5, '2026-04-06'),
  (5, 3, 'bob', 'medium', 3.0, '2026-04-07'),
  (6, 3, 'cara', 'high', 5.5, '2026-04-08'),
  (7, 1, 'cara', 'low', 2.0, '2026-04-09'),
  (8, 2, 'bob', 'high', 7.0, '2026-04-10');
`;

/** Which fixture a reading runs against. */
export type UxDataset = 'ux-orders' | 'ux-tickets';

/** Session-level setup every client pays once: initialize and tools/list. */
export const HANDSHAKE_STEPS = 2;

/**
 * The repair budget the usability instruments opt into.
 *
 * The shipped recipe sets `SqlRecipe.repairs` to 0, so a default host reports a refused statement
 * instead of re-asking the model. These readings exist to measure the protocol including the
 * server-side repair path (`sql-repair`, `repair-exhausted`), and the CLI exposes the override as
 * `--max-repairs 3` — the same flag a deployment would pass to allow repair turns.
 */
export const UX_REPAIR_BUDGET = 3;

export type Outcome = 'ok' | 'recovered' | 'failed' | 'unavailable';

/** One scripted reply: a statement, or a provider failure. */
export interface ScriptedReply {
  readonly sql?: string;
  readonly fail?: string;
}

/** One question and the sequence of replies its endpoint produces. The last reply repeats. */
export interface QuestionSpec {
  readonly id: string;
  readonly question: string;
  readonly script: readonly ScriptedReply[];
  /** Fixed gold value the live reading judges the agent's answer against. */
  readonly gold: GoldSpec;
  /**
   * The id of an earlier question whose question and answer are handed to the agent as
   * conversation context before this one. A follow-up without that context is a different question.
   */
  readonly followUpOf?: string;
}

const sql = (statement: string): ScriptedReply => ({ sql: statement });

/**
 * Twelve questions: nine first-try answers, three answers the server repairs after a failed
 * statement, one recovered after a provider error, and one whose repair budget is exhausted.
 */
export const QUESTIONS: readonly QuestionSpec[] = [
  {
    id: 'q01-count-orders',
    question: 'How many orders are there?',
    script: [sql('SELECT COUNT(*) AS orders FROM orders')],
    gold: { kind: 'numbers', values: [6] },
  },
  {
    id: 'q02-revenue-by-region',
    question: 'What is the total amount by region?',
    gold: {
      kind: 'pairs',
      pairs: [
        { label: 'east', value: 50.25 },
        { label: 'north', value: 200.5 },
        { label: 'south', value: 290 },
        { label: 'west', value: 310 },
      ],
    },
    script: [
      sql(
        "SELECT r.name AS region, SUM(o.amount) AS total FROM orders o JOIN regions r ON r.id = o.region_id GROUP BY r.name ORDER BY total DESC",
      ),
    ],
  },
  {
    id: 'q03-average-by-channel',
    question: 'Show the average order amount per channel.',
    gold: {
      kind: 'pairs',
      tolerance: 0.05,
      pairs: [
        { label: 'store', value: 73.42 },
        { label: 'web', value: 210.17 },
      ],
    },
    script: [sql('SELECT channel, AVG(amount) AS average_amount FROM orders GROUP BY channel ORDER BY channel')],
  },
  {
    id: 'q04-top-region',
    question: 'Which region has the highest total amount?',
    gold: { kind: 'labels', labels: ['west'] },
    script: [
      sql(
        "SELECT r.name AS region, SUM(o.amount) AS total FROM orders o JOIN regions r ON r.id = o.region_id GROUP BY r.name ORDER BY total DESC LIMIT 1",
      ),
    ],
  },
  {
    id: 'q05-web-orders',
    question: 'How many orders came through the web channel?',
    gold: { kind: 'numbers', values: [3] },
    script: [
      sql("SELECT COUNT(*) AS orders FROM order WHERE channel = 'web'"),
      sql("SELECT COUNT(*) AS orders FROM orders WHERE channel = 'web'"),
    ],
  },
  {
    id: 'q06-distinct-channels',
    question: 'List the distinct channels.',
    gold: { kind: 'labels', labels: ['web', 'store'] },
    script: [sql('SELECT DISTINCT channel FROM orders ORDER BY channel')],
  },
  {
    id: 'q07-north-quantity',
    question: 'What is the total quantity sold in the north region?',
    gold: { kind: 'numbers', values: [3] },
    script: [
      sql(
        "SELECT SUM(o.qty) AS quantity FROM orders o JOIN regions r ON r.id = o.region_id WHERE r.name = 'north'",
      ),
      sql(
        "SELECT SUM(o.quantity) AS quantity FROM orders o JOIN regions r ON r.id = o.region_id WHERE r.name = 'north'",
      ),
    ],
  },
  {
    id: 'q08-largest-amount',
    question: 'What is the largest order amount?',
    script: [sql('SELECT MAX(amount) AS largest FROM orders')],
    gold: { kind: 'numbers', values: [310] },
  },
  {
    id: 'q09-count-regions',
    question: 'How many regions are there?',
    script: [sql('SELECT COUNT( FROM regions'), sql('SELECT COUNT(*) AS regions FROM regions')],
    gold: { kind: 'numbers', values: [4] },
  },
  {
    id: 'q10-monthly-revenue',
    question: 'Show the monthly revenue.',
    gold: { kind: 'numbers', values: [200.5, 250.25, 400] },
    script: [
      sql(
        'SELECT substr(sold_on, 1, 7) AS month, SUM(amount) AS revenue FROM orders GROUP BY substr(sold_on, 1, 7) ORDER BY month',
      ),
    ],
  },
  {
    id: 'q11-store-total',
    question: 'What is the total amount for the store channel?',
    script: [{ fail: 'scripted endpoint unavailable' }, sql("SELECT SUM(amount) AS total FROM orders WHERE channel = 'store'")],
    gold: { kind: 'numbers', values: [220.25] },
  },
  {
    id: 'q12-unanswerable',
    question: 'What is the total tax on each order?',
    script: [sql('SELECT id, tax FROM orders')],
    gold: { kind: 'refusal', column: 'tax' },
  },
];

/**
 * Nine questions on the ticket fixture: five first-turn questions, two follow-up pairs (each
 * second question refers back to the previous answer), and one question that asks for an average
 * of the categorical `priority` column and can only be answered by declining.
 */
export const TICKET_QUESTIONS: readonly QuestionSpec[] = [
  {
    id: 't01-count-tickets',
    question: 'How many tickets are there?',
    script: [sql('SELECT COUNT(*) AS tickets FROM tickets')],
    gold: { kind: 'numbers', values: [8] },
  },
  {
    id: 't02-hours-by-team',
    question: 'What is the total hours by team?',
    script: [
      sql(
        'SELECT t.name AS team, SUM(k.hours) AS total FROM tickets k JOIN teams t ON t.id = k.team_id GROUP BY t.name ORDER BY t.name',
      ),
    ],
    gold: {
      kind: 'pairs',
      pairs: [
        { label: 'billing', value: 8.5 },
        { label: 'platform', value: 14.5 },
        { label: 'support', value: 8.5 },
      ],
    },
  },
  {
    id: 't03-top-assignee',
    question: 'Which assignee logged the most hours?',
    script: [sql('SELECT assignee, SUM(hours) AS total FROM tickets GROUP BY assignee ORDER BY total DESC LIMIT 1')],
    gold: { kind: 'labels', labels: ['bob'] },
  },
  {
    id: 't04-average-hours-by-priority',
    question: 'Show the average hours per priority.',
    script: [sql('SELECT priority, AVG(hours) AS average_hours FROM tickets GROUP BY priority ORDER BY priority')],
    gold: {
      kind: 'pairs',
      tolerance: 0.05,
      pairs: [
        { label: 'high', value: 5.625 },
        { label: 'low', value: 2.0 },
        { label: 'medium', value: 3.0 },
      ],
    },
  },
  {
    id: 't05-ada-tickets',
    question: 'How many tickets are assigned to ada?',
    script: [sql("SELECT COUNT(*) AS tickets FROM tickets WHERE assignee = 'ada'")],
    gold: { kind: 'numbers', values: [3] },
  },
  {
    id: 't06-ada-high-priority',
    question: 'How many of those are high priority?',
    script: [sql("SELECT COUNT(*) AS tickets FROM tickets WHERE assignee = 'ada' AND priority = 'high'")],
    gold: { kind: 'numbers', values: [2] },
    followUpOf: 't05-ada-tickets',
  },
  {
    id: 't07-bob-tickets',
    question: 'How many tickets are assigned to bob?',
    script: [sql("SELECT COUNT(*) AS tickets FROM tickets WHERE assignee = 'bob'")],
    gold: { kind: 'numbers', values: [3] },
  },
  {
    id: 't08-bob-low-priority',
    question: 'How many of those are low priority?',
    script: [sql("SELECT COUNT(*) AS tickets FROM tickets WHERE assignee = 'bob' AND priority = 'low'")],
    gold: { kind: 'numbers', values: [1] },
    followUpOf: 't07-bob-tickets',
  },
  {
    id: 't09-average-priority',
    question: 'What is the average priority?',
    script: [sql('SELECT AVG(priority) AS average_priority FROM tickets')],
    gold: { kind: 'refusal', column: 'priority' },
  },
];

/** How one question ended, and what the client and the server spent to get there. */
export interface QuestionRecord {
  readonly id: string;
  readonly question: string;
  readonly outcome: Outcome;
  readonly failurePath: 'none' | 'sql-repair' | 'provider-error-retried' | 'repair-exhausted';
  readonly steps: number;
  readonly toolCalls: number;
  readonly retries: number;
  readonly serverAttempts: number;
  readonly serverRepairs: number;
  readonly providerCalls: number;
  readonly rowCount: number | null;
  readonly schemaSource?: string;
  readonly error?: string;
}

/** One non-question path, recorded so failures are part of the reading rather than its footnotes. */
export interface ProbeRecord {
  readonly id: string;
  readonly outcome: Outcome;
  readonly steps: number;
  readonly toolCalls: number;
  readonly retries: number;
  readonly detail: string;
}

/** What one run of the instrument found. */
export interface UxReading {
  readonly dataset: 'ux-orders';
  readonly model: 'ux-scripted';
  readonly offline: true;
  readonly handshakeSteps: number;
  readonly toolCount: number;
  readonly tools: readonly string[];
  readonly questions: readonly QuestionRecord[];
  readonly probes: readonly ProbeRecord[];
  readonly summary: {
    readonly questions: number;
    readonly ok: number;
    readonly recovered: number;
    readonly failed: number;
    readonly totalSteps: number;
    readonly medianSteps: number;
    readonly maxSteps: number;
    readonly totalToolCalls: number;
    readonly totalRetries: number;
    readonly totalServerRepairs: number;
    readonly totalProviderCalls: number;
    readonly failurePathsSeen: readonly string[];
  };
}

/** One tool as `tools/list` advertises it. */
export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/** A parsed JSON-RPC response, as the host's stdout carries it. */
export interface RpcResponse {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

/** A model the host can be opened with: the name it was told, the key the host accepts, and the provider. */
export interface HostModel {
  readonly modelName: string;
  readonly apiKey: string;
  readonly provider: LlmProvider;
}

/** A deterministic model: one script at a time, consuming replies in order and repeating the last. */
export class ScriptedModel implements HostModel {
  readonly modelName = 'ux-scripted';
  readonly apiKey = 'offline-scripted';
  private script: readonly ScriptedReply[] = [];
  private next = 0;
  private calls = 0;

  set(script: readonly ScriptedReply[]): void {
    this.script = script;
    this.next = 0;
    this.calls = 0;
  }

  callCount(): number {
    return this.calls;
  }

  readonly provider: LlmProvider = {
    id: 'ux-scripted',
    model: 'ux-scripted',
    complete: async () => {
      this.calls += 1;
      const reply = this.script[Math.min(this.next, this.script.length - 1)] as ScriptedReply;
      this.next += 1;
      if (reply.fail !== undefined) throw new Error(reply.fail);
      return { text: reply.sql ?? '', model: 'ux-scripted' };
    },
  };
}

/** One live CLI host, reachable by JSON-RPC requests. */
export class HostSession {
  private readonly stdin = new PassThrough();
  private readonly waiters = new Map<string, (response: RpcResponse) => void>();
  private buffer = '';
  private nextId = 1;
  readonly stderr: string[] = [];
  private done: Promise<number> = Promise.resolve(0);

  private constructor() {}

  static open(dbPath: string, model: HostModel | undefined, maxRepairs: number = UX_REPAIR_BUDGET): HostSession {
    const session = new HostSession();
    const argv = [
      'mcp',
      '--db',
      dbPath,
      ...(model === undefined
        ? []
        : ['--llm', 'http://ux.instrument/v1', '--model', model.modelName, '--max-repairs', String(maxRepairs)]),
    ];
    session.done = cliMain(argv, {
      input: session.stdin,
      stdout: (chunk) => {
        session.receive(chunk);
      },
      stderr: (chunk) => {
        session.stderr.push(chunk);
      },
      env: model === undefined ? {} : { NL2CHARTS_API_KEY: model.apiKey },
      ...(model === undefined ? {} : { provider: () => model.provider }),
    });
    return session;
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      const response = JSON.parse(line) as RpcResponse;
      const key = String(response.id);
      const waiter = this.waiters.get(key) as (response: RpcResponse) => void;
      this.waiters.delete(key);
      waiter(response);
      newline = this.buffer.indexOf('\n');
    }
  }

  async request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = this.nextId;
    this.nextId += 1;
    const answered = new Promise<RpcResponse>((resolve) => {
      this.waiters.set(String(id), resolve);
    });
    this.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return answered;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<RpcResponse> {
    return this.request('tools/call', { name, arguments: args });
  }

  async initialize(): Promise<RpcResponse> {
    return this.request('initialize', {});
  }

  async listToolSchemas(): Promise<readonly ToolSchema[]> {
    const response = await this.request('tools/list');
    const result = response.result as { tools: readonly ToolSchema[] };
    return result.tools;
  }

  async listTools(): Promise<readonly string[]> {
    return (await this.listToolSchemas()).map((tool) => tool.name);
  }

  async close(): Promise<number> {
    this.stdin.end();
    return this.done;
  }
}

function payloadOf(response: RpcResponse): Record<string, unknown> {
  const result = response.result as { content: readonly { text: string }[] };
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

function attemptsOf(data: unknown): number {
  return data === null || typeof data !== 'object' ? 0 : ((data as { attempts?: number }).attempts as number);
}

function failurePathOf(outcome: Outcome, serverRepairs: number): QuestionRecord['failurePath'] {
  if (outcome === 'failed') return 'repair-exhausted';
  if (outcome === 'recovered') return 'provider-error-retried';
  return serverRepairs > 0 ? 'sql-repair' : 'none';
}

async function askOne(session: HostSession, model: ScriptedModel, spec: QuestionSpec): Promise<QuestionRecord> {
  model.set(spec.script);
  let toolCalls = 0;
  let retries = 0;
  let serverAttempts = 0;
  let error: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    toolCalls += 1;
    if (attempt > 1) retries += 1;
    const response = await session.callTool('ask_question', { question: spec.question });
    if (response.error !== undefined) {
      error = response.error.message;
      serverAttempts = attemptsOf(response.error.data);
      continue;
    }
    const payload = payloadOf(response);
    serverAttempts = payload.attempts as number;
    const serverRepairs = Math.max(0, serverAttempts - 1);
    const outcome: Outcome = attempt === 1 ? 'ok' : 'recovered';
    return {
      id: spec.id,
      question: spec.question,
      outcome,
      failurePath: failurePathOf(outcome, serverRepairs),
      steps: toolCalls,
      toolCalls,
      retries,
      serverAttempts,
      serverRepairs,
      providerCalls: model.callCount(),
      rowCount: payload.rowCount as number,
      schemaSource: payload.schemaSource as string,
    };
  }
  const serverRepairs = Math.max(0, serverAttempts - 1);
  return {
    id: spec.id,
    question: spec.question,
    outcome: 'failed',
    failurePath: failurePathOf('failed', serverRepairs),
    steps: toolCalls,
    toolCalls,
    retries,
    serverAttempts,
    serverRepairs,
    providerCalls: model.callCount(),
    rowCount: null,
    error: error as string,
  };
}

/**
 * Run the five deterministic failure-path probes on scripted hosts.
 *
 * They are the protocol's failure paths rather than the model's: a missing argument, a refused
 * write, an unknown tool, and two deployments where `ask_question` is not advertised. Running
 * them on a scripted host keeps the reading reproducible and costs no provider call.
 */
export async function runFailureProbes(
  dbPath: string,
  emptyPath: string,
  sample: QuestionSpec = QUESTIONS[0]!,
): Promise<readonly ProbeRecord[]> {
  const probes: ProbeRecord[] = [];
  const model = new ScriptedModel();
  const session = HostSession.open(dbPath, model);
  try {
    // A missing argument is refused, then recovered by re-sending the question.
    model.set(sample.script);
    const missing = await session.callTool('ask_question', {});
    assert.ok(missing.error, 'ask_question accepted a call without a question');
    const corrected = await session.callTool('ask_question', { question: sample.question });
    assert.equal(corrected.error, undefined);
    probes.push({
      id: 'probe-missing-question',
      outcome: 'recovered',
      steps: 2,
      toolCalls: 2,
      retries: 1,
      detail: missing.error.message,
    });

    // A write is refused by the runner, then a read succeeds in the same session.
    const write = await session.callTool('run_sql', { sql: 'DELETE FROM orders' });
    assert.ok(write.error, 'run_sql accepted a write');
    // The read probe asks a table-free statement so it works on every fixture, not only orders.
    const read = await session.callTool('run_sql', { sql: 'SELECT 1 AS n' });
    assert.equal(read.error, undefined);
    probes.push({
      id: 'probe-refused-write',
      outcome: 'recovered',
      steps: 2,
      toolCalls: 2,
      retries: 1,
      detail: write.error.message,
    });

    // An unknown tool is refused and not retried.
    const unknown = await session.callTool('create_chart', {});
    assert.ok(unknown.error, 'server accepted an unknown tool');
    probes.push({
      id: 'probe-unknown-tool',
      outcome: 'failed',
      steps: 1,
      toolCalls: 1,
      retries: 0,
      detail: unknown.error.message,
    });
  } finally {
    await session.close();
  }

  // No model configured: the server advertises six tools and does not list ask_question.
  const noModel = HostSession.open(dbPath, undefined);
  try {
    await noModel.initialize();
    const listed = await noModel.listTools();
    assert.equal(listed.includes('ask_question'), false, 'ask_question was listed without a model');
    probes.push({
      id: 'probe-no-model',
      outcome: 'unavailable',
      steps: HANDSHAKE_STEPS,
      toolCalls: 0,
      retries: 0,
      detail: `${String(listed.length)} tools; ask_question not listed`,
    });
  } finally {
    await noModel.close();
  }

  // An empty catalog: the host warns on stderr and advertises six tools.
  const emptyModel = new ScriptedModel();
  const empty = HostSession.open(emptyPath, emptyModel);
  let emptyStderr = '';
  try {
    await empty.initialize();
    const listed = await empty.listTools();
    assert.equal(listed.includes('ask_question'), false, 'ask_question was listed for an empty catalog');
    emptyStderr = empty.stderr.join('');
    probes.push({
      id: 'probe-empty-catalog',
      outcome: 'unavailable',
      steps: HANDSHAKE_STEPS,
      toolCalls: 0,
      retries: 0,
      detail: emptyStderr.trim(),
    });
  } finally {
    await empty.close();
  }

  return probes;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] as number;
  return ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/** A temporary SQLite fixture for the named dataset, plus an empty database for the unavailable probe. */
export function makeFixture(dataset: UxDataset = 'ux-orders'): {
  readonly directory: string;
  readonly dbPath: string;
  readonly emptyPath: string;
} {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-ux-'));
  const dbPath = join(directory, dataset === 'ux-tickets' ? 'tickets.sqlite' : 'orders.sqlite');
  const emptyPath = join(directory, 'empty.sqlite');
  const seed = new DatabaseSync(dbPath);
  seed.exec(dataset === 'ux-tickets' ? TICKET_FIXTURE_SQL : FIXTURE_SQL);
  seed.close();
  const emptySeed = new DatabaseSync(emptyPath);
  emptySeed.close();
  return { directory, dbPath, emptyPath };
}

/** Run the twelve questions, the four failure probes, and the two unavailable-deployment probes. */
export async function runReading(): Promise<UxReading> {
  const { directory, dbPath, emptyPath } = makeFixture();

  const model = new ScriptedModel();
  const session = HostSession.open(dbPath, model);
  let tools: readonly string[] = [];
  const questions: QuestionRecord[] = [];
  try {
    await session.initialize();
    tools = await session.listTools();

    for (const spec of QUESTIONS) questions.push(await askOne(session, model, spec));
  } finally {
    await session.close();
  }

  const probes = await runFailureProbes(dbPath, emptyPath);

  rmSync(directory, { recursive: true, force: true });

  const stepCounts = questions.map((record) => record.steps);
  const failurePathsSeen = [
    ...new Set(questions.filter((record) => record.failurePath !== 'none').map((record) => record.failurePath)),
    ...probes.filter((probe) => probe.outcome !== 'ok').map((probe) => probe.id),
  ];
  return {
    dataset: 'ux-orders',
    model: 'ux-scripted',
    offline: true,
    handshakeSteps: HANDSHAKE_STEPS,
    toolCount: tools.length,
    tools,
    questions,
    probes,
    summary: {
      questions: questions.length,
      ok: questions.filter((record) => record.outcome === 'ok').length,
      recovered: questions.filter((record) => record.outcome === 'recovered').length,
      failed: questions.filter((record) => record.outcome === 'failed').length,
      totalSteps: stepCounts.reduce((sum, value) => sum + value, 0),
      medianSteps: median(stepCounts),
      maxSteps: Math.max(...stepCounts),
      totalToolCalls: questions.reduce((sum, record) => sum + record.toolCalls, 0),
      totalRetries: questions.reduce((sum, record) => sum + record.retries, 0),
      totalServerRepairs: questions.reduce((sum, record) => sum + record.serverRepairs, 0),
      totalProviderCalls: questions.reduce((sum, record) => sum + record.providerCalls, 0),
      failurePathsSeen,
    },
  };
}

/** The human-readable lines `main` prints after a reading. */
export function describeReading(reading: UxReading): readonly string[] {
  const summary = reading.summary;
  const lines = [
    `${reading.dataset}: ${String(summary.questions)} questions, offline scripted model (${reading.model})`,
    `handshake ${String(reading.handshakeSteps)} steps, tools ${String(reading.toolCount)}`,
    `questions: ok ${String(summary.ok)}, recovered ${String(summary.recovered)}, failed ${String(summary.failed)}`,
    `steps total ${String(summary.totalSteps)}, median ${String(summary.medianSteps)}, max ${String(summary.maxSteps)}; ` +
      `tool calls ${String(summary.totalToolCalls)}, retries ${String(summary.totalRetries)}; ` +
      `server repairs ${String(summary.totalServerRepairs)}, provider calls ${String(summary.totalProviderCalls)}`,
  ];
  for (const probe of reading.probes) {
    lines.push(`  ${probe.id}: ${probe.outcome} steps=${String(probe.steps)} toolCalls=${String(probe.toolCalls)} retries=${String(probe.retries)} (${probe.detail})`);
  }
  return lines;
}

export interface Options {
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): Options {
  const index = argv.indexOf('--out');
  const out = index >= 0 && argv[index + 1] !== undefined ? (argv[index + 1] as string) : join(ROOT, 'eval/out/ux-readings.json');
  return { out };
}

export interface MainDeps {
  readonly log?: (line: string) => void;
  readonly reading?: () => Promise<UxReading>;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: MainDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const reading = await (deps.reading ?? runReading)();
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(reading, null, 2)}\n`);
  for (const line of describeReading(reading)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
