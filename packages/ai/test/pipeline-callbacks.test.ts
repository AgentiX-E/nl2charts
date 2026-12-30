import { describe, expect, it } from 'vitest';
import { formatTraceparent } from '@agentix-e/nl2charts-spec';
import type {
  ObservabilityEvent,
  PipelineCallbacks,
  PipelineNode,
  PromptBlock,
  ValidationEvent,
} from '@agentix-e/nl2charts-spec';
import { buildAskMessages, buildSqlPrompt, createPipeline } from '../src/pipeline.js';
import type { LlmProvider, LlmRequest } from '../src/provider.js';

const schema = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
    ],
  },
];

function scripted(responses: readonly string[]): { provider: LlmProvider; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let index = 0;
  return {
    requests,
    provider: {
      id: 'scripted',
      model: 'scripted-model',
      complete: async (request) => {
        requests.push({ ...request, messages: [...request.messages] });
        const text = responses[Math.min(index, responses.length - 1)] ?? '';
        index += 1;
        return { text, model: 'scripted-model', usage: { promptTokens: 10, completionTokens: 5 } };
      },
    },
  };
}

interface RecordedNode {
  readonly node: PipelineNode;
  readonly phase: 'start' | 'end';
  readonly traceId: string;
  readonly spanId: string;
  readonly attempt?: number;
  readonly payload: Record<string, unknown>;
  readonly status?: string;
  readonly errorCode?: string;
}

function recorder(): {
  callbacks: PipelineCallbacks;
  nodes: RecordedNode[];
  traces: Record<string, unknown>[];
  validations: ValidationEvent[];
  results: Record<string, unknown>[];
  errors: Record<string, unknown>[];
} {
  const nodes: RecordedNode[] = [];
  const traces: Record<string, unknown>[] = [];
  const validations: ValidationEvent[] = [];
  const results: Record<string, unknown>[] = [];
  const errors: Record<string, unknown>[] = [];
  const nodeHooks: Record<string, readonly ((ctx: never, phase: 'start' | 'end') => void)[]> = {};
  for (const node of [
    'request',
    'validate',
    'interpret',
    'plan',
    'prompt',
    'generate',
    'guard',
    'execute',
    'diagnose',
    'repair',
    'rewrite',
    'ground',
    'audit',
    'retry',
  ]) {
    const hook = (ctx: never, phase: 'start' | 'end') => {
      const typed = ctx as {
        node: PipelineNode;
        traceId: string;
        spanId: string;
        attempt?: number;
        payload: Record<string, unknown>;
        status?: string;
        errorCode?: string;
      };
      nodes.push({
        node: typed.node,
        phase,
        traceId: typed.traceId,
        spanId: typed.spanId,
        ...(typed.attempt === undefined ? {} : { attempt: typed.attempt }),
        payload: typed.payload,
        ...(typed.status === undefined ? {} : { status: typed.status }),
        ...(typed.errorCode === undefined ? {} : { errorCode: typed.errorCode }),
      });
    };
    nodeHooks[node] = [hook];
  }
  const callbacks: PipelineCallbacks = {
    trace: {
      start: (ctx) => traces.push({ phase: 'start', traceId: ctx.traceId, surface: ctx.surface, dimensions: ctx.dimensions }),
      end: (ctx) =>
        traces.push({
          phase: 'end',
          traceId: ctx.traceId,
          status: ctx.status,
          ...(ctx.errorCode === undefined ? {} : { errorCode: ctx.errorCode }),
        }),
    },
    observe: {
      node: nodeHooks as never,
      validation: (event) => validations.push(event),
      result: (ctx) => results.push(ctx as unknown as Record<string, unknown>),
      error: (ctx) => errors.push(ctx as unknown as Record<string, unknown>),
    },
  };
  return { callbacks, nodes, traces, validations, results, errors };
}

describe('pipeline callbacks, validation and prompt seams', () => {
  it('emits trace lifecycle, paired nodes and a result callback for a successful ask', async () => {
    const { callbacks, nodes, traces, validations, results } = recorder();
    const { provider, requests } = scripted(['SELECT COUNT(*) FROM orders']);
    const pipeline = createPipeline({
      provider,
      callbacks,
      dimensions: { 'app.tenant': 'acme' },
      observability: { onEvent: () => undefined },
    });
    const answer = await pipeline.ask({
      question: 'How many orders?',
      schema,
      dimensions: { 'app.route': '/ask' },
    });
    expect(answer.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traces[0]).toMatchObject({ phase: 'start', surface: 'ask' });
    expect(traces[0]?.dimensions).toEqual({ 'app.route': '/ask', 'app.tenant': 'acme' });
    expect(traces[1]).toMatchObject({ phase: 'end', status: 'ok' });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ traceId: answer.traceId, sql: 'SELECT COUNT(*) FROM orders', attempts: 1 });

    for (const node of ['request', 'prompt', 'generate', 'guard']) {
      const entries = nodes.filter((entry) => entry.node === node);
      expect(entries.map((entry) => entry.phase)).toEqual(['start', 'end']);
    }
    expect(nodes.filter((entry) => entry.node === 'validate').map((entry) => entry.phase)).toEqual([
      'start',
      'end',
      'start',
      'end',
    ]);
    const guardEnd = nodes.find((entry) => entry.node === 'guard' && entry.phase === 'end');
    expect(guardEnd?.payload).toMatchObject({ ok: true });
    // The provider call carries the active W3C traceparent.
    expect(requests[0]?.trace?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(requests[0]?.trace?.traceparent?.slice(3, 35)).toBe(answer.traceId);
    // Both validators ran and passed.
    expect(validations.map((event) => `${event.validator}:${event.ok}`)).toEqual([
      'llm.reply_shape:true',
      'sql.guard:true',
    ]);
    // No prompt bytes leaked into node payloads.
    expect(JSON.stringify(nodes)).not.toContain('You translate questions');
  });

  it('runs interpret and plan nodes and reports empty-parse validation warnings', async () => {
    const { callbacks, nodes, validations } = recorder();
    const { provider } = scripted(['', '  ', 'SELECT 1 FROM orders']);
    const pipeline = createPipeline({
      provider,
      callbacks,
      interpret: true,
      plan: true,
      observability: { onEvent: () => undefined },
    });
    await pipeline.ask({ question: 'How many orders?', schema });
    expect(nodes.filter((entry) => entry.node === 'interpret').map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(nodes.filter((entry) => entry.node === 'plan').map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(validations.filter((event) => event.validator === 'llm.interpret' && !event.ok)).toHaveLength(1);
    expect(validations.filter((event) => event.validator === 'llm.plan' && !event.ok)).toHaveLength(1);
  });

  it('injects prompt.augment blocks only when non-empty and keeps the baseline bytes otherwise', async () => {
    const plain = buildSqlPrompt('How many orders?', schema);
    const block: PromptBlock = { heading: 'Recall', text: 'rule A\nrule B' };
    const augmented = buildSqlPrompt('How many orders?', schema, { blocks: [block] });
    expect(augmented).toBe(plain.replace('Question: How many orders?', '## Recall\n\n> rule A\n> rule B\nQuestion: How many orders?'));
    for (const blocks of [[], [{ heading: ' ', text: 'x' }], [{ heading: 'H', text: '   ' }]]) {
      expect(buildSqlPrompt('How many orders?', schema, { blocks })).toBe(plain);
    }
    expect(buildAskMessages({ question: 'How many orders?', schema, blocks: [block] }).messages[0]?.content).toContain(
      '## Recall\n\n> rule A\n> rule B',
    );

    const seen: unknown[] = [];
    const { provider, requests } = scripted(['SELECT COUNT(*) FROM orders']);
    const pipeline = createPipeline({
      provider,
      callbacks: {
        prompt: {
          augment: (ctx) => {
            seen.push({ question: ctx.question, attempt: ctx.attempt, phase: ctx.phase, traceId: ctx.traceId });
            return { blocks: [block], source: 'host' };
          },
        },
      },
    });
    await pipeline.ask({ question: 'How many orders?', schema });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ question: 'How many orders?', attempt: 1, phase: 'generate' });
    expect(requests[0]?.messages[0]?.content).toContain('## Recall\n\n> rule A\n> rule B');
  });

  it('leaves the prompt byte-identical for absent, empty, invalid and timed-out prompt.augment', async () => {
    const run = async (callbacks?: PipelineCallbacks): Promise<LlmRequest[]> => {
      const { provider, requests } = scripted(['SELECT COUNT(*) FROM orders']);
      const pipeline = createPipeline({ provider, ...(callbacks === undefined ? {} : { callbacks }) });
      await pipeline.ask({ question: 'How many orders?', schema });
      return requests;
    };
    const baseline = await run();
    expect(baseline[0]?.messages).toEqual((await run({ prompt: { augment: () => undefined } }))[0]?.messages);
    expect(baseline[0]?.messages).toEqual((await run({ prompt: { augment: () => ({ blocks: [] }) } }))[0]?.messages);
    expect(baseline[0]?.messages).toEqual(
      (await run({ prompt: { augment: () => ({ blocks: [{ heading: '', text: 'x' }] }) } }))[0]?.messages,
    );
    expect(baseline[0]?.messages).toEqual(
      (await run({ prompt: { augment: () => ({ bogus: true }) as never } }))[0]?.messages,
    );
    expect(baseline[0]?.messages).toEqual(
      (
        await run({
          prompt: {
            augment: () => {
              throw new Error('down');
            },
          },
        })
      )[0]?.messages,
    );
    expect(baseline[0]?.messages).toEqual(
      (
        await run({
          prompt: { augment: async () => new Promise((resolve) => setTimeout(() => resolve({ blocks: [{ heading: 'H', text: 'late' }] }), 50)) },
          timeoutMs: 5,
        })
      )[0]?.messages,
    );
  });

  it('reports callback errors as events without changing the answer', async () => {
    const events: ObservabilityEvent[] = [];
    const { provider } = scripted(['SELECT COUNT(*) FROM orders']);
    const pipeline = createPipeline({
      provider: provider as LlmProvider,
      callbacks: {
        trace: {
          start: () => {
            throw new Error('host down');
          },
        },
        prompt: {
          augment: () => {
            throw new Error('augment down');
          },
        },
      },
      observability: { onEvent: (event) => events.push(event) },
    });
    const answer = await pipeline.ask({ question: 'How many orders?', schema });
    expect(answer.sql).toBe('SELECT COUNT(*) FROM orders');
    const callbackEvents = events.filter((event) => event.kind === 'callback');
    expect(callbackEvents.map((event) => event.hook)).toEqual(['trace.start', 'prompt.augment']);
    expect(callbackEvents.every((event) => event.traceId === answer.traceId)).toBe(true);
  });

  it('appends repair.hint after a failure, merges with legacy recallOnFailure, and keeps repair bytes stable otherwise', async () => {
    const responses = ['DELETE FROM orders', 'SELECT COUNT(*) FROM orders'];
    const baseline = scripted(responses);
    await createPipeline({ provider: baseline.provider, maxRepairs: 2 }).ask({ question: 'How many orders?', schema });
    const baselineRepair = baseline.requests[1]?.messages.at(-1)?.content;

    const legacy = scripted(responses);
    const legacyOnly = await createPipeline({
      provider: legacy.provider,
      maxRepairs: 2,
      recallOnFailure: async () => {
        throw new Error('down');
      },
    }).ask({ question: 'How many orders?', schema });
    expect(legacyOnly.sql).toBe('SELECT COUNT(*) FROM orders');
    expect(legacy.requests[1]?.messages).toEqual(baseline.requests[1]?.messages);

    for (const hint of [
      undefined,
      () => undefined,
      () => '   ',
      () => ({
        block: {
          heading: '',
          text: 'no heading',
        },
      }),
      async () => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 30)),
    ] as const) {
      const scriptedRun = scripted(responses);
      await createPipeline({
        provider: scriptedRun.provider,
        maxRepairs: 2,
        callbacks: { repair: { hint }, timeoutMs: 5 },
      }).ask({ question: 'How many orders?', schema });
      expect(scriptedRun.requests[1]?.messages).toEqual(baseline.requests[1]?.messages);
    }

    const combined = scripted(responses);
    const contexts: Record<string, unknown>[] = [];
    await createPipeline({
      provider: combined.provider,
      maxRepairs: 2,
      recallOnFailure: () => 'legacy block',
      callbacks: {
        repair: {
          hint: (ctx) => {
            contexts.push({
              phase: ctx.phase,
              attempt: ctx.attempt,
              failureClass: ctx.failureClass,
              question: ctx.question,
              diagnosis: ctx.diagnosis,
            });
            return { block: { heading: 'Recall', text: 'rule B' }, source: 'host' };
          },
        },
      },
    }).ask({ question: 'How many orders?', schema });
    expect(contexts[0]).toMatchObject({
      phase: 'repair',
      attempt: 1,
      failureClass: 'guard',
      question: 'How many orders?',
    });
    expect(typeof contexts[0]?.diagnosis).toBe('string');
    const repair = combined.requests[1]?.messages.at(-1)?.content ?? '';
    expect(repair).toContain('legacy block');
    expect(repair).toContain('## Recall\n\n> rule B');
    expect(repair.indexOf('legacy block')).toBeLessThan(repair.indexOf('## Recall'));
    expect(baselineRepair).not.toContain('legacy block');
  });

  it('inherits traceparent, reports terminal guard failures once, and keeps callbacks isolated', async () => {
    const { callbacks, traces, errors, validations } = recorder();
    const { provider } = scripted(['DROP TABLE orders', 'DROP TABLE orders']);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 0,
      callbacks,
      observability: { onEvent: () => undefined },
    });
    const traceparent = formatTraceparent('c'.repeat(32), 'd'.repeat(16));
    await expect(
      pipeline.ask({ question: 'How many orders?', schema, traceparent }),
    ).rejects.toMatchObject({ code: 'NL2C_E_GUARD_REJECTED' });
    expect(traces[0]).toMatchObject({ traceId: 'c'.repeat(32), phase: 'start' });
    expect(traces.find((entry) => entry.phase === 'end')).toMatchObject({ status: 'refused', errorCode: 'NL2C_E_GUARD_REJECTED' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ status: 'refused', errorCode: 'NL2C_E_GUARD_REJECTED' });
    expect(validations.map((event) => `${event.validator}:${event.ok}`)).toEqual([
      'llm.reply_shape:true',
      'sql.guard:false',
    ]);
  });

  it('wires execute, ground, rewrite, audit and retry nodes with bounded payloads', async () => {
    const { callbacks, nodes, traces } = recorder();
    const { provider } = scripted(['SELECT id FROM orders LIMIT 5', 'SELECT id FROM orders']);
    const pipeline = createPipeline({
      provider,
      callbacks,
      observability: { onEvent: () => undefined },
      execute: async () => ({ rows: 0 }),
      readColumnValues: async () => undefined,
      emptyRetry: 'blind',
    });
    const answer = await pipeline.ask({ question: 'How many orders?', schema });
    expect(answer.sql).toBe('SELECT id FROM orders');
    for (const node of ['execute', 'ground', 'retry']) {
      expect(nodes.filter((entry) => entry.node === node).map((entry) => entry.phase)).toEqual(['start', 'end']);
    }
    expect(nodes.some((entry) => entry.node === 'rewrite' && entry.phase === 'end')).toBe(true);
    expect(traces.find((entry) => entry.phase === 'end')).toMatchObject({ status: 'ok' });
  });
});
