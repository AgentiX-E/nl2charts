import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_TURNS,
  DEFAULT_MODEL,
  agentPrompt,
  apiKeyOf,
  describeLiveReading,
  historyFor,
  liveProvider,
  main,
  parseAction,
  payloadSql,
  parseArgs,
  runLiveReading,
} from '../eval/ux/live.js';
import type { LiveConfig, LiveQuestionRecord, LiveReading } from '../eval/ux/live.js';
import { TICKET_QUESTIONS } from '../eval/ux/readings.js';
import type { HostModel } from '../eval/ux/readings.js';

const directories: string[] = [];

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-ux-live-test-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const USAGE = { promptTokens: 3, completionTokens: 2, cachedPromptTokens: 1 };

type Step = string | { readonly throws: string | Error };

/** A provider that plays one script of assistant turns and records every request. */
function playingAgent(steps: readonly Step[]): LlmProvider {
  let index = 0;
  return {
    id: 'test-agent',
    model: 'test-agent',
    complete: async () => {
      const step = steps[Math.min(index, steps.length - 1)] as Step;
      index += 1;
      if (typeof step !== 'string') throw step.throws;
      return { text: step, model: 'test-agent', usage: USAGE };
    },
  };
}

const noUsageHost: HostModel = {
  modelName: 'ux-test-host',
  apiKey: 'offline-host',
  provider: {
    id: 'host',
    model: 'host',
    complete: async () => ({ text: 'SELECT COUNT(*) AS n FROM orders', model: 'host' }),
  },
};

const config: LiveConfig = { baseUrl: 'http://ux.instrument/v1', model: 'test-model', apiKey: 'test-key' };

describe('the SQL recorded from an ask_question payload', () => {
  it('reads the statement, and declines text that is not a payload with one', () => {
    expect(payloadSql('{"sql":"SELECT 1","rows":[]}')).toBe('SELECT 1');
    expect(payloadSql('{"rows":[]}')).toBeUndefined();
    expect(payloadSql('not json')).toBeUndefined();
  });
});

describe('the live usability reading', () => {
  it('lets the model drive ask_question over the real host and meters both providers', async () => {
    const steps: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      steps.push('{"tool":"ask_question","arguments":{"question":"How many orders are there?"}}', '{"answer":"6"}');
    }
    const reading = await runLiveReading(config, { agent: playingAgent(steps), host: noUsageHost });
    expect(reading.dataset).toBe('ux-orders');
    expect(reading.instrument).toBe('ux-live');
    expect(reading.model).toBe('test-model');
    expect(reading.baseUrl).toBe('http://ux.instrument/v1');
    expect(reading.handshakeSteps).toBe(2);
    expect(reading.toolCount).toBe(7);
    expect(reading.tools).toContain('ask_question');
    expect(reading.questions).toHaveLength(12);
    expect(reading.summary.ok).toBe(12);
    expect(reading.summary.recovered).toBe(0);
    expect(reading.summary.failed).toBe(0);
    expect(reading.summary.totalSteps).toBe(12);
    expect(reading.summary.medianSteps).toBe(1);
    expect(reading.summary.maxSteps).toBe(1);
    expect(reading.summary.totalToolCalls).toBe(12);
    expect(reading.summary.totalRetries).toBe(0);
    expect(reading.summary.totalAgentTurns).toBe(24);
    expect(reading.summary.totalProviderCalls).toBe(36);
    expect(reading.summary.totalPromptTokens).toBe(72);
    expect(reading.summary.totalCompletionTokens).toBe(48);
    expect(reading.summary.totalCachedPromptTokens).toBe(24);
    expect(reading.summary.failurePathsSeen).toEqual([
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
    const first = reading.questions[0]!;
    expect(first.outcome).toBe('ok');
    expect(first.failurePath).toBe('none');
    expect(first.toolCalls).toBe(1);
    expect(first.retries).toBe(0);
    expect(first.agentTurns).toBe(2);
    expect(first.providerCalls).toBe(3);
    expect(first.promptTokens).toBe(6);
    expect(first.completionTokens).toBe(4);
    expect(first.cachedPromptTokens).toBe(2);
    expect(first.toolsUsed).toEqual(['ask_question']);
    expect(first.sql).toBe('SELECT COUNT(*) AS n FROM orders');
    expect(first.answer).toBe('6');
    expect(first.verdict).toBe('correct');
    expect(Number.isInteger(first.latencyMs)).toBe(true);
    expect(first.latencyMs).toBeGreaterThanOrEqual(0);
    expect(reading.summary.totalLatencyMs).toBeGreaterThanOrEqual(reading.summary.maxLatencyMs);
    expect(reading.summary.medianLatencyMs).toBeGreaterThanOrEqual(0);
    expect(reading.summary.correct).toBe(1);
    expect(reading.summary.incorrect).toBe(11);
    expect(reading.summary.unanswered).toBe(0);
    expect(reading.summary.accuracyPercent).toBe(8.33);
    expect(first.error).toBeUndefined();
    expect(reading.probes.map((probe) => probe.id)).toEqual([
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
  });

  it('records every failure path with its counters', async () => {
    const okStep = '{"tool":"run_sql","arguments":{"sql":"SELECT 1"}}';
    const steps: Step[] = [
      // q01 ok
      okStep,
      '{"answer":"1"}',
      // q02 unknown tool then recovery
      '{"tool":"create_chart","arguments":{}}',
      okStep,
      '{"answer":"1"}',
      // q03 invalid reply then recovery
      'not json',
      okStep,
      '{"answer":"1"}',
      // q04 invalid then tool error then recovery
      '```json\n{"tool":"create_chart"}\n```',
      '[]',
      okStep,
      '{"answer":"1"}',
      // q05 provider throws Error
      { throws: new Error('agent down') },
      // q06 provider throws a non-Error
      { throws: 'string failure' },
      // q07 step limit with no tool error
      okStep,
      okStep,
      okStep,
      okStep,
      // q08 step limit after a tool error
      '{"tool":"create_chart","arguments":{}}',
      '{"tool":"create_chart","arguments":{}}',
      '{"tool":"create_chart","arguments":{}}',
      '{"tool":"create_chart","arguments":{}}',
      // q09..q12 ok
      okStep,
      '{"answer":"1"}',
      okStep,
      '{"answer":"1"}',
      okStep,
      '{"answer":"1"}',
      okStep,
      '{"answer":"1"}',
    ];
    const reading = await runLiveReading({ ...config, maxTurns: 4 }, { agent: playingAgent(steps), host: noUsageHost });
    expect(reading.summary.ok).toBe(5);
    expect(reading.summary.recovered).toBe(3);
    expect(reading.summary.failed).toBe(4);
    expect(reading.summary.failurePathsSeen).toEqual([
      'tool-error-retried',
      'invalid-reply-retried',
      'provider-error',
      'step-limit',
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
    const byId = (id: string) => reading.questions.find((record) => record.id.startsWith(id))!;
    expect(byId('q01')).toMatchObject({ outcome: 'ok', failurePath: 'none', toolCalls: 1, retries: 0 });
    expect(byId('q02')).toMatchObject({
      outcome: 'recovered',
      failurePath: 'tool-error-retried',
      toolCalls: 2,
      retries: 1,
      agentTurns: 3,
      toolsUsed: ['create_chart', 'run_sql'],
    });
    expect(byId('q03')).toMatchObject({
      outcome: 'recovered',
      failurePath: 'invalid-reply-retried',
      toolCalls: 1,
      retries: 0,
      agentTurns: 3,
    });
    expect(byId('q04')).toMatchObject({
      outcome: 'recovered',
      failurePath: 'invalid-reply-retried',
      toolCalls: 2,
      retries: 1,
      agentTurns: 4,
    });
    expect(byId('q05')).toMatchObject({
      outcome: 'failed',
      failurePath: 'provider-error',
      toolCalls: 0,
      agentTurns: 1,
      error: 'agent down',
    });
    expect(byId('q06')).toMatchObject({ outcome: 'failed', failurePath: 'provider-error', error: 'string failure' });
    expect(byId('q07')).toMatchObject({
      outcome: 'failed',
      failurePath: 'step-limit',
      agentTurns: 4,
      error: 'no answer in 4 turns',
    });
    expect(byId('q08')?.failurePath).toBe('step-limit');
    expect(byId('q08')?.error).toContain('unknown tool');
    expect(byId('q09')?.outcome).toBe('ok');
  });

  it('describes the reading in stable lines', async () => {
    const steps: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      steps.push('{"tool":"run_sql","arguments":{"sql":"SELECT 1"}}', '{"answer":"1"}');
    }
    const reading = await runLiveReading(config, { agent: playingAgent(steps), host: noUsageHost });
    const lines = describeLiveReading(reading);
    expect(lines[0]).toBe('ux-orders: 12 questions, live agent model (test-model)');
    expect(lines[1]).toBe('handshake 2 steps, tools 7');
    expect(lines[2]).toBe('questions: ok 12, recovered 0, failed 0');
    expect(lines[3]).toBe('answers: correct 0, incorrect 12, unanswered 0 (0% of 12)');
    expect(lines[4]).toContain('steps total 12, median 1, max 1');
    expect(lines[4]).toContain('agent turns 24, provider calls 24, tokens 72/48 (cached 24)');
    expect(lines[5]).toContain('probe-missing-question: recovered');
    expect(lines).toHaveLength(10);
  });
});

describe('the second fixture: follow-ups and an unanswerable average', () => {
  it('hands each follow-up the earlier question and answer, and judges nine answers', async () => {
    const answers = [
      'There are 8 tickets.',
      'billing 8.5, platform 14.5, support 8.5.',
      'bob logged the most hours.',
      'high 5.625, low 2.0, medium 3.0.',
      '3 tickets are assigned to ada.',
      '2 of those are high priority.',
      '3 tickets are assigned to bob.',
      '1 of those is low priority.',
      'priority is a categorical text column, so it cannot be averaged.',
    ];
    const requests: string[][] = [];
    let turn = 0;
    const agent: LlmProvider = {
      id: 'ticket-agent',
      model: 'ticket-agent',
      complete: async (request) => {
        requests.push(request.messages.map((message) => message.content));
        const question = Math.floor(turn / 2);
        const tool = turn % 2 === 0;
        turn += 1;
        const text = tool
          ? JSON.stringify({ tool: 'ask_question', arguments: { question: TICKET_QUESTIONS[question]!.question } })
          : JSON.stringify({ answer: answers[question] });
        return { text, model: 'ticket-agent', usage: USAGE };
      },
    };
    const ticketHost: HostModel = {
      modelName: 'ticket-host',
      apiKey: 'offline-host',
      provider: { id: 'host', model: 'host', complete: async () => ({ text: 'SELECT 1 AS n', model: 'host' }) },
    };
    const reading = await runLiveReading({ ...config, dataset: 'ux-tickets' }, { agent, host: ticketHost });
    expect(reading.dataset).toBe('ux-tickets');
    expect(reading.questions).toHaveLength(9);
    expect(reading.summary.questions).toBe(9);
    expect(reading.summary.ok).toBe(9);
    expect(reading.summary.correct).toBe(9);
    expect(reading.summary.incorrect).toBe(0);
    expect(reading.summary.unanswered).toBe(0);
    expect(reading.summary.accuracyPercent).toBe(100);
    expect(reading.summary.totalSteps).toBe(9);
    expect(reading.summary.totalAgentTurns).toBe(18);
    expect(reading.summary.totalProviderCalls).toBe(27);
    const followUp = reading.questions.find((record) => record.id === 't06-ada-high-priority')!;
    expect(followUp.followUpOf).toBe('t05-ada-tickets');
    expect(followUp.verdict).toBe('correct');
    expect(reading.questions.find((record) => record.id === 't05-ada-tickets')?.followUpOf).toBeUndefined();
    // The first agent call for t06 is request index 10 (two calls per question, t06 is sixth).
    const followUpRequest = requests[10]!;
    expect(followUpRequest[1]).toBe('How many tickets are assigned to ada?');
    expect(followUpRequest[2]).toContain('3 tickets are assigned to ada.');
    expect(followUpRequest[3]).toBe('How many of those are high priority?');
    expect(requests[0]![1]).toBe('How many tickets are there?');
    expect(reading.questions.find((record) => record.id === 't09-average-priority')?.verdict).toBe('correct');
    expect(reading.probes.map((probe) => probe.id)).toEqual([
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
  });

  it('rejects a follow-up naming a question that did not run', () => {
    const spec = TICKET_QUESTIONS.find((question) => question.id === 't06-ada-high-priority')!;
    expect(() => historyFor({ ...spec, followUpOf: 'missing-question' }, [])).toThrow(
      /follow-up t06-ada-high-priority names missing-question, which did not run before it/,
    );
    expect(historyFor(TICKET_QUESTIONS[0]!, [])).toEqual([]);
    const unanswered: LiveQuestionRecord = {
      id: 't05-ada-tickets',
      question: 'How many tickets are assigned to ada?',
      outcome: 'failed',
      failurePath: 'step-limit',
      steps: 2,
      toolCalls: 2,
      retries: 1,
      latencyMs: 0,
      agentTurns: 6,
      providerCalls: 6,
      promptTokens: 0,
      completionTokens: 0,
      cachedPromptTokens: 0,
      toolsUsed: ['ask_question'],
      answer: null,
      verdict: 'unanswered',
    };
    expect(historyFor(spec, [unanswered])).toEqual([
      { role: 'user', content: 'How many tickets are assigned to ada?' },
      { role: 'assistant', content: '{"answer":""}' },
    ]);
  });
});

describe('the live agent protocol', () => {
  it('puts every tool schema in the agent prompt', () => {
    const prompt = agentPrompt([
      { name: 'run_sql', description: 'Run one statement.', inputSchema: { type: 'object', properties: { sql: { type: 'string' } } } },
    ]);
    expect(prompt).toContain('{"tool":"<name>","arguments":{...}}');
    expect(prompt).toContain('- run_sql: Run one statement. arguments: {"type":"object"');
    expect(prompt).toContain('Prefer ask_question');
  });

  it('parses fenced, bare, argument-less and malformed replies', () => {
    expect(parseAction('{"answer":"42"}')).toEqual({ kind: 'answer', answer: '42' });
    expect(parseAction('```json\n{"tool":"run_sql","arguments":{"sql":"SELECT 1"}}\n```')).toEqual({
      kind: 'tool',
      tool: 'run_sql',
      arguments: { sql: 'SELECT 1' },
    });
    expect(parseAction('{"tool":"engine_info"}')).toEqual({ kind: 'tool', tool: 'engine_info', arguments: {} });
    expect(parseAction('```\n{"answer":"7"}\n```')).toEqual({ kind: 'answer', answer: '7' });
    expect(parseAction('not json')).toEqual({ kind: 'invalid' });
    expect(parseAction('[]')).toEqual({ kind: 'invalid' });
    expect(parseAction('null')).toEqual({ kind: 'invalid' });
    expect(parseAction('42')).toEqual({ kind: 'invalid' });
    expect(parseAction('{"answer":1}')).toEqual({ kind: 'invalid' });
    expect(parseAction('{"tool":"run_sql","arguments":[]}')).toEqual({ kind: 'invalid' });
    expect(parseAction('{"tool":"run_sql","arguments":null}')).toEqual({ kind: 'invalid' });
    expect(parseAction('{"tool":"run_sql","arguments":"x"}')).toEqual({ kind: 'invalid' });
  });
});

describe('the live CLI wrapper', () => {
  it('parses flags and defaults', () => {
    expect(parseArgs([])).toEqual({
      out: expect.stringMatching(/eval[\\/]out[\\/]ux-live\.json$/),
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      maxTurns: DEFAULT_MAX_TURNS,
      dataset: 'ux-orders',
    });
    expect(
      parseArgs(['--out', '/tmp/live.json', '--base-url', 'http://x/v1', '--model', 'm', '--max-turns', '3', '--dataset', 'ux-tickets']),
    ).toEqual({ out: '/tmp/live.json', baseUrl: 'http://x/v1', model: 'm', maxTurns: 3, dataset: 'ux-tickets' });
    expect(parseArgs(['--out'])).toEqual({
      out: expect.stringMatching(/eval[\\/]out[\\/]ux-live\.json$/),
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      maxTurns: DEFAULT_MAX_TURNS,
      dataset: 'ux-orders',
    });
    expect(() => parseArgs(['--max-turns', 'abc'])).toThrow(/--max-turns needs a positive integer/);
    expect(() => parseArgs(['--max-turns', '0'])).toThrow(/--max-turns needs a positive integer/);
    expect(() => parseArgs(['--dataset', 'ux-unknown'])).toThrow(/--dataset must be one of ux-orders, ux-tickets/);
  });

  it('reads the key from the first environment variable that is set', () => {
    expect(apiKeyOf({})).toBeUndefined();
    expect(apiKeyOf({ DEEPSEEK_API_KEY: '  sk-test  ' })).toBe('sk-test');
    expect(apiKeyOf({ DEEPSEEK_API_KEY: '   ', ZHIPU_API_KEY: 'zk-test' })).toBe('zk-test');
  });

  it('constructs the real provider without a fetch override', () => {
    const provider = liveProvider({ baseUrl: 'http://ux.instrument/v1', model: 'm', apiKey: 'k' });
    expect(provider.id).toBe('http');
    expect(provider.model).toBe('m');
  });

  it('runs through the default HTTP provider path and writes the artifact', async () => {
    let agentCalls = 0;
    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: readonly { content: string }[] };
      expect(body.messages.length).toBeGreaterThan(0);
      agentCalls += 1;
      const content =
        agentCalls % 2 === 1 ? '{"tool":"run_sql","arguments":{"sql":"SELECT 1"}}' : '{"answer":"1"}';
      return new Response(
        JSON.stringify({
          model: 'deepseek-chat',
          choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const directory = scratch();
    const out = join(directory, 'nested', 'live.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['--out', out], { env: { DEEPSEEK_API_KEY: 'sk-test' }, fetchImpl: fakeFetch });
    expect(code).toBe(0);
    expect(agentCalls).toBe(24);
    expect(spy).toHaveBeenCalled();
    const written = JSON.parse(readFileSync(out, 'utf8')) as LiveReading;
    expect(written.instrument).toBe('ux-live');
    expect(written.summary.ok).toBe(12);
    expect(written.summary.totalProviderCalls).toBe(24);
    expect(written.summary.totalPromptTokens).toBe(120);
    expect(written.summary.totalCompletionTokens).toBe(48);
    expect(written.summary.totalCachedPromptTokens).toBe(0);
  });

  it('refuses a missing key, uses the injected reader and logger, and logs a custom reading', async () => {
    const directory = scratch();
    const out = join(directory, 'live.json');
    const lines: string[] = [];
    expect(await main(['--out', out], { env: {}, log: (line) => lines.push(line) })).toBe(2);
    expect(lines[0]).toContain('missing API key');
    expect(lines[0]).toContain('DEEPSEEK_API_KEY');

    vi.stubEnv('NL2CHARTS_API_KEY', '');
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    vi.stubEnv('ZHIPU_API_KEY', '');
    const silent: string[] = [];
    expect(await main(['--out', out], { reading: async () => { throw new Error('should not read'); }, log: (line) => silent.push(line) })).toBe(2);
    expect(silent[0]).toContain('missing API key');

    const steps: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      steps.push('{"tool":"run_sql","arguments":{"sql":"SELECT 1"}}', '{"answer":"1"}');
    }
    const reading = await runLiveReading(config, { agent: playingAgent(steps), host: noUsageHost });
    const captured: string[] = [];
    const code = await main(['--out', out], {
      env: { ZHIPU_API_KEY: 'zk-test' },
      log: (line) => captured.push(line),
      reading: async () => reading,
    });
    expect(code).toBe(0);
    expect(captured).toEqual(describeLiveReading(reading));
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(reading);
  });
});
