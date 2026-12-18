/**
 * The second usability reading: a live model driving the MCP host.
 *
 * The first reading (`eval/ux/readings.ts`) scripts the SQL model and asks twelve questions through
 * a fixed client script, so its counters describe the protocol's cost rather than a model's. This
 * instrument keeps the same twelve questions and the same SQLite fixture, and hands the tool surface
 * to a real model: the server's `tools/list` schemas are put in the agent's prompt, the agent replies
 * one JSON object per turn (`{"tool": "...", "arguments": {...}}` or `{"answer": "..."}`), and the
 * host executes the calls over the same JSON-RPC stdio transport.
 *
 * Counters keep the first reading's definitions so the two numbers are comparable:
 *
 * - `steps` — client-visible tool exchanges, equal to `toolCalls`.
 * - `toolCalls` — `tools/call` requests the agent made.
 * - `retries` — tool calls after the first for the same question.
 *
 * `agentTurns` counts the model calls the agent spent, and `providerCalls` counts every provider
 * call the question cost, including the host's own generation and repair calls inside `ask_question`.
 * Token columns are the sum of both providers' reported usage. The five failure-path probes are
 * deterministic protocol probes from the first reading and cost no provider call.
 *
 * Each question also carries a fixed gold value and a deterministic verdict (`correct`, `incorrect`
 * or `unanswered`) judged from the answer text by `eval/ux/gold.ts`. The outcome columns say whether
 * an answer arrived; the verdict columns say whether it was right, and the summary keeps the two
 * apart so `ok 12` can never be read as `12/12`.
 *
 *   pnpm bench:ux:live
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LlmMessage, LlmProvider, LlmResponse } from '@agentix-e/nl2charts-ai';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import { runIfEntry } from '../graph/entry.js';
import { judgeAnswer } from './gold.js';
import type { AnswerVerdict } from './gold.js';
import { HostSession, QUESTIONS, TICKET_QUESTIONS, makeFixture, median, runFailureProbes } from './readings.js';
import type { HostModel, Outcome, ProbeRecord, QuestionSpec, ToolSchema, UxDataset } from './readings.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_MODEL = 'deepseek-chat';
export const DEFAULT_MAX_TURNS = 6;
export const HANDSHAKE_STEPS = 2;
export const KEY_ENV = ['NL2CHARTS_API_KEY', 'DEEPSEEK_API_KEY', 'ZHIPU_API_KEY'] as const;

/** How much of one tool result the agent is shown. */
const MAX_TOOL_OUTPUT = 2000;

/** What one live agent decided on a turn. */
export type AgentAction =
  | { readonly kind: 'tool'; readonly tool: string; readonly arguments: Record<string, unknown> }
  | { readonly kind: 'answer'; readonly answer: string }
  | { readonly kind: 'invalid' };

export type LiveFailurePath =
  | 'none'
  | 'tool-error-retried'
  | 'invalid-reply-retried'
  | 'step-limit'
  | 'provider-error';

export interface LiveQuestionRecord {
  readonly id: string;
  readonly question: string;
  readonly outcome: Outcome;
  readonly failurePath: LiveFailurePath;
  readonly steps: number;
  readonly toolCalls: number;
  readonly retries: number;
  /** Wall-clock milliseconds from the first agent turn to the question's terminal record. */
  readonly latencyMs: number;
  readonly agentTurns: number;
  readonly providerCalls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly toolsUsed: readonly string[];
  /** The last statement `ask_question` returned, so a wrong answer can be audited against its SQL. */
  readonly sql?: string;
  readonly answer: string | null;
  readonly verdict: AnswerVerdict;
  readonly followUpOf?: string;
  readonly error?: string;
}

export interface LiveReading {
  readonly dataset: UxDataset;
  readonly instrument: 'ux-live';
  readonly model: string;
  readonly baseUrl: string;
  readonly handshakeSteps: number;
  readonly toolCount: number;
  readonly tools: readonly string[];
  readonly questions: readonly LiveQuestionRecord[];
  readonly probes: readonly ProbeRecord[];
  readonly summary: {
    readonly questions: number;
    readonly ok: number;
    readonly recovered: number;
    readonly failed: number;
    readonly correct: number;
    readonly incorrect: number;
    readonly unanswered: number;
    readonly accuracyPercent: number;
    readonly totalSteps: number;
    readonly medianSteps: number;
    readonly maxSteps: number;
    readonly totalToolCalls: number;
    readonly totalRetries: number;
    readonly totalLatencyMs: number;
    readonly medianLatencyMs: number;
    readonly maxLatencyMs: number;
    readonly totalAgentTurns: number;
    readonly totalProviderCalls: number;
    readonly totalPromptTokens: number;
    readonly totalCompletionTokens: number;
    readonly totalCachedPromptTokens: number;
    readonly failurePathsSeen: readonly string[];
  };
}

export interface LiveConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly maxTurns?: number;
  /** Which fixture to ask against; absent keeps the original twelve-question orders fixture. */
  readonly dataset?: UxDataset;
  /** A fetch implementation, injected so a test can be the endpoint. */
  readonly fetchImpl?: typeof fetch;
}

export interface LiveDeps {
  readonly agent?: LlmProvider;
  readonly host?: HostModel;
}

interface Meter {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
}

/** Wrap a provider so every call and its reported usage land in one counter. */
function metered(provider: LlmProvider, meter: Meter): LlmProvider {
  return {
    id: provider.id,
    model: provider.model,
    complete: async (request, options) => {
      meter.calls += 1;
      const response = await provider.complete(request, options);
      const usage = response.usage;
      if (usage !== undefined) {
        meter.promptTokens += usage.promptTokens;
        meter.completionTokens += usage.completionTokens;
        meter.cachedPromptTokens += usage.cachedPromptTokens ?? 0;
      }
      return response;
    },
  };
}

/** The HTTP provider a live reading uses: same endpoint shape as the product, with a wider deadline. */
export function liveProvider(config: LiveConfig): LlmProvider {
  return createHttpProvider({
    baseUrl: config.baseUrl,
    model: config.model,
    apiKey: config.apiKey,
    timeoutMs: 120_000,
    retries: 2,
    ...(config.fetchImpl === undefined ? {} : { fetchImpl: config.fetchImpl }),
  });
}

/** The instructions that put the server's own tool schemas in front of the agent. */
export function agentPrompt(tools: readonly ToolSchema[]): string {
  const listed = tools
    .map((tool) => `- ${tool.name}: ${tool.description} arguments: ${JSON.stringify(tool.inputSchema)}`)
    .join('\n');
  return [
    'You answer questions about a database through the tools listed below.',
    'On every turn reply with exactly one JSON object and nothing else.',
    'To call a tool reply {"tool":"<name>","arguments":{...}}.',
    'When you can answer, reply {"answer":"<short answer>"}.',
    'Prefer ask_question for a natural-language question; use run_sql only for a statement you already know.',
    'Tools:',
    listed,
  ].join('\n');
}

/** Parse one assistant turn: a fenced or bare JSON object naming a tool or an answer. */
export function parseAction(text: string): AgentAction {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { kind: 'invalid' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid' };
  const record = parsed as Record<string, unknown>;
  if (typeof record.answer === 'string') return { kind: 'answer', answer: record.answer };
  if (typeof record.tool === 'string') {
    const args = record.arguments;
    if (args === undefined) return { kind: 'tool', tool: record.tool, arguments: {} };
    if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
      return { kind: 'tool', tool: record.tool, arguments: args as Record<string, unknown> };
    }
    return { kind: 'invalid' };
  }
  return { kind: 'invalid' };
}

function textOf(response: { result?: unknown }): string {
  const result = response.result as { content: readonly { text: string }[] };
  return result.content[0]!.text;
}

/**
 * The conversation messages a follow-up question inherits: the earlier question and the answer the
 * agent gave it. A follow-up that names a question which did not run is a broken fixture, not a
 * question the agent should answer without context.
 */
export function historyFor(spec: QuestionSpec, previous: readonly LiveQuestionRecord[]): LlmMessage[] {
  if (spec.followUpOf === undefined) return [];
  const prior = previous.find((record) => record.id === spec.followUpOf);
  if (prior === undefined) throw new Error(`follow-up ${spec.id} names ${spec.followUpOf}, which did not run before it`);
  return [
    { role: 'user', content: prior.question },
    { role: 'assistant', content: JSON.stringify({ answer: prior.answer ?? '' }) },
  ];
}

/**
 * The statement inside one `ask_question` payload, or `undefined` when the text is not a payload.
 *
 * Kept as a pure function so the reading can record the SQL behind an answer without a try/catch
 * buried in the turn loop: a live reading that answers "the average priority is 0" has to be
 * auditable against the statement that produced the 0.
 */
export function payloadSql(text: string): string | undefined {
  try {
    const payload = JSON.parse(text) as { sql?: unknown };
    return typeof payload.sql === 'string' ? payload.sql : undefined;
  } catch {
    return undefined;
  }
}

async function askWithAgent(
  session: HostSession,
  agent: LlmProvider,
  tools: readonly ToolSchema[],
  spec: QuestionSpec,
  maxTurns: number,
  meter: Meter,
  history: readonly LlmMessage[] = [],
): Promise<LiveQuestionRecord> {
  const startedAt = performance.now();
  const before = {
    calls: meter.calls,
    promptTokens: meter.promptTokens,
    completionTokens: meter.completionTokens,
    cachedPromptTokens: meter.cachedPromptTokens,
  };
  const messages: LlmMessage[] = [
    { role: 'system', content: agentPrompt(tools) },
    ...history,
    { role: 'user', content: spec.question },
  ];
  const toolsUsed: string[] = [];
  let lastSql: string | undefined;
  let toolCalls = 0;
  let agentTurns = 0;
  let invalidSeen = false;
  let toolErrorSeen = false;
  let providerFailed = false;
  let error: string | undefined;
  let answer: string | null = null;
  while (agentTurns < maxTurns && answer === null) {
    agentTurns += 1;
    let reply: LlmResponse;
    try {
      reply = await agent.complete({ messages, temperature: 0 });
    } catch (caught) {
      providerFailed = true;
      error = caught instanceof Error ? caught.message : String(caught);
      break;
    }
    messages.push({ role: 'assistant', content: reply.text });
    const action = parseAction(reply.text);
    if (action.kind === 'answer') {
      answer = action.answer;
      break;
    }
    if (action.kind === 'invalid') {
      invalidSeen = true;
      messages.push({ role: 'user', content: 'Reply with one JSON object only.' });
      continue;
    }
    toolCalls += 1;
    toolsUsed.push(action.tool);
    const response = await session.callTool(action.tool, action.arguments);
    if (response.error !== undefined) {
      toolErrorSeen = true;
      error = response.error.message;
      messages.push({ role: 'user', content: `Tool error: ${response.error.message}. Correct the call.` });
    } else {
      error = undefined;
      const output = textOf(response);
      // A successful ask_question payload always carries `sql`; the pure parser returns undefined
      // only for text that is not one, which the tool does not return on the success branch.
      if (action.tool === 'ask_question') lastSql = payloadSql(output);
      messages.push({
        role: 'user',
        content: `Tool ${action.tool} returned: ${output.slice(0, MAX_TOOL_OUTPUT)}`,
      });
    }
  }
  const outcome: Outcome = answer !== null ? (toolErrorSeen || invalidSeen ? 'recovered' : 'ok') : 'failed';
  const verdict: AnswerVerdict = judgeAnswer(answer, spec.gold);
  const failurePath: LiveFailurePath =
    outcome === 'ok'
      ? 'none'
      : outcome === 'recovered'
        ? invalidSeen
          ? 'invalid-reply-retried'
          : 'tool-error-retried'
        : providerFailed
          ? 'provider-error'
          : 'step-limit';
  return {
    id: spec.id,
    question: spec.question,
    outcome,
    failurePath,
    steps: toolCalls,
    toolCalls,
    retries: Math.max(0, toolCalls - 1),
    latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
    agentTurns,
    providerCalls: meter.calls - before.calls,
    promptTokens: meter.promptTokens - before.promptTokens,
    completionTokens: meter.completionTokens - before.completionTokens,
    cachedPromptTokens: meter.cachedPromptTokens - before.cachedPromptTokens,
    toolsUsed,
    ...(lastSql === undefined ? {} : { sql: lastSql }),
    answer,
    verdict,
    ...(spec.followUpOf === undefined ? {} : { followUpOf: spec.followUpOf }),
    ...(outcome === 'failed' ? { error: error ?? `no answer in ${String(maxTurns)} turns` } : {}),
  };
}

/** Run the twelve questions through a live agent and the five deterministic probes. */
export async function runLiveReading(config: LiveConfig, deps: LiveDeps = {}): Promise<LiveReading> {
  const meter: Meter = { calls: 0, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 };
  const agentSource = deps.agent ?? liveProvider(config);
  const hostSource: HostModel = deps.host ?? {
    modelName: config.model,
    apiKey: config.apiKey,
    provider: liveProvider(config),
  };
  const agent = metered(agentSource, meter);
  const host: HostModel = {
    modelName: hostSource.modelName,
    apiKey: hostSource.apiKey,
    provider: metered(hostSource.provider, meter),
  };
  const maxTurns = config.maxTurns ?? DEFAULT_MAX_TURNS;
  const dataset: UxDataset = config.dataset ?? 'ux-orders';
  const specs = dataset === 'ux-tickets' ? TICKET_QUESTIONS : QUESTIONS;
  const { directory, dbPath, emptyPath } = makeFixture(dataset);
  const session = HostSession.open(dbPath, host);
  let tools: readonly ToolSchema[] = [];
  const questions: LiveQuestionRecord[] = [];
  try {
    await session.initialize();
    tools = await session.listToolSchemas();
    for (const spec of specs) {
      const history = historyFor(spec, questions);
      questions.push(await askWithAgent(session, agent, tools, spec, maxTurns, meter, history));
    }
  } finally {
    await session.close();
  }
  const probes = await runFailureProbes(dbPath, emptyPath, specs[0]);
  rmSync(directory, { recursive: true, force: true });

  const stepCounts = questions.map((record) => record.steps);
  const latencies = questions.map((record) => record.latencyMs);
  const correct = questions.filter((record) => record.verdict === 'correct').length;
  const incorrect = questions.filter((record) => record.verdict === 'incorrect').length;
  const unanswered = questions.filter((record) => record.verdict === 'unanswered').length;
  const failurePathsSeen = [
    ...new Set(questions.filter((record) => record.failurePath !== 'none').map((record) => record.failurePath)),
    ...probes.filter((probe) => probe.outcome !== 'ok').map((probe) => probe.id),
  ];
  return {
    dataset,
    instrument: 'ux-live',
    model: config.model,
    baseUrl: config.baseUrl,
    handshakeSteps: HANDSHAKE_STEPS,
    toolCount: tools.length,
    tools: tools.map((tool) => tool.name),
    questions,
    probes,
    summary: {
      questions: questions.length,
      ok: questions.filter((record) => record.outcome === 'ok').length,
      recovered: questions.filter((record) => record.outcome === 'recovered').length,
      failed: questions.filter((record) => record.outcome === 'failed').length,
      correct,
      incorrect,
      unanswered,
      accuracyPercent: Math.round((correct / questions.length) * 10000) / 100,
      totalSteps: stepCounts.reduce((sum, value) => sum + value, 0),
      medianSteps: median(stepCounts),
      maxSteps: Math.max(...stepCounts),
      totalToolCalls: questions.reduce((sum, record) => sum + record.toolCalls, 0),
      totalRetries: questions.reduce((sum, record) => sum + record.retries, 0),
      totalLatencyMs: latencies.reduce((sum, value) => sum + value, 0),
      medianLatencyMs: median(latencies),
      maxLatencyMs: Math.max(...latencies),
      totalAgentTurns: questions.reduce((sum, record) => sum + record.agentTurns, 0),
      totalProviderCalls: meter.calls,
      totalPromptTokens: meter.promptTokens,
      totalCompletionTokens: meter.completionTokens,
      totalCachedPromptTokens: meter.cachedPromptTokens,
      failurePathsSeen,
    },
  };
}

/** The human-readable lines `main` prints after a live reading. */
export function describeLiveReading(reading: LiveReading): readonly string[] {
  const summary = reading.summary;
  const lines = [
    `${reading.dataset}: ${String(summary.questions)} questions, live agent model (${reading.model})`,
    `handshake ${String(reading.handshakeSteps)} steps, tools ${String(reading.toolCount)}`,
    `questions: ok ${String(summary.ok)}, recovered ${String(summary.recovered)}, failed ${String(summary.failed)}`,
    `answers: correct ${String(summary.correct)}, incorrect ${String(summary.incorrect)}, unanswered ${String(summary.unanswered)} ` +
      `(${String(summary.accuracyPercent)}% of ${String(summary.questions)})`,
    `steps total ${String(summary.totalSteps)}, median ${String(summary.medianSteps)}, max ${String(summary.maxSteps)}; ` +
      `tool calls ${String(summary.totalToolCalls)}, retries ${String(summary.totalRetries)}; ` +
      `agent turns ${String(summary.totalAgentTurns)}, provider calls ${String(summary.totalProviderCalls)}, ` +
      `tokens ${String(summary.totalPromptTokens)}/${String(summary.totalCompletionTokens)} ` +
      `(cached ${String(summary.totalCachedPromptTokens)}), ` +
      `latency total ${String(summary.totalLatencyMs)}ms median ${String(summary.medianLatencyMs)}ms max ${String(summary.maxLatencyMs)}ms`,
  ];
  for (const probe of reading.probes) {
    lines.push(
      `  ${probe.id}: ${probe.outcome} steps=${String(probe.steps)} toolCalls=${String(probe.toolCalls)} retries=${String(probe.retries)} (${probe.detail})`,
    );
  }
  return lines;
}

export interface LiveOptions {
  readonly out: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly maxTurns: number;
  readonly dataset: UxDataset;
}

const DATASETS: readonly UxDataset[] = ['ux-orders', 'ux-tickets'];

function flagOf(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

export function parseArgs(argv: readonly string[]): LiveOptions {
  const rawTurns = flagOf(argv, 'max-turns');
  const maxTurns = rawTurns === undefined ? DEFAULT_MAX_TURNS : Number(rawTurns);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error(`--max-turns needs a positive integer; got "${String(rawTurns)}"`);
  const out = flagOf(argv, 'out') ?? join(ROOT, 'eval/out/ux-live.json');
  const rawDataset = flagOf(argv, 'dataset') ?? 'ux-orders';
  if (!DATASETS.includes(rawDataset as UxDataset)) {
    throw new Error(`--dataset must be one of ${DATASETS.join(', ')}; got "${rawDataset}"`);
  }
  return {
    out,
    baseUrl: flagOf(argv, 'base-url') ?? DEFAULT_BASE_URL,
    model: flagOf(argv, 'model') ?? DEFAULT_MODEL,
    maxTurns,
    dataset: rawDataset as UxDataset,
  };
}

/** The key from the first environment variable that is set. */
export function apiKeyOf(env: Record<string, string | undefined>): string | undefined {
  const name = KEY_ENV.find((key) => (env[key] ?? '').trim().length > 0);
  return name === undefined ? undefined : (env[name] as string).trim();
}

export interface LiveMainDeps {
  readonly log?: (line: string) => void;
  readonly reading?: (config: LiveConfig) => Promise<LiveReading>;
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
}

export async function main(argv: readonly string[] = process.argv.slice(2), deps: LiveMainDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const apiKey = apiKeyOf(deps.env ?? process.env);
  if (apiKey === undefined) {
    log(`missing API key: set ${KEY_ENV.join(', ')}`);
    return 2;
  }
  const config: LiveConfig = {
    baseUrl: options.baseUrl,
    model: options.model,
    apiKey,
    maxTurns: options.maxTurns,
    dataset: options.dataset,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };
  const reading = await (deps.reading ?? runLiveReading)(config);
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(reading, null, 2)}\n`);
  for (const line of describeLiveReading(reading)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
