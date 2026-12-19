import { describe, expect, it } from 'vitest';
import {
  Nl2ChartsError,
  createMetricsCollector,
  isNl2ChartsError,
} from '@agentix-e/nl2charts-spec';
import type {
  FailureEvent,
  GraphDbPort,
  GraphSchema,
  LlmCallEvent,
  ObservabilityEvent,
  ObservabilityOptions,
  OntologyDbPort,
  OntologySchema,
  ResultEnvelope,
  StageEvent,
  TransportEvent,
} from '@agentix-e/nl2charts-spec';
import { createPipeline } from '../src/pipeline.js';
import { createGraphAsk } from '../src/graph-ask.js';
import { createGraphLlmGenerator } from '../src/graph-llm.js';
import { createHttpProvider } from '../src/provider.js';
import type { LlmProvider, LlmRequest, LlmUsage } from '../src/provider.js';
import type { SchemaTable } from '../src/linking.js';
import { createObserver } from '@agentix-e/nl2charts-spec';
import { errorCodeOf, failureFieldsOf, observedComplete, withObservedStage } from '../src/observe.js';

const SCHEMA: SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
      { name: 'revenue', type: 'DOUBLE' },
      { name: 'status', type: 'TEXT' },
    ],
  },
];

const TICKETS: SchemaTable[] = [
  {
    table: 'tickets',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'priority', type: 'TEXT' },
    ],
  },
];

interface Recorder {
  readonly events: ObservabilityEvent[];
  readonly failures: FailureEvent[];
  readonly options: ObservabilityOptions;
}

function recorder(): Recorder {
  const events: ObservabilityEvent[] = [];
  const failures: FailureEvent[] = [];
  return {
    events,
    failures,
    options: {
      onEvent: (event) => events.push(event),
      onFailure: (failure) => failures.push(failure),
    },
  };
}

type ScriptedReply =
  | {
      readonly text: string;
      readonly usage?: LlmUsage;
      readonly finishReason?: 'stop' | 'length';
    }
  | Error;

function scripted(replies: readonly ScriptedReply[]): { provider: LlmProvider; seen: LlmRequest[] } {
  const seen: LlmRequest[] = [];
  let index = 0;
  return {
    seen,
    provider: {
      id: 'scripted',
      model: 'scripted',
      async complete(request: LlmRequest) {
        seen.push(request);
        const next = replies[Math.min(index, replies.length - 1)];
        index += 1;
        if (next instanceof Error) throw next;
        if (next === undefined) throw new Error('no scripted reply');
        return {
          text: next.text,
          model: 'scripted-model',
          ...(next.usage === undefined ? {} : { usage: next.usage }),
          ...(next.finishReason === undefined ? {} : { finishReason: next.finishReason }),
        };
      },
    },
  };
}

const fenced = (sql: string): string => `\`\`\`sql\n${sql}\n\`\`\``;

function stageTrail(events: readonly ObservabilityEvent[]): string[] {
  return events
    .filter((event): event is StageEvent => event.kind === 'stage')
    .map((event) => `${event.stage}:${event.phase}:${event.phase === 'end' ? (event.status ?? '') : ''}`);
}

function llmEvents(events: readonly ObservabilityEvent[]): LlmCallEvent[] {
  return events.filter((event): event is LlmCallEvent => event.kind === 'llm');
}

function transportEvents(events: readonly ObservabilityEvent[]): TransportEvent[] {
  return events.filter((event): event is TransportEvent => event.kind === 'transport');
}

describe('observe helpers', () => {
  it('classifies error codes, guard and timeout failures and generic faults', () => {
    expect(errorCodeOf(new Nl2ChartsError('NL2C_E_TIMEOUT', 'slow'))).toBe('NL2C_E_TIMEOUT');
    expect(errorCodeOf(new Error('plain'))).toBeUndefined();
    expect(errorCodeOf('not an error')).toBeUndefined();
    expect(failureFieldsOf(new Error('plain'))).toEqual({ failureClass: 'unknown' });
    expect(failureFieldsOf('string')).toEqual({ failureClass: 'unknown' });
    expect(failureFieldsOf(new Nl2ChartsError('NL2C_E_GUARD_REJECTED', 'unsafe'))).toEqual({
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
    });
    expect(failureFieldsOf(new Nl2ChartsError('NL2C_E_TIMEOUT', 'slow'))).toEqual({
      errorCode: 'NL2C_E_TIMEOUT',
      failureClass: 'timeout',
    });
    expect(failureFieldsOf(new Nl2ChartsError('NL2C_E_ENGINE_FAILED', 'boom'))).toEqual({
      errorCode: 'NL2C_E_ENGINE_FAILED',
    });
  });

  it('records a failed observed stage and rethrows the same error', async () => {
    const recorded = recorder();
    const observer = createObserver(recorded.options);
    const span = observer.start('prompt');
    const failure = new Error('prompt assembly broke');
    await expect(withObservedStage(span, async () => Promise.reject(failure))).rejects.toBe(failure);
    expect(recorded.failures).toHaveLength(1);
    expect(recorded.failures[0]).toMatchObject({
      stage: 'prompt',
      failureClass: 'unknown',
      terminal: true,
    });

    const okSpan = observer.start('prompt');
    await expect(withObservedStage(okSpan, () => 'value')).resolves.toBe('value');
    okSpan.end({ status: 'ok' });
    const ends = recorded.events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'prompt' && event.phase === 'end',
    );
    expect(ends).toHaveLength(2);
    expect(ends[1]?.status).toBe('ok');
  });

  it('emits one llm event per observed call, copying only reported usage fields', async () => {
    const recorded = recorder();
    const observer = createObserver(recorded.options);
    const span = observer.start('generate');

    const complete: LlmProvider = {
      id: 'p',
      model: 'm',
      async complete() {
        return { text: 'SELECT 1', model: 'm-2026' };
      },
    };
    const bare = await observedComplete(
      span,
      complete,
      { messages: [{ role: 'user', content: 'hello' }, { role: 'user', content: 'world', images: [{ data: 'AAAA', mediaType: 'image/png' }] }] },
      { purpose: 'generate' },
    );
    expect(bare.text).toBe('SELECT 1');
    const [first] = llmEvents(recorded.events);
    expect(first).toMatchObject({
      kind: 'llm',
      purpose: 'generate',
      provider: 'p',
      model: 'm-2026',
      status: 'ok',
      chars: 10,
      images: 1,
    });
    expect(first).not.toHaveProperty('usage');
    expect(first).not.toHaveProperty('attempt');
    expect(first).not.toHaveProperty('finishReason');

    const rich: LlmProvider = {
      id: 'p',
      model: 'm',
      async complete() {
        return {
          text: 'SELECT 2',
          model: 'm-2026',
          usage: { promptTokens: 7, completionTokens: 3, cachedPromptTokens: 2, reasoningTokens: 1 },
          finishReason: 'stop',
        };
      },
    };
    await observedComplete(span, rich, { messages: [{ role: 'user', content: 'q' }] }, { purpose: 'repair', attempt: 2 });
    const second = llmEvents(recorded.events)[1];
    expect(second).toMatchObject({
      model: 'm-2026',
      purpose: 'repair',
      attempt: 2,
      finishReason: 'stop',
      usage: { promptTokens: 7, completionTokens: 3, cachedPromptTokens: 2, reasoningTokens: 1 },
    });
  });

  it('emits an error llm event when the provider throws a coded or generic error', async () => {
    const recorded = recorder();
    const observer = createObserver(recorded.options);
    const span = observer.start('generate');
    const coded: LlmProvider = {
      id: 'p',
      model: 'requested-model',
      async complete() {
        throw new Nl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'down');
      },
    };
    await expect(
      observedComplete(span, coded, { messages: [{ role: 'user', content: 'q' }] }, { purpose: 'plan', attempt: 1 }),
    ).rejects.toSatisfy((error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE');
    expect(llmEvents(recorded.events)[0]).toMatchObject({
      status: 'error',
      provider: 'p',
      model: 'requested-model',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      attempt: 1,
      chars: 1,
    });

    const generic: LlmProvider = {
      id: 'p',
      model: 'm',
      async complete() {
        throw new Error('socket closed');
      },
    };
    await expect(
      observedComplete(span, generic, { messages: [{ role: 'user', content: 'q' }] }, { purpose: 'plan' }),
    ).rejects.toThrow('socket closed');
    const second = llmEvents(recorded.events)[1];
    expect(second?.status).toBe('error');
    expect(second).not.toHaveProperty('errorCode');
    expect(second).not.toHaveProperty('attempt');
  });
});

describe('pipeline observability', () => {
  it('reports every armed stage and llm call and feeds a metrics snapshot', async () => {
    const { provider } = scripted([
      { text: 'Revenue sums paid orders per region.' },
      { text: 'SCAN: orders\nFILTER: status paid\nGROUP: region\nANSWER: sum revenue' },
      {
        text: fenced("SELECT region, SUM(revenue) FROM orders WHERE status = 'paid' GROUP BY region"),
        usage: { promptTokens: 120, completionTokens: 24 },
        finishReason: 'stop',
      },
      { text: "MISSING: none\n```sql\nSELECT region, SUM(revenue) FROM orders WHERE status = 'paid' GROUP BY region\n```" },
    ]);
    const observed = recorder();
    const collector = createMetricsCollector();
    const pipeline = createPipeline({
      provider,
      interpret: true,
      plan: true,
      audit: 'conditions',
      execute: async () => ({ rows: 2 }),
      observability: {
        onEvent: (event) => {
          observed.options.onEvent?.(event);
          collector.onEvent(event);
        },
        onFailure: observed.options.onFailure,
      },
    });
    const result = await pipeline.ask({ question: 'revenue by region for paid orders', schema: SCHEMA });
    expect(result.attempts).toBe(2);
    expect(result.audit).toEqual({ fired: true, named: 0, rewritten: false });

    expect(stageTrail(observed.events)).toEqual([
      'interpret:start:',
      'interpret:end:ok',
      'plan:start:',
      'plan:end:ok',
      'prompt:start:',
      'prompt:end:ok',
      'generate:start:',
      'generate:end:ok',
      'guard:start:',
      'guard:end:ok',
      'audit:start:',
      'audit:end:ok',
      'execute:start:',
      'execute:end:ok',
    ]);
    const calls = llmEvents(observed.events);
    expect(calls.map((call) => call.purpose)).toEqual(['interpret', 'plan', 'generate', 'audit']);
    expect(calls[2]).toMatchObject({
      status: 'ok',
      provider: 'scripted',
      model: 'scripted-model',
      attempt: 1,
      finishReason: 'stop',
      usage: { promptTokens: 120, completionTokens: 24 },
    });
    expect(calls[0]).not.toHaveProperty('attempt');
    const starts = observed.events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.phase === 'end',
    );
    const interpretEnd = starts.find((event) => event.stage === 'interpret');
    expect(interpretEnd?.attrs).toMatchObject({ 'nl2charts.interpret.found': true });
    const planEnd = starts.find((event) => event.stage === 'plan');
    expect(planEnd?.attrs).toMatchObject({ 'nl2charts.plan.found': true });

    const snapshot = collector.snapshot();
    expect(snapshot.failures.total).toBe(0);
    expect(snapshot.stages.interpret).toMatchObject({ started: 1, ok: 1 });
    expect(snapshot.stages.generate).toMatchObject({ started: 1, ok: 1 });
    expect(snapshot.stages.audit).toMatchObject({ started: 1, ok: 1 });
    expect(snapshot.llm.calls).toBe(4);
    expect(snapshot.llm.byPurpose.generate).toMatchObject({ calls: 1, promptTokens: 120, completionTokens: 24 });
    expect(snapshot.llm.promptTokens).toBeGreaterThanOrEqual(120);
  });

  it('reports stages whose parsed blocks were empty through their found flags', async () => {
    const planProvider = scripted([{ text: 'The plan is obvious.' }]).provider;
    const { provider } = scripted([
      { text: 'SELECT 1' },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      planProvider,
      interpret: true,
      plan: true,
      linking: false,
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.sql).toBe('SELECT region FROM orders');
    const ends = observed.events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.phase === 'end',
    );
    expect(ends.find((event) => event.stage === 'interpret')?.attrs).toMatchObject({
      'nl2charts.interpret.found': false,
    });
    expect(ends.find((event) => event.stage === 'plan')?.attrs).toMatchObject({ 'nl2charts.plan.found': false });
    const promptStart = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'prompt' && event.phase === 'start',
    );
    expect(promptStart?.attrs).toMatchObject({ 'nl2charts.linking': false, 'nl2charts.schema.tables': 1 });
  });

  it('ends a rejected attempt as a non-terminal failure and repairs on the next turn', async () => {
    const { provider, seen } = scripted([
      { text: 'DROP TABLE orders' },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    const pipeline = createPipeline({ provider, maxRepairs: 1, observability: observed.options });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.attempts).toBe(2);
    expect(result.failures).toEqual(['guard']);
    expect(seen.map((request) => request.purpose)).toEqual(['generate', 'retry']);
    expect(seen[1]?.messages.at(-1)?.content).toBeTruthy();

    const repairStart = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'repair' && event.phase === 'start',
    );
    expect(repairStart?.attempt).toBe(2);
    const guardFailure = observed.failures.find((failure) => failure.stage === 'guard');
    expect(guardFailure).toMatchObject({ failureClass: 'guard', terminal: false });
    expect(guardFailure).not.toHaveProperty('errorCode');
    const guardEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'guard' && event.phase === 'end',
    );
    expect(guardEnd).toMatchObject({ status: 'error', failureClass: 'guard', terminal: false });
    const retryCall = llmEvents(observed.events)[1];
    expect(retryCall).toMatchObject({ purpose: 'retry', attempt: 2 });
  });

  it('throws an exhausted guard failure with the guard code and terminal failure event', async () => {
    const { provider } = scripted([{ text: 'DROP TABLE orders' }]);
    const observed = recorder();
    const pipeline = createPipeline({ provider, maxRepairs: 0, observability: observed.options });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_GUARD_REJECTED',
    );
    expect(observed.failures).toHaveLength(1);
    expect(observed.failures[0]).toMatchObject({
      stage: 'guard',
      failureClass: 'guard',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      terminal: true,
    });
  });

  it('reports an execute failure with its diagnosis, retries it, and records a measured row count', async () => {
    const { provider, seen } = scripted([
      { text: fenced('SELECT missing FROM orders') },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    let call = 0;
    const pipeline = createPipeline({
      provider,
      maxRepairs: 2,
      prompt: { dialect: 'sqlite' },
      execute: async () => {
        call += 1;
        if (call === 1) throw new Error('no such column: missing');
        return { rows: 2 };
      },
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.attempts).toBe(2);
    expect(seen[1]?.purpose).toBe('retry');
    const executeEvents = observed.events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'execute' && event.phase === 'end',
    );
    expect(executeEvents).toHaveLength(2);
    expect(executeEvents[0]).toMatchObject({ phase: 'end', status: 'error', terminal: false, failureClass: 'binding' });
    expect(executeEvents[0]).not.toHaveProperty('errorCode');
    expect(executeEvents[1]).toMatchObject({
      phase: 'end',
      status: 'ok',
      attrs: { 'nl2charts.rows.measured': true, 'nl2charts.rows': 2 },
    });
  });

  it('reports the engine error code on a non-terminal execute failure and measured=false when unmeasured', async () => {
    const { provider } = scripted([
      { text: fenced('SELECT region FROM orders') },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    let call = 0;
    const pipeline = createPipeline({
      provider,
      maxRepairs: 1,
      execute: async () => {
        call += 1;
        if (call === 1) throw new Nl2ChartsError('NL2C_E_ENGINE_FAILED', 'engine crashed');
        return undefined;
      },
      observability: observed.options,
    });
    await pipeline.ask({ question: 'regions', schema: SCHEMA });
    const ends = observed.events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'execute' && event.phase === 'end',
    );
    expect(ends[0]).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      terminal: false,
    });
    expect(ends[1]?.attrs).toMatchObject({ 'nl2charts.rows.measured': false });
  });

  it('throws an exhausted execute failure as NL2C_E_ENGINE_FAILED with a terminal failure event', async () => {
    const { provider } = scripted([{ text: fenced('SELECT region FROM orders') }]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      maxRepairs: 0,
      execute: async () => {
        throw new Error('interrupted');
      },
      observability: observed.options,
    });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_ENGINE_FAILED',
    );
    expect(observed.failures[0]).toMatchObject({
      stage: 'execute',
      failureClass: 'timeout',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      terminal: true,
    });
  });

  it('reports the empty-result retry turn and its nested probe execution', async () => {
    const { provider, seen } = scripted([
      { text: fenced("SELECT region FROM orders WHERE region = 'EMEA'") },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      emptyRetry: 'diagnosed',
      execute: async (sql) => ({ rows: sql.includes('WHERE') ? 0 : 3 }),
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.emptyRetry).toEqual({ fired: true, recovered: true });
    expect(seen.map((request) => request.purpose)).toEqual(['generate', 'retry']);

    const retryStart = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'start',
    );
    expect(retryStart?.attrs).toMatchObject({ 'nl2charts.retry.mode': 'diagnosed' });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd?.attrs).toMatchObject({ 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': true });
    const llm = llmEvents(observed.events)[1];
    expect(llm).toMatchObject({ purpose: 'retry', parentSpanId: retryStart?.spanId });
    const probe = observed.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'execute' && event.phase === 'end' && event.attrs?.['nl2charts.rows'] === 3,
    );
    expect(probe?.parentSpanId).toBe(retryStart?.spanId);
  });

  it('records a guard refusal of the empty-result candidate as a non-terminal failure', async () => {
    const { provider } = scripted([
      { text: fenced("SELECT region FROM orders WHERE region = 'EMEA'") },
      { text: fenced('DROP TABLE orders') },
    ]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      emptyRetry: 'diagnosed',
      execute: async () => ({ rows: 0 }),
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.sql).toContain('EMEA');
    expect(result.emptyRetry).toEqual({ fired: true, recovered: false });
    const guard = observed.failures.find((failure) => failure.stage === 'guard');
    expect(guard).toMatchObject({ failureClass: 'guard', terminal: false });
    expect(guard?.attrs).toMatchObject({ 'nl2charts.retry': 'empty' });
  });

  it('records a failing empty-result probe as a non-terminal failure and keeps the first statement', async () => {
    const { provider } = scripted([
      { text: fenced("SELECT region FROM orders WHERE region = 'EMEA'") },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    let call = 0;
    const pipeline = createPipeline({
      provider,
      emptyRetry: 'diagnosed',
      execute: async () => {
        call += 1;
        if (call === 1) return { rows: 0 };
        throw new Error('probe failed');
      },
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.sql).toContain('EMEA');
    expect(result.emptyRetry).toEqual({ fired: true, recovered: false });
    const probe = observed.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'execute' && event.phase === 'end' && event.status === 'error',
    );
    expect(probe).toMatchObject({
      failureClass: 'unknown',
      terminal: false,
      attrs: { 'nl2charts.retry': 'empty' },
    });
  });

  it('adopts a second empty-result statement that ran without a row count', async () => {
    const { provider } = scripted([
      { text: fenced("SELECT region FROM orders WHERE region = 'EMEA'") },
      { text: fenced('SELECT region FROM orders') },
    ]);
    const observed = recorder();
    let call = 0;
    const pipeline = createPipeline({
      provider,
      emptyRetry: 'blind',
      execute: async () => {
        call += 1;
        return call === 1 ? { rows: 0 } : undefined;
      },
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.sql).toBe('SELECT region FROM orders');
    expect(result.emptyRetry).toEqual({ fired: true, recovered: false });
    const probe = observed.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' &&
        event.stage === 'execute' &&
        event.phase === 'end' &&
        event.attrs?.['nl2charts.rows.measured'] === false,
    );
    expect(probe?.attrs).toMatchObject({ 'nl2charts.retry': 'empty', 'nl2charts.rows.measured': false });
  });

  it('records a provider failure during the empty-result turn as an exhausted retry', async () => {
    const { provider } = scripted([
      { text: fenced("SELECT region FROM orders WHERE region = 'EMEA'") },
      new Nl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'endpoint down'),
    ]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      emptyRetry: 'diagnosed',
      maxRepairs: 0,
      execute: async () => ({ rows: 0 }),
      observability: observed.options,
    });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_ENGINE_FAILED',
    );
    const retryError = observed.failures.find((failure) => failure.stage === 'retry');
    expect(retryError).toMatchObject({ terminal: true, errorCode: 'NL2C_E_ENGINE_FAILED' });
    expect(llmEvents(observed.events)[1]).toMatchObject({
      purpose: 'retry',
      status: 'error',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
    });
  });

  it('forwards a provider failure on the first turn as a terminal stage error', async () => {
    const { provider } = scripted([new Nl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'endpoint down')]);
    const observed = recorder();
    const pipeline = createPipeline({ provider, observability: observed.options });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const generateEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'generate' && event.phase === 'end',
    );
    expect(generateEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      terminal: true,
    });
    expect(observed.failures[0]).toMatchObject({ stage: 'generate', terminal: true });
  });

  it('records a generic provider failure as an unknown failure class without a code', async () => {
    const { provider } = scripted([new Error('connection reset')]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      interpret: true,
      observability: observed.options,
    });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toThrow('connection reset');
    const interpretEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'interpret' && event.phase === 'end',
    );
    expect(interpretEnd).toMatchObject({ status: 'error', failureClass: 'unknown', terminal: true });
    expect(interpretEnd).not.toHaveProperty('errorCode');
  });

  it('records an audit provider failure as a terminal audit stage error', async () => {
    const { provider } = scripted([
      { text: fenced('SELECT region FROM orders') },
      new Nl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'endpoint down'),
    ]);
    const observed = recorder();
    const pipeline = createPipeline({ provider, audit: 'conditions', observability: observed.options });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const auditEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'audit' && event.phase === 'end',
    );
    expect(auditEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      terminal: true,
    });
  });

  it('records a grounding failure as a terminal ground stage error', async () => {
    const { provider } = scripted([{ text: fenced("SELECT region FROM orders WHERE region = 'emea'") }]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      readColumnValues: () => Promise.reject(new Error('catalog read failed')),
      observability: observed.options,
    });
    await expect(pipeline.ask({ question: 'regions in emea', schema: SCHEMA })).rejects.toThrow('catalog read failed');
    const groundEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'ground' && event.phase === 'end',
    );
    expect(groundEnd).toMatchObject({ status: 'error', failureClass: 'unknown', terminal: true });
  });

  it('records grounding substitutions when the data settles a literal', async () => {
    const { provider } = scripted([{ text: fenced("SELECT region FROM orders WHERE region = 'emea'") }]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      readColumnValues: () => Promise.resolve(['EMEA', 'APAC']),
      execute: async () => ({ rows: 1 }),
      observability: observed.options,
    });
    const result = await pipeline.ask({ question: 'regions in emea', schema: SCHEMA });
    expect(result.grounding).toEqual({ substitutions: 1, refused: 0 });
    const groundEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'ground' && event.phase === 'end',
    );
    expect(groundEnd?.attrs).toMatchObject({
      'nl2charts.ground.substitutions': 1,
      'nl2charts.ground.refused': 0,
    });
  });

  it('records cap-strip and null-order rewrites as ok rewrite stages', async () => {
    const { provider } = scripted([
      { text: fenced('SELECT id FROM orders LIMIT 3') },
      { text: fenced('SELECT id FROM orders ORDER BY revenue ASC LIMIT 1') },
    ]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      prompt: { dialect: 'sqlite' },
      observability: observed.options,
    });
    const first = await pipeline.ask({ question: 'list the orders', schema: SCHEMA });
    expect(first.capStripped).toBe('3');
    expect(first.sql).toBe('SELECT id FROM orders');
    const second = await pipeline.ask({ question: 'which order has revenue', schema: SCHEMA });
    expect(second.nullOrderGuarded).toBe('revenue');
    const rewrites = observed.events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'rewrite' && event.phase === 'end',
    );
    expect(rewrites.map((event) => event.attrs?.['nl2charts.rewrite'])).toEqual(['cap-strip', 'null-order']);
    expect(rewrites.every((event) => event.status === 'ok' && event.attrs?.['nl2charts.rewrite.fired'] === true)).toBe(true);
  });

  it('refuses a non-numeric aggregate through a terminal guard span with details', async () => {
    const { provider } = scripted([{ text: fenced('SELECT AVG(priority) FROM tickets') }]);
    const observed = recorder();
    const pipeline = createPipeline({ provider, observability: observed.options });
    await expect(pipeline.ask({ question: 'average priority', schema: TICKETS })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_GUARD_REJECTED',
    );
    const aggregate = observed.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'guard' && event.phase === 'end' && event.status === 'error',
    );
    expect(aggregate).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
      terminal: true,
      attrs: {
        'nl2charts.guard.reason': 'non-numeric-aggregate',
        'nl2charts.guard.function': 'avg',
        'nl2charts.guard.column': 'tickets.priority',
      },
    });
    expect(observed.failures[0]).toMatchObject({ stage: 'guard', terminal: true });
  });

  it('records a failing prompt stage when prompt assembly throws', async () => {
    const { provider } = scripted([{ text: fenced('SELECT region FROM orders') }]);
    const observed = recorder();
    const pipeline = createPipeline({
      provider,
      prompt: { template: 'macsql-bird', userLeadOnly: true },
      observability: observed.options,
    });
    await expect(pipeline.ask({ question: 'regions', schema: SCHEMA })).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && error.message.length > 0,
    );
    const promptEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'prompt' && event.phase === 'end',
    );
    expect(promptEnd?.status).toBe('error');
    expect(promptEnd?.terminal).toBe(true);
  });

  it('keeps generating when an observability listener throws', async () => {
    const { provider } = scripted([{ text: fenced('SELECT region FROM orders') }]);
    const pipeline = createPipeline({
      provider,
      execute: async () => ({ rows: 1 }),
      observability: {
        onEvent: () => {
          throw new Error('listener down');
        },
        onFailure: () => {
          throw new Error('failure listener down');
        },
      },
    });
    const result = await pipeline.ask({ question: 'regions', schema: SCHEMA });
    expect(result.sql).toBe('SELECT region FROM orders');
  });
});

const GRAPH: GraphSchema = {
  name: 'cinema',
  labels: ['Director', 'Film', 'Country'],
  relationshipTypes: ['directed', 'filmedIn'],
  relationshipEnds: [
    { type: 'directed', from: 'Director', to: 'Film' },
    { type: 'filmedIn', from: 'Film', to: 'Country' },
  ],
  properties: [
    { name: 'fullName', numeric: false },
    { name: 'title', numeric: false },
    { name: 'name', numeric: false },
  ],
};

const ONTO: OntologySchema = {
  name: 'concert_singer',
  classes: ['http://ex/concert', 'http://ex/stadium'],
  predicates: [
    { name: 'http://ex/concert#name', numeric: false },
    { name: 'http://ex/stadium#city', numeric: false },
  ],
};

const QUESTION = 'Which directors made films that were filmed in more than one country?';
const FIRST = 'MATCH (d:Director)-[:directed]->(f:Film)-[:filmedIn]->(c:Country) RETURN d.fullName, f.title';
const SECOND = 'MATCH (d:Director)-[:directed]->(f:Film) RETURN d.fullName';
const REVERSED = 'MATCH (d:Director)<-[:directed]-(f:Film)<-[:filmedIn]-(c:Country) RETURN d.fullName, f.title';

function graphReply(query: string, kind = 'TABLE'): string {
  return JSON.stringify({ query, kind });
}

function rows(body: readonly (readonly unknown[])[], columns: readonly string[] = ['name']): ResultEnvelope {
  return { form: 'rows', columns, rows: body };
}

function graphPort(answer: (query: string) => ResultEnvelope | Error): GraphDbPort & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    name: 'cinema',
    schema: GRAPH,
    calls,
    cypher: async (query: string) => {
      calls.push(query);
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function ontoPort(answer: (query: string) => ResultEnvelope | Error): OntologyDbPort & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    name: 'concert_singer',
    schema: ONTO,
    calls,
    sparql: async (query: string) => {
      calls.push(query);
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function graphGenerator(replies: readonly ScriptedReply[], observed?: ObservabilityOptions) {
  const scriptedProvider = scripted(replies);
  return {
    seen: scriptedProvider.seen,
    generator: createGraphLlmGenerator({
      provider: scriptedProvider.provider,
      ...(observed === undefined ? {} : { observability: observed }),
    }),
  };
}

describe('graph generator observability', () => {
  it('reports a plan call and a rewrite stage', async () => {
    const observed = recorder();
    const { generator } = graphGenerator(
      [{ text: graphReply('MATCH (f:Film)-[:directed]->(d:Director) RETURN d.fullName'), usage: { promptTokens: 9, completionTokens: 4 }, finishReason: 'stop' }],
      observed.options,
    );
    const result = await generator.plan('cypher', QUESTION, GRAPH);
    expect(result.rewrites).toContain('arrows');
    expect(stageTrail(observed.events)).toEqual([
      'generate:start:',
      'generate:end:ok',
      'rewrite:start:',
      'rewrite:end:ok',
    ]);
    const llm = llmEvents(observed.events)[0];
    expect(llm).toMatchObject({
      purpose: 'plan',
      provider: 'scripted',
      status: 'ok',
      finishReason: 'stop',
      usage: { promptTokens: 9, completionTokens: 4 },
    });
    expect(llm).not.toHaveProperty('attempt');
    const rewrite = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'rewrite' && event.phase === 'end',
    );
    expect(rewrite?.attrs).toMatchObject({ 'nl2charts.rewrites': 'arrows' });
  });

  it('reports no rewrite stage when the statement is untouched', async () => {
    const observed = recorder();
    const { generator } = graphGenerator(
      [{ text: graphReply('MATCH (d:Director)-[:directed]->(f:Film) RETURN d.fullName') }],
      observed.options,
    );
    const result = await generator.plan('cypher', QUESTION, GRAPH);
    expect(result.rewrites).toBeUndefined();
    expect(observed.events.some((event) => event.kind === 'stage' && event.stage === 'rewrite')).toBe(false);
  });

  it('reports a repair turn with attempt 2 and purpose retry', async () => {
    const observed = recorder();
    const { generator, seen } = graphGenerator(
      [{ text: graphReply('MATCH (d:Director)-[:directed]->(f:Film) RETURN d.fullName') }],
      observed.options,
    );
    await generator.plan('cypher', QUESTION, GRAPH, {
      previous: graphReply(FIRST),
      statement: FIRST,
      mode: 'diagnosed',
    });
    expect(seen[0]?.purpose).toBe('retry');
    expect(stageTrail(observed.events)[0]).toBe('repair:start:');
    const start = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.phase === 'start',
    );
    expect(start?.attempt).toBe(2);
    expect(llmEvents(observed.events)[0]).toMatchObject({ purpose: 'retry', attempt: 2 });
  });

  it('records a provider failure as a terminal stage error and rethrows LLM_UNAVAILABLE', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([new Error('connection refused')], observed.options);
    await expect(generator.plan('cypher', QUESTION, GRAPH)).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const end = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.phase === 'end',
    );
    expect(end).toMatchObject({
      stage: 'generate',
      status: 'error',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      terminal: true,
    });
    expect(observed.failures[0]).toMatchObject({ stage: 'generate', terminal: true });
  });
});

describe('graph ask observability', () => {
  it('reports validation refusals for a missing backend name and a malformed port', async () => {
    const observed = recorder();
    const allow = createGraphAsk({ ports: [], observability: observed.options });
    const none = await allow.ask(QUESTION);
    expect(none.status).toBe('REJECTED');
    expect(none.status === 'REJECTED' ? none.errorCode : '').toBe('NL2C_E_INVALID_INPUT');
    expect(observed.events.find((event): event is StageEvent => event.kind === 'stage' && event.phase === 'end')).toMatchObject({
      stage: 'validate',
      status: 'error',
      errorCode: 'NL2C_E_INVALID_INPUT',
      terminal: true,
    });

    const namedObserved = recorder();
    const one = createGraphAsk({ ports: [graphPort(() => rows([['a']]))], observability: namedObserved.options });
    const missing = await one.ask(QUESTION, { backend: 'other' });
    expect(missing.status).toBe('REJECTED');
    expect(missing.status === 'REJECTED' ? missing.errorCode : '').toBe('NL2C_E_INVALID_INPUT');

    const shapeObserved = recorder();
    const bogus = { name: 'bogus' } as unknown as GraphDbPort;
    const shape = createGraphAsk({ ports: [bogus], observability: shapeObserved.options });
    const refused = await shape.ask(QUESTION);
    expect(refused.status).toBe('REJECTED');
    expect(refused.status === 'REJECTED' ? refused.errorCode : '').toBe('NL2C_E_CONTRACT_VIOLATION');
    const end = shapeObserved.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'validate' && event.phase === 'end',
    );
    expect(end).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_CONTRACT_VIOLATION',
      terminal: true,
    });
    expect(end?.attrs?.['nl2charts.problem.count']).toBeGreaterThan(0);
  });

  it('reports plan failures for an unsupported rule question, an llm outage and a non-charted error', async () => {
    const unsupportedObserved = recorder();
    const rules = createGraphAsk({
      ports: [graphPort(() => rows([]))],
      strategy: 'rules-first',
      observability: unsupportedObserved.options,
    });
    const unsupported = await rules.ask('zzzz qqqq');
    expect(unsupported.status).toBe('REJECTED');
    expect(unsupported.status === 'REJECTED' ? unsupported.errorCode : '').toBe('NL2C_E_UNSUPPORTED_QUESTION');
    expect(unsupportedObserved.failures[0]).toMatchObject({
      stage: 'plan',
      errorCode: 'NL2C_E_UNSUPPORTED_QUESTION',
      terminal: true,
    });

    const outageObserved = recorder();
    const { generator } = graphGenerator([new Error('down')]);
    const outage = createGraphAsk({
      ports: [graphPort(() => rows([]))],
      delegate: generator,
      observability: outageObserved.options,
    });
    const outageAnswer = await outage.ask(QUESTION);
    expect(outageAnswer.status).toBe('REJECTED');
    expect(outageAnswer.status === 'REJECTED' ? outageAnswer.errorCode : '').toBe('NL2C_E_LLM_UNAVAILABLE');
    expect(outageObserved.failures[0]).toMatchObject({ stage: 'plan', errorCode: 'NL2C_E_LLM_UNAVAILABLE' });

    const rawObserved = recorder();
    const rawDelegate = {
      plan: async () => {
        throw new Error('reader bug');
      },
    };
    const raw = createGraphAsk({
      ports: [graphPort(() => rows([]))],
      delegate: rawDelegate,
      observability: rawObserved.options,
    });
    const rawAnswer = await raw.ask(QUESTION);
    expect(rawAnswer.status).toBe('REJECTED');
    expect(rawAnswer.status === 'REJECTED' ? rawAnswer.errorCode : '').toBe('NL2C_E_INVALID_INPUT');
    const rawEnd = rawObserved.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'plan' && event.phase === 'end',
    );
    expect(rawEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_INVALID_INPUT',
      terminal: true,
    });
  });

  it('reports a successful execute, classify and render with the generator llm event', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }], observed.options);
    const port = graphPort(() => rows([['Mira Kestrel', 'North']], ['director', 'country']));
    const ask = createGraphAsk({ ports: [port], delegate: generator, emptyRetry: 'off', observability: observed.options });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(stageTrail(observed.events)).toEqual([
      'validate:start:',
      'validate:end:ok',
      'plan:start:',
      'generate:start:',
      'generate:end:ok',
      'plan:end:ok',
      'execute:start:',
      'execute:end:ok',
      'classify:start:',
      'classify:end:ok',
      'render:start:',
      'render:end:ok',
    ]);
    const validateEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'validate' && event.phase === 'end',
    );
    expect(validateEnd?.attrs).toMatchObject({ 'nl2charts.backend': 'cinema' });
    const planEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'plan' && event.phase === 'end',
    );
    expect(planEnd?.attrs).toMatchObject({
      'nl2charts.generation.source': 'llm',
      'nl2charts.rewrites': 0,
    });
    const classifyEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'classify' && event.phase === 'end',
    );
    expect(classifyEnd?.attrs).toMatchObject({
      'nl2charts.kind': 'SERIES',
      'nl2charts.classify.rule': 'series-two-columns',
      'nl2charts.rows': 1,
    });
    const renderStart = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'render' && event.phase === 'start',
    );
    expect(renderStart?.attrs).toMatchObject({ 'nl2charts.kind': 'SERIES' });
    expect(llmEvents(observed.events)).toHaveLength(1);
    expect(observed.failures).toEqual([]);
  });

  it('reports an engine failure without a retry turn as a terminal execute failure', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    const ask = createGraphAsk({
      ports: [graphPort(() => new Error('engine refused'))],
      delegate: generator,
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_ENGINE_FAILED');
    const executeEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'execute' && event.phase === 'end',
    );
    expect(executeEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      failureClass: 'unknown',
      terminal: true,
    });
    expect(observed.failures[0]).toMatchObject({ stage: 'execute', terminal: true });
  });

  it('nests the failure retry turn, plan and adopted execute under the retry span', async () => {
    const observed = recorder();
    const { generator, seen } = graphGenerator([
      { text: graphReply(FIRST) },
      { text: graphReply(SECOND) },
    ]);
    const port = graphPort((query) => {
      if (query === FIRST) return new Error('SyntaxError: expected relationship');
      return rows([['Mira Kestrel']]);
    });
    const ask = createGraphAsk({
      ports: [port],
      delegate: generator,
      failureRetry: 'diagnosed',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
    expect(seen).toHaveLength(2);
    expect(seen[1]?.purpose).toBe('retry');

    const retryStart = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'start',
    );
    expect(retryStart?.attrs).toMatchObject({
      'nl2charts.retry.kind': 'failure',
      'nl2charts.retry.mode': 'diagnosed',
    });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({
      status: 'ok',
      attrs: { 'nl2charts.retry.kind': 'failure', 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': true },
    });
    const nestedPlan = observed.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'plan' && event.phase === 'end' && event.parentSpanId === retryStart?.spanId,
    );
    expect(nestedPlan?.attempt).toBe(2);
    expect(nestedPlan?.attrs).toMatchObject({ 'nl2charts.generation.source': 'llm' });
    const retriedExecute = observed.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' &&
        event.stage === 'execute' &&
        event.phase === 'end' &&
        event.attrs?.['nl2charts.retry'] === true,
    );
    expect(retriedExecute?.parentSpanId).toBe(retryStart?.spanId);
    const firstExecute = observed.failures.find((failure) => failure.stage === 'execute' && failure.terminal === false);
    expect(firstExecute).toBeDefined();
    expect(observed.failures.filter((failure) => failure.terminal)).toEqual([]);
  });

  it('reports a failure-retry refusal when the second engine call also fails', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([
      { text: graphReply(FIRST) },
      { text: graphReply(SECOND) },
    ]);
    const ask = createGraphAsk({
      ports: [graphPort(() => new Error('engine refused'))],
      delegate: generator,
      failureRetry: 'diagnosed',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      terminal: true,
      attrs: { 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': false },
    });
    expect(observed.failures.filter((failure) => failure.terminal)).toHaveLength(1);
  });

  it('records a plan failure inside the failure retry as non-terminal and keeps the first refusal', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    let calls = 0;
    const flakyDelegate = {
      plan: async (...args: Parameters<typeof generator.plan>) => {
        calls += 1;
        if (calls > 1) throw new Nl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'retry endpoint down');
        return generator.plan(...args);
      },
    };
    const ask = createGraphAsk({
      ports: [graphPort(() => new Error('engine refused'))],
      delegate: flakyDelegate,
      failureRetry: 'diagnosed',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    const nestedPlan = observed.failures.find((failure) => failure.stage === 'plan');
    expect(nestedPlan).toMatchObject({
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      terminal: false,
    });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_ENGINE_FAILED',
      terminal: true,
    });
  });

  it('reports a failure-retry plan error with a generic fallback code', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    let calls = 0;
    const flakyDelegate = {
      plan: async (...args: Parameters<typeof generator.plan>) => {
        calls += 1;
        if (calls > 1) throw new Error('weird failure');
        return generator.plan(...args);
      },
    };
    const ask = createGraphAsk({
      ports: [graphPort(() => new Error('engine refused'))],
      delegate: flakyDelegate,
      failureRetry: 'diagnosed',
      observability: observed.options,
    });
    await ask.ask(QUESTION);
    const nestedPlan = observed.failures.find((failure) => failure.stage === 'plan');
    expect(nestedPlan).toMatchObject({ errorCode: 'NL2C_E_LLM_UNAVAILABLE', terminal: false });
  });

  it('ends the retry span as a terminal failure when the retried turn throws', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([
      { text: graphReply(FIRST) },
      { text: graphReply(SECOND) },
    ]);
    const port = graphPort((query) => {
      if (query === FIRST) return new Error('engine refused');
      return rows([['a', 1], ['b', 2]], ['category', 'value']);
    });
    const ask = createGraphAsk({
      ports: [port],
      delegate: generator,
      failureRetry: 'diagnosed',
      render: {
        render: () => {
          throw new Error('renderer crashed');
        },
      },
      observability: observed.options,
    });
    await expect(ask.ask(QUESTION)).rejects.toThrow('renderer crashed');
    const renderFailure = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'render' && event.phase === 'end',
    );
    expect(renderFailure).toMatchObject({
      status: 'error',
      failureClass: 'unknown',
      terminal: false,
    });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({
      status: 'error',
      failureClass: 'unknown',
      terminal: true,
    });
    expect(observed.failures.filter((failure) => failure.terminal)).toHaveLength(1);
  });

  it('reports the empty-result classification and a recovered empty retry turn', async () => {
    const observed = recorder();
    const { generator, seen } = graphGenerator([
      { text: graphReply(FIRST) },
      { text: graphReply(SECOND) },
    ]);
    const port = graphPort((query) => (query === FIRST ? rows([]) : rows([['Mira Kestrel']])));
    const ask = createGraphAsk({
      ports: [port],
      delegate: generator,
      emptyRetry: 'diagnosed',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: true });
    expect(seen).toHaveLength(2);

    const classifyErrors = observed.events.filter(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'classify' && event.phase === 'end' && event.status === 'error',
    );
    expect(classifyErrors[0]).toMatchObject({
      errorCode: 'NL2C_E_EMPTY_RESULT',
      terminal: false,
      attrs: { 'nl2charts.kind': 'EMPTY', 'nl2charts.classify.rule': 'empty-rows' },
    });
    const retryStart = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'start',
    );
    expect(retryStart?.attrs).toMatchObject({ 'nl2charts.retry.kind': 'empty', 'nl2charts.retry.mode': 'diagnosed' });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({
      status: 'ok',
      attrs: { 'nl2charts.retry.kind': 'empty', 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': true },
    });
    expect(observed.failures.filter((failure) => failure.terminal)).toEqual([]);
  });

  it('reports a terminal empty refusal when the empty retry is switched off', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    const ask = createGraphAsk({
      ports: [graphPort(() => rows([]))],
      delegate: generator,
      emptyRetry: 'off',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_EMPTY_RESULT');
    const classifyEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'classify' && event.phase === 'end',
    );
    expect(classifyEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_EMPTY_RESULT',
      terminal: true,
    });
    expect(observed.failures[0]).toMatchObject({ stage: 'classify', terminal: true });
  });

  it('reports a second empty result as a non-terminal classify failure terminated by the retry span', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([
      { text: graphReply(FIRST) },
      { text: graphReply(SECOND) },
    ]);
    const ask = createGraphAsk({
      ports: [graphPort(() => rows([]))],
      delegate: generator,
      emptyRetry: 'diagnosed',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    const classifyErrors = observed.events.filter(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'classify' && event.phase === 'end' && event.status === 'error',
    );
    expect(classifyErrors).toHaveLength(2);
    expect(classifyErrors[0]?.terminal).toBe(false);
    expect(classifyErrors[1]?.terminal).toBe(false);
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_EMPTY_RESULT',
      terminal: true,
      attrs: { 'nl2charts.retry.fired': true, 'nl2charts.retry.recovered': false },
    });
  });

  it('records a plan failure inside the empty retry as non-terminal with generic fallback code', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    let calls = 0;
    const flakyDelegate = {
      plan: async (...args: Parameters<typeof generator.plan>) => {
        calls += 1;
        if (calls > 1) throw new Error('retry endpoint down');
        return generator.plan(...args);
      },
    };
    const ask = createGraphAsk({
      ports: [graphPort(() => rows([]))],
      delegate: flakyDelegate,
      emptyRetry: 'diagnosed',
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.evidence.retry).toEqual({ fired: true, recovered: false });
    const nestedPlan = observed.failures.find((failure) => failure.stage === 'plan');
    expect(nestedPlan).toMatchObject({ errorCode: 'NL2C_E_LLM_UNAVAILABLE', terminal: false });
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({ status: 'error', errorCode: 'NL2C_E_EMPTY_RESULT', terminal: true });
  });

  it('ends the empty retry span as terminal when the retried turn throws', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([
      { text: graphReply(FIRST) },
      { text: graphReply(SECOND) },
    ]);
    const port = graphPort((query) => (query === FIRST ? rows([]) : rows([['a', 1], ['b', 2]], ['category', 'value'])));
    const ask = createGraphAsk({
      ports: [port],
      delegate: generator,
      emptyRetry: 'diagnosed',
      render: {
        render: () => {
          throw new Error('draw failed');
        },
      },
      observability: observed.options,
    });
    await expect(ask.ask(QUESTION)).rejects.toThrow('draw failed');
    const retryEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'retry' && event.phase === 'end',
    );
    expect(retryEnd).toMatchObject({ status: 'error', failureClass: 'unknown', terminal: true });
  });

  it('reports malformed envelopes as a terminal classify contract violation', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    const ask = createGraphAsk({
      ports: [graphPort(() => ({ form: 'rows' }) as unknown as ResultEnvelope)],
      delegate: generator,
      observability: observed.options,
    });
    const answer = await ask.ask(QUESTION);
    expect(answer.status).toBe('REJECTED');
    expect(answer.status === 'REJECTED' ? answer.errorCode : '').toBe('NL2C_E_CONTRACT_VIOLATION');
    const classifyEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'classify' && event.phase === 'end',
    );
    expect(classifyEnd).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_CONTRACT_VIOLATION',
      terminal: true,
    });
    expect(typeof classifyEnd?.attrs?.['nl2charts.problem.count']).toBe('number');
  });

  it('reports render errors and renders an image when the host supplies one', async () => {
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(FIRST) }]);
    const imageAsk = createGraphAsk({
      ports: [graphPort(() => rows([['a', 1], ['b', 2]], ['category', 'value']))],
      delegate: generator,
      render: { render: () => 'data:image/png;base64,AAAA' },
      observability: observed.options,
    });
    const answer = await imageAsk.ask(QUESTION);
    expect(answer.status).toBe('OK');
    expect(answer.status === 'OK' ? answer.image : undefined).toBe('data:image/png;base64,AAAA');
    const renderEnd = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'render' && event.phase === 'end',
    );
    expect(renderEnd?.attrs).toMatchObject({ 'nl2charts.image': true });

    const failObserved = recorder();
    const { generator: gen2 } = graphGenerator([{ text: graphReply(FIRST) }]);
    const failing = createGraphAsk({
      ports: [graphPort(() => rows([['a', 1]], ['category', 'value']))],
      delegate: gen2,
      render: {
        render: () => {
          throw new Error('canvas missing');
        },
      },
      observability: failObserved.options,
    });
    await expect(failing.ask(QUESTION)).rejects.toThrow('canvas missing');
    const renderFail = failObserved.failures.find((failure) => failure.stage === 'render');
    expect(renderFail).toMatchObject({ failureClass: 'unknown', terminal: true });
  });

  it('reports the arrow probe rewrite, adopted or not', async () => {
    const adoptedObserved = recorder();
    const { generator: genA } = graphGenerator([{ text: graphReply(FIRST) }]);
    const portA = graphPort((query) => (query === REVERSED ? rows([['Mira Kestrel', 'North']], ['director', 'country']) : rows([])));
    const askA = createGraphAsk({
      ports: [portA],
      delegate: genA,
      arrowProbe: true,
      emptyRetry: 'off',
      observability: adoptedObserved.options,
    });
    const adopted = await askA.ask(QUESTION);
    expect(adopted.status).toBe('OK');
    expect(adopted.evidence.rewrites).toEqual(['arrow-probe']);
    const rewriteA = adoptedObserved.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'rewrite' && event.phase === 'end',
    );
    expect(rewriteA).toMatchObject({
      status: 'ok',
      attrs: { 'nl2charts.rewrite': 'arrow-probe', 'nl2charts.rewrite.adopted': true },
    });
    const nestedExecute = adoptedObserved.events.find(
      (event): event is StageEvent =>
        event.kind === 'stage' && event.stage === 'execute' && event.phase === 'start' && event.parentSpanId !== undefined,
    );
    expect(nestedExecute?.attrs).toMatchObject({ 'nl2charts.mechanism': 'arrow-probe' });

    const declinedObserved = recorder();
    const { generator: genB } = graphGenerator([{ text: graphReply(FIRST) }]);
    const askB = createGraphAsk({
      ports: [graphPort((query) => (query === REVERSED ? rows([]) : rows([])))],
      delegate: genB,
      arrowProbe: true,
      emptyRetry: 'off',
      observability: declinedObserved.options,
    });
    await askB.ask(QUESTION);
    const rewriteB = declinedObserved.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'rewrite' && event.phase === 'end',
    );
    expect(rewriteB?.attrs).toMatchObject({ 'nl2charts.rewrite.adopted': false });

    const errorObserved = recorder();
    const { generator: genC } = graphGenerator([{ text: graphReply(FIRST) }]);
    const askC = createGraphAsk({
      ports: [
        graphPort((query) => {
          if (query === REVERSED) return new Error('reversed refused');
          return rows([]);
        }),
      ],
      delegate: genC,
      arrowProbe: true,
      emptyRetry: 'off',
      observability: errorObserved.options,
    });
    await askC.ask(QUESTION);
    const rewriteC = errorObserved.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'rewrite' && event.phase === 'end',
    );
    expect(rewriteC?.attrs).toMatchObject({ 'nl2charts.rewrite.adopted': false });
  });

  it('reports the vocabulary repair rewrite on an ontology port', async () => {
    const written =
      'PREFIX c: <http://ex/concert#> SELECT ?name WHERE { ?concert a c:concert . ?concert c:name ?name }';
    const repaired =
      'PREFIX c: <http://ex/concert#> SELECT ?name WHERE { ?concert a <http://ex/concert> . ?concert c:name ?name }';
    const observed = recorder();
    const { generator } = graphGenerator([{ text: graphReply(written) }]);
    const port = ontoPort((query) => {
      if (query === written) return rows([]);
      return rows([['A']]);
    });
    const ask = createGraphAsk({
      ports: [port],
      delegate: generator,
      emptyRetry: 'off',
      observability: observed.options,
    });
    const answer = await ask.ask('which concert names are there');
    expect(answer.status).toBe('OK');
    expect(answer.status === 'OK' ? answer.evidence.vocabularyRepair?.length : 0).toBeGreaterThan(0);
    const rewrite = observed.events.find(
      (event): event is StageEvent => event.kind === 'stage' && event.stage === 'rewrite' && event.phase === 'end',
    );
    expect(rewrite).toMatchObject({
      status: 'ok',
      attrs: { 'nl2charts.rewrite': 'vocabulary-repair', 'nl2charts.rewrite.adopted': true },
    });
    expect(port.calls).toEqual([written, repaired]);
  });
});

describe('http provider transport observability', () => {
  const okBody = JSON.stringify({
    model: 'm',
    choices: [{ message: { content: 'SELECT 1' } }],
    usage: { prompt_tokens: 2, completion_tokens: 1 },
  });

  function response(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }

  it('emits one ok transport event per successful attempt', async () => {
    const observed = recorder();
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      fetchImpl: (async () => response(okBody)) as typeof fetch,
      observability: observed.options,
    });
    const result = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(result.text).toBe('SELECT 1');
    const events = transportEvents(observed.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'transport',
      attempt: 1,
      maxAttempts: 1,
      status: 'ok',
      httpStatus: 200,
      retrying: false,
      attrs: { 'nl2charts.transport.bytes': okBody.length },
    });
    expect(events[0]?.terminal).toBeUndefined();
  });

  it('reports a retried rate-limited attempt and the succeeding attempt', async () => {
    const observed = recorder();
    const statuses = [429, 200];
    let call = 0;
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => {
        const status = statuses[call] ?? 200;
        call += 1;
        return response(status === 200 ? okBody : '{}', status);
      }) as typeof fetch,
      observability: observed.options,
    });
    await provider.complete({ messages: [] });
    const events = transportEvents(observed.events);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      attempt: 1,
      maxAttempts: 2,
      status: 'error',
      httpStatus: 429,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      terminal: false,
    });
    expect(events[1]).toMatchObject({ attempt: 2, status: 'ok', httpStatus: 200 });
  });

  it('marks the last retry exhaustion as terminal', async () => {
    const observed = recorder();
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => response('{}', 503)) as typeof fetch,
      observability: observed.options,
    });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const events = transportEvents(observed.events);
    expect(events.map((event) => ({ attempt: event.attempt, retrying: event.retrying, terminal: event.terminal }))).toEqual([
      { attempt: 1, retrying: true, terminal: false },
      { attempt: 2, retrying: false, terminal: true },
    ]);
  });

  it('reports a 4xx refusal as NL2C_E_LLM_REJECTED without retrying', async () => {
    const observed = recorder();
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 3,
      retryDelayMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => response('{"error":{"message":"bad model"}}', 400)) as typeof fetch,
      observability: observed.options,
    });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_REJECTED',
    );
    const events = transportEvents(observed.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      httpStatus: 400,
      errorCode: 'NL2C_E_LLM_REJECTED',
      retrying: false,
      terminal: true,
    });
  });

  it('reports a non-JSON body as an invalid response and does not retry', async () => {
    const observed = recorder();
    let calls = 0;
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls += 1;
        return response('not-json');
      }) as typeof fetch,
      observability: observed.options,
    });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_INVALID_RESPONSE',
    );
    expect(calls).toBe(1);
    const events = transportEvents(observed.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: 'error',
      httpStatus: 200,
      errorCode: 'NL2C_E_LLM_INVALID_RESPONSE',
      retrying: false,
      terminal: true,
    });
  });

  it('reports a transport exception per attempt and retries it until the last attempt', async () => {
    const observed = recorder();
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
      observability: observed.options,
    });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const events = transportEvents(observed.events);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ attempt: 1, retrying: true, terminal: false, errorCode: 'NL2C_E_LLM_UNAVAILABLE' });
    expect(events[0]).not.toHaveProperty('attrs');
    expect(events[1]).toMatchObject({ attempt: 2, retrying: false, terminal: true });
  });

  it('marks a timed-out attempt with the timedOut attribute and reports undefined fetches', async () => {
    const timeoutObserved = recorder();
    const hanging = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 1,
      timeoutMs: 5,
      observability: timeoutObserved.options,
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch;
    try {
      await expect(hanging.complete({ messages: [] })).rejects.toSatisfy(
        (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    const timeoutEvent = transportEvents(timeoutObserved.events)[0];
    expect(timeoutEvent).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: false,
      terminal: true,
      attrs: { 'nl2charts.transport.timedOut': true },
    });

    const undefinedObserved = recorder();
    const nothing = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 1,
      fetchImpl: (async () => undefined) as unknown as typeof fetch,
      observability: undefinedObserved.options,
    });
    await expect(nothing.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const nothingEvent = transportEvents(undefinedObserved.events)[0];
    expect(nothingEvent).toMatchObject({
      status: 'error',
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: false,
      terminal: true,
    });
    expect(nothingEvent).not.toHaveProperty('httpStatus');
  });

  it('marks a caller-aborted call as terminal and unretried', async () => {
    const observed = recorder();
    const controller = new AbortController();
    const provider = createHttpProvider({
      baseUrl: 'http://endpoint.test/v1',
      model: 'm',
      retries: 3,
      retryDelayMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => {
        controller.abort();
        throw new Error('aborted');
      }) as typeof fetch,
      observability: observed.options,
    });
    await expect(provider.complete({ messages: [] }, { signal: controller.signal })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
    const events = transportEvents(observed.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ retrying: false, terminal: true });
  });
});
