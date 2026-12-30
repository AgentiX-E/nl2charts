import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import { createMicrogliaBridge } from './bridge.js';
import { createMicrogliaPromptCallbacks } from './recall.js';
import type { MicrogliaHost, MicrogliaKnowledgePack } from './bridge.js';
import type { ErrorCode, FailureClass, FailureEvent } from '@agentix-e/nl2charts-spec';

/**
 * Host-side compatibility fixture. It runs the `./bridge.js` connector against the real
 * `@agentix-e/microglia` package linked from the sibling checkout (`../microglia/packages/microglia`,
 * built), not a stand-in: the bridge's structural contract is only worth anything if the actual
 * facade satisfies it, the actual store persists the runs, and the actual distiller turns the
 * outcomes into a pack the bridge then recalls. Nothing in a published package imports the bridge;
 * this test enters the CI gate suite through the test glob in `vitest.config.ts`.
 */
const MICROGLIA_PACKAGE = process.env.MICROGLIA_PACKAGE ?? resolve(process.cwd(), '../microglia/packages/microglia');

interface MgRun {
  complete(output: unknown, meta?: Record<string, unknown>): Promise<unknown>;
  outcome(ok: boolean, code?: string, detail?: string, options?: Record<string, unknown>): Promise<unknown>;
  edit(after: unknown, options?: Record<string, unknown>): Promise<unknown>;
  rate(value: 'up' | 'down', reasons?: readonly string[], options?: Record<string, unknown>): Promise<unknown>;
  clarify(question: string, answer: string, options?: Record<string, unknown>): Promise<unknown>;
  abstain(reason: string, options?: Record<string, unknown>): Promise<unknown>;
}

interface MgTask {
  begin(start: Record<string, unknown>): MgRun;
  complete(decision: Record<string, unknown>): Promise<unknown>;
}

interface MgInstance {
  openTask(open: { taskId: string; taskType: string; sessionId?: string }): MgTask;
  recall(query: Record<string, unknown>): Promise<MicrogliaKnowledgePack>;
  distill(): Promise<{ created: number; merged: number }>;
  close(): Promise<void>;
}

interface MgStore {
  listEvents(filter?: { namespace?: string; runId?: string }): Promise<
    {
      id: string;
      kind: string;
      runId: string;
      taskId?: string;
      attempt?: number;
      trust: number;
      signal: Record<string, unknown>;
    }[]
  >;
  getRun(id: string): Promise<
    | {
        id: string;
        output: unknown;
        taskId?: string;
        attempt?: number;
        input: Record<string, unknown>;
        provenance: { knowledgeIds: readonly string[]; metadata?: Record<string, unknown>; model?: string };
      }
    | undefined
  >;
  listKnowledge(filter?: { namespace?: string; status?: string }): Promise<
    { id: string; status: string; confidence: number; scope: Record<string, unknown> }[]
  >;
}

async function loadMicroglia(): Promise<{
  openMicroglia(options: Record<string, unknown>): Promise<MgInstance>;
  EmbeddedMemory: { open(journal: unknown): Promise<MgStore> };
  JsonlJournal: new (options: { dir: string }) => unknown;
  ruleInterpreter: (context: Record<string, unknown>) => unknown;
}> {
  const entry = (path: string) => pathToFileURL(join(MICROGLIA_PACKAGE, path)).href;
  const root = (await import(entry('dist/index.js'))) as Record<string, unknown>;
  const memory = (await import(entry('dist/memory/index.js'))) as Record<string, unknown>;
  const node = (await import(entry('dist/memory/node.js'))) as Record<string, unknown>;
  const distill = (await import(entry('dist/distill/index.js'))) as Record<string, unknown>;
  return {
    openMicroglia: root['openMicroglia'] as (options: Record<string, unknown>) => Promise<MgInstance>,
    EmbeddedMemory: memory['EmbeddedMemory'] as { open(journal: unknown): Promise<MgStore> },
    JsonlJournal: node['JsonlJournal'] as new (options: { dir: string }) => unknown,
    ruleInterpreter: distill['ruleInterpreter'] as (context: Record<string, unknown>) => unknown,
  };
}

const schema = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
      { name: 'amount', type: 'REAL' },
    ],
  },
];

function scriptedProvider(responses: readonly string[]): {
  provider: LlmProvider;
  requests: LlmRequest[];
} {
  const requests: LlmRequest[] = [];
  let index = 0;
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-model',
    complete: async (request) => {
      // The pipeline appends repair turns to the same array it passed in; snapshot it per call.
      requests.push({ ...request, messages: [...request.messages] });
      const text = responses[Math.min(index, responses.length - 1)] ?? '';
      index += 1;
      return { text, model: 'scripted-model' };
    },
  };
  return { provider, requests };
}

function wrapHost(
  mg: MgInstance,
  overrides: Partial<MicrogliaHost> = {},
): { host: MicrogliaHost; recalls: Record<string, unknown>[] } {
  const recalls: Record<string, unknown>[] = [];
  const host: MicrogliaHost = {
    recall: async (query) => {
      recalls.push(query as unknown as Record<string, unknown>);
      return mg.recall(query as unknown as Record<string, unknown>);
    },
    openTask: (open) => mg.openTask(open) as unknown as ReturnType<MicrogliaHost['openTask']>,
    ...overrides,
  };
  return { host, recalls };
}

describe('createMicrogliaBridge against the linked microglia package', () => {
  let dir: string;
  let mg: MgInstance;
  let store: MgStore;
  let modules: Awaited<ReturnType<typeof loadMicroglia>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nl2charts-microglia-'));
    modules = await loadMicroglia();
    store = await modules.EmbeddedMemory.open(new modules.JsonlJournal({ dir }));
    mg = await modules.openMicroglia({
      app: 'nl2charts-test',
      namespace: 'tenant-a',
      store,
      interpreter: modules.ruleInterpreter,
    });
  });

  afterEach(async () => {
    await mg.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records one accepted run per ask and files every feedback kind against that run', async () => {
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({
      microglia: host,
      task: 'sql.ask',
      sessionId: 'session-1',
      model: 'scripted-model',
      promptVersion: 'p1',
      appVersion: 'a1',
    });
    const { provider } = scriptedProvider(['SELECT COUNT(*) AS total FROM orders']);
    const pipeline = createPipeline({
      provider,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
      recallOnFailure: bridge.recallOnFailure,
    });

    const result = await pipeline.ask({ question: 'How many orders?', schema });
    expect(result.sql).toBe('SELECT COUNT(*) AS total FROM orders');
    expect(result.traceId).toMatch(/^[0-9a-f]{32}$/);

    const traceId = result.traceId as string;
    await bridge.record(traceId, result.sql, { attempts: result.attempts });
    await bridge.edit(traceId, "SELECT COUNT(*) FROM orders WHERE region = 'EU'", { note: 'added filter' });
    await bridge.rate(traceId, 'down', ['wrong_column'], { comment: 'column renamed' });
    await bridge.clarify(traceId, 'orders', 'all rows in the table');
    await bridge.abstain(traceId, 'needs a database that does not exist');
    await bridge.outcome(traceId, true, 'ok', 'checked by caller');
    await bridge.flush();

    const events = await store.listEvents({ namespace: 'tenant-a' });
    expect(events).toHaveLength(6);
    expect([...events.map((event) => event.kind)].sort()).toEqual(
      ['abstain', 'clarification', 'edit', 'outcome', 'outcome', 'rating'].sort(),
    );
    const accepted = events.find((event) => event.kind === 'outcome' && event.signal['ok'] === true);
    const edit = events.find((event) => event.kind === 'edit');
    const rating = events.find((event) => event.kind === 'rating');
    const clarification = events.find((event) => event.kind === 'clarification');
    const abstain = events.find((event) => event.kind === 'abstain');
    const outcome = events.filter((event) => event.kind === 'outcome').find((event) => event.id !== accepted?.id);
    expect(accepted?.taskId).toBe(traceId);
    expect(accepted?.attempt).toBe(1);
    expect(accepted?.signal).toMatchObject({ type: 'outcome', ok: true, code: 'accepted' });
    expect(edit?.signal).toMatchObject({ type: 'edit', after: "SELECT COUNT(*) FROM orders WHERE region = 'EU'" });
    expect(rating?.signal).toMatchObject({ type: 'rating', value: 'down', reasons: ['wrong_column'] });
    expect(clarification?.signal).toMatchObject({ type: 'clarification', answer: 'all rows in the table' });
    expect(abstain?.signal).toMatchObject({ type: 'abstain' });
    expect(outcome?.signal).toMatchObject({ type: 'outcome', ok: true, code: 'ok', detail: 'checked by caller' });

    const run = await store.getRun(accepted?.runId ?? '');
    expect(run?.output).toBe(result.sql);
    expect(run?.taskId).toBe(traceId);
    expect(run?.attempt).toBe(1);
    expect(run?.input).toMatchObject({ question: 'How many orders?' });
    expect(run?.provenance.model).toBe('scripted-model');
    expect(run?.provenance.metadata).toMatchObject({ traceId, attempt: 1, attempts: result.attempts });
  });

  it('keys repair-time recall by the failure class and attributes the pack to the repaired attempt', async () => {
    const { host, recalls } = wrapHost(mg);
    const scopeInputs: Record<string, unknown>[] = [];
    const bridge = createMicrogliaBridge({
      microglia: host,
      task: 'sql.ask',
      scopeOf: (input) => {
        scopeInputs.push(input as unknown as Record<string, unknown>);
        return { field: 'sql', intent: 'aggregate' };
      },
      recall: { minCoverage: 0.01, limit: 4, budget: 600 },
    });

    // Seed two corroborated clarifications so distillation activates a lexicon rule for the task.
    const seeder = createPipeline({
      provider: scriptedProvider(['SELECT COUNT(*) FROM orders', 'SELECT COUNT(*) FROM orders']).provider,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
    });
    for (const question of ['How many orders?', 'Count orders please']) {
      const seed = await seeder.ask({ question, schema });
      await bridge.record(seed.traceId as string, seed.sql);
      await bridge.clarify(seed.traceId as string, 'active customer', 'ordered in the last 90 days');
    }
    await bridge.flush();
    const distilled = await mg.distill();
    expect(distilled.created).toBeGreaterThanOrEqual(1);
    const active = await store.listKnowledge({ namespace: 'tenant-a', status: 'active' });
    expect(active).toHaveLength(1);
    expect(active[0]?.scope).toEqual({ task: 'sql.ask' });

    // A question whose first statement the guard rejects, then repairs.
    const { provider, requests } = scriptedProvider([
      'DELETE FROM orders',
      'SELECT COUNT(*) AS total FROM orders',
    ]);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 2,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
      recallOnFailure: bridge.recallOnFailure,
    });
    const result = await pipeline.ask({ question: 'How many active customer orders?', schema });
    expect(result.attempts).toBe(2);
    expect(result.sql).toBe('SELECT COUNT(*) AS total FROM orders');

    expect(recalls).toHaveLength(1);
    expect(recalls[0]).toMatchObject({
      task: 'sql.ask',
      text: 'How many active customer orders?',
      minCoverage: 0.01,
      limit: 4,
      budget: 600,
    });
    expect(recalls[0]?.['scope']).toMatchObject({
      reasonCode: 'guard',
      field: 'sql',
      intent: 'aggregate',
      schemaDigest: expect.stringMatching(/^fnv1a-/),
    });
    expect(scopeInputs[0]).toMatchObject({
      question: 'How many active customer orders?',
      failureClass: 'guard',
      schemaDigest: expect.stringMatching(/^fnv1a-/),
    });

    // The recall block reached the repair user turn, under the diagnosis, not the first prompt.
    expect(requests).toHaveLength(2);
    const first = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(first).not.toContain('<microglia-knowledge');
    const repairTurn = requests[1]?.messages.at(-1)?.content ?? '';
    expect(repairTurn).toContain('That statement was rejected');
    expect(repairTurn).toContain('<microglia-knowledge');
    expect(repairTurn).toContain('ordered in the last 90 days');

    // The repaired attempt cites the pack, so a later correction credits the rule it saw.
    const traceId = result.traceId as string;
    await bridge.record(traceId, result.sql);
    await bridge.flush();
    const events = await store.listEvents({ namespace: 'tenant-a' });
    const accepted = events.find(
      (event) => event.taskId === traceId && event.kind === 'outcome' && event.signal['ok'] === true,
    );
    const finalRun = await store.getRun(accepted?.runId ?? '');
    expect(finalRun?.attempt).toBe(2);
    expect(finalRun?.provenance.knowledgeIds).toEqual([active[0]?.id]);
  });

  it('returns no block before any rule is active, so the repair turn stays byte-identical', async () => {
    const { host, recalls } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.ask' });
    const { provider, requests } = scriptedProvider([
      'DROP TABLE orders',
      'SELECT COUNT(*) FROM orders',
    ]);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 2,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
      recallOnFailure: bridge.recallOnFailure,
    });
    const result = await pipeline.ask({ question: 'How many orders?', schema });
    expect(recalls).toHaveLength(1);
    expect(requests[1]?.messages.at(-1)?.content ?? '').not.toContain('microglia-knowledge');
    expect(requests[1]?.messages.at(-1)?.content ?? '').not.toMatch(/\n\n$/);
    await bridge.record(result.traceId as string, result.sql);
  });

  it('closes a terminally failing task as abandoned with one outcome per failed attempt', async () => {
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.ask' });
    const { provider } = scriptedProvider(['DELETE FROM orders', 'DELETE FROM orders']);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 1,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
      recallOnFailure: bridge.recallOnFailure,
    });
    await expect(pipeline.ask({ question: 'How many orders?', schema })).rejects.toThrow();
    await bridge.flush();

    const events = await store.listEvents({ namespace: 'tenant-a' });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.attempt).sort()).toEqual([1, 2]);
    for (const event of events) {
      expect(event.signal).toMatchObject({ type: 'outcome', ok: false, code: 'guard' });
      const run = await store.getRun(event.runId);
      expect(run?.output).toMatchObject({ failed: true, failureClass: 'guard', stage: 'guard' });
    }
    expect(new Set(events.map((event) => event.runId)).size).toBe(2);
  });

  it('handles direct failure events, empty trace ids and non-stage events without touching knowledge', async () => {
    const { host, recalls } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.ask' });
    const observability = bridge.observability;
    observability.onEvent?.({
      kind: 'llm',
      traceId: 'trace-ignored',
      spanId: 'span-1',
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 0,
      endMs: 1,
      durationMs: 1,
      chars: 1,
      images: 0,
    });
    observability.onEvent?.({
      kind: 'stage',
      traceId: '',
      spanId: 'span-0',
      stage: 'generate',
      phase: 'start',
      startMs: 0,
    });

    // A terminal failure on a trace that never saw a start event opens and closes the task.
    const failure: FailureEvent = {
      kind: 'stage',
      traceId: 'direct-trace',
      spanId: 'span-2',
      stage: 'guard',
      errorCode: 'NL2C_E_GUARD_REJECTED' as ErrorCode,
      failureClass: 'guard' as FailureClass,
      terminal: true,
      attempt: 1,
      startMs: 0,
      endMs: 1,
      durationMs: 1,
    };
    observability.onFailure?.(failure);
    await bridge.flush();
    const events = await store.listEvents({ namespace: 'tenant-a' });
    expect(events).toHaveLength(1);
    expect(events[0]?.signal).toMatchObject({ type: 'outcome', ok: false, code: 'guard' });

    // A failure on an empty trace id is ignored by the event handlers and recall still works
    // without a bound request state.
    observability.onFailure?.({
      ...failure,
      traceId: '',
      terminal: false,
    });
    const block = await bridge.recallOnFailure({
      traceId: '',
      question: 'orphan question',
      attempt: 1,
      failureClass: 'guard' as FailureClass,
      diagnosis: 'rejected',
      sql: 'DELETE FROM orders',
    });
    expect(block).toBeUndefined();
    expect(recalls).toHaveLength(1);
    expect(recalls[0]?.['scope']).toEqual({ reasonCode: 'guard' });
  });

  it('isolates a throwing host per operation and reports through onError', async () => {
    const operations: string[] = [];
    const broken: MicrogliaHost = {
      recall: async () => {
        throw new Error('recall down');
      },
      openTask: () => {
        throw new Error('store down');
      },
    };
    const bridge = createMicrogliaBridge({
      microglia: broken,
      onError: (error, operation) => {
        operations.push(`${operation}:${(error as Error).message}`);
        throw new Error('reporter down');
      },
    });
    expect(() => bridge.onTraceStart({ traceId: 'trace-1', question: 'q', schema })).not.toThrow();
    expect(() => bridge.observability.onFailure?.({} as FailureEvent)).not.toThrow();
    expect(
      await bridge.recallOnFailure({
        traceId: 'trace-1',
        question: 'q',
        attempt: 1,
        failureClass: 'guard' as FailureClass,
        diagnosis: 'rejected',
        sql: 'DELETE FROM orders',
      }),
    ).toBeUndefined();
    expect(operations).toContain('start:store down');
    expect(operations).toContain('recall:store down');
  });

  it('rejects misuse of the lifecycle with named errors and honours recallOnFailure: false', async () => {
    const { host, recalls } = wrapHost(mg);
    const silent = createMicrogliaBridge({ microglia: host, recallOnFailure: false });
    await expect(
      silent.recallOnFailure({
        traceId: '',
        question: 'q',
        attempt: 1,
        failureClass: 'guard' as FailureClass,
        diagnosis: 'rejected',
        sql: 'DELETE FROM orders',
      }),
    ).resolves.toBeUndefined();
    expect(recalls).toHaveLength(0);

    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.ask' });
    await expect(bridge.record('missing-trace', 'SELECT 1')).rejects.toThrow(/no trace 'missing-trace'/);
    await expect(bridge.edit('missing-trace', 'SELECT 2')).rejects.toThrow(/no trace 'missing-trace'/);

    const { provider } = scriptedProvider(['SELECT 1']);
    const pipeline = createPipeline({
      provider,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
    });
    const result = await pipeline.ask({ question: 'one?', schema });
    const traceId = result.traceId as string;
    await expect(bridge.edit(traceId, 'SELECT 2')).rejects.toThrow(/record the answer/);

    await bridge.record(traceId, result.sql);
    await expect(bridge.record(traceId, result.sql)).rejects.toThrow(/already closed/);
    await bridge.edit(traceId, 'SELECT 2');
    await bridge.flush();
  });

  it('derives a stable schema digest for identical schemas and a different one when a column changes', async () => {
    const digests: string[] = [];
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({
      microglia: host,
      task: 'sql.ask',
      scopeOf: (input) => {
        if (input.schemaDigest !== undefined) digests.push(input.schemaDigest);
        return undefined;
      },
    });
    const changedSchema = [
      {
        table: 'orders',
        columns: [
          { name: 'id', type: 'INTEGER' },
          { name: 'region', type: 'TEXT' },
          { name: 'amount', type: 'NUMERIC' },
        ],
      },
    ];
    const askAndFailOnce = async (question: string, questionSchema: typeof schema): Promise<void> => {
      const { provider } = scriptedProvider(['DELETE FROM orders', 'SELECT 1']);
      const pipeline = createPipeline({
        provider,
        maxRepairs: 2,
        observability: bridge.observability,
        onTraceStart: bridge.onTraceStart,
        recallOnFailure: bridge.recallOnFailure,
      });
      const result = await pipeline.ask({ question, schema: questionSchema });
      await bridge.record(result.traceId as string, result.sql);
    };
    await askAndFailOnce('first?', schema);
    await askAndFailOnce('second?', schema);
    await askAndFailOnce('changed?', changedSchema);
    await bridge.flush();
    expect(digests).toHaveLength(3);
    expect(digests[0]).toBe(digests[1]);
    expect(digests[2]).not.toBe(digests[0]);
  });

  it('handles direct failure events, missing fields, and a record with no observed stage', async () => {
    const { host } = wrapHost(mg);
    const scopeInputs: Record<string, unknown>[] = [];
    const bridge = createMicrogliaBridge({
      microglia: host,
      task: 'sql.ask',
      scopeOf: (input) => {
        scopeInputs.push(input as unknown as Record<string, unknown>);
        return undefined;
      },
    });
    expect(() => bridge.onTraceStart({ traceId: '', question: 'q', schema })).not.toThrow();

    // A trace bound only by onTraceStart, with no stage events, still records through attempt 1.
    bridge.onTraceStart({ traceId: 'trace-held', question: 'held?', schema });
    await bridge.record('trace-held', 'SELECT 1');

    // A trace materialised by direct stage events: no schema digest, a repairable failure with
    // an error code, then the next attempt starts so the previous closes with that detail.
    const stageStart = (traceId: string, stage: 'generate' | 'repair', attempt: number): void => {
      bridge.observability.onEvent?.({
        kind: 'stage',
        traceId,
        spanId: `span-${stage}-${attempt}`,
        stage,
        phase: 'start',
        startMs: 0,
        attempt,
      });
    };
    bridge.observability.onEvent?.({
      kind: 'llm',
      traceId: 'trace-direct',
      spanId: 'span-llm',
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 0,
      endMs: 1,
      durationMs: 1,
      chars: 1,
      images: 0,
    });
    stageStart('trace-direct', 'generate', 1);
    bridge.observability.onFailure?.({
      kind: 'stage',
      traceId: 'trace-direct',
      spanId: 'span-g1',
      stage: 'guard',
      failureClass: 'guard' as FailureClass,
      errorCode: 'NL2C_E_ENGINE_FAILED' as ErrorCode,
      terminal: false,
      attempt: 1,
      startMs: 0,
      endMs: 1,
      durationMs: 1,
    });
    const recalled = await bridge.recallOnFailure({
      traceId: 'trace-direct',
      question: 'direct?',
      attempt: 1,
      failureClass: 'guard' as FailureClass,
      errorCode: 'NL2C_E_ENGINE_FAILED' as ErrorCode,
      diagnosis: 'guard: direct',
      sql: 'DELETE FROM orders',
    });
    expect(recalled).toBeUndefined();
    expect(scopeInputs).toHaveLength(1);
    expect(scopeInputs[0]).toEqual({ question: 'direct?', failureClass: 'guard', errorCode: 'NL2C_E_ENGINE_FAILED' });

    // Starting the next attempt without a recorded failure event falls back to an unknown class.
    stageStart('trace-direct', 'repair', 2);
    await bridge.record('trace-direct', 'SELECT 2');

    // A terminal failure on a fresh trace without a failureClass records the unknown class; a
    // second failure after the task closed is ignored, as is a stage start after closing.
    bridge.observability.onFailure?.({
      kind: 'stage',
      traceId: 'trace-no-class',
      spanId: 'span-nc',
      stage: 'guard',
      terminal: true,
      attempt: 1,
      startMs: 0,
      endMs: 1,
      durationMs: 1,
    });
    bridge.observability.onFailure?.({
      kind: 'stage',
      traceId: 'trace-no-class',
      spanId: 'span-nc2',
      stage: 'guard',
      terminal: true,
      attempt: 2,
      startMs: 0,
      endMs: 1,
      durationMs: 1,
    });
    stageStart('trace-no-class', 'generate', 3);
    await bridge.flush();

    const events = await store.listEvents({ namespace: 'tenant-a' });
    const directFailures = events.filter((event) => event.taskId === 'trace-direct' && event.signal['ok'] === false);
    expect(directFailures).toHaveLength(1);
    expect(directFailures[0]?.signal).toMatchObject({
      type: 'outcome',
      ok: false,
      code: 'guard',
      detail: 'guard:NL2C_E_ENGINE_FAILED',
    });
    const noClass = events.filter((event) => event.taskId === 'trace-no-class');
    expect(noClass).toHaveLength(1);
    expect(noClass[0]?.signal).toMatchObject({ type: 'outcome', ok: false, code: 'unknown' });
  });

  it('swallows begin and openTask failures without a reporter and reports them when one exists', async () => {
    const failingTask: MicrogliaHost = {
      recall: async () => ({ rendered: '', ids: [], hash: '', tokens: 0 }),
      openTask: () => ({
        id: 't',
        taskType: 'sql.ask',
        begin: () => {
          throw new Error('begin down');
        },
        complete: async () => undefined,
      }),
    };
    const quiet = createMicrogliaBridge({ microglia: failingTask });
    expect(() => quiet.onTraceStart({ traceId: 'trace-quiet', question: 'q', schema })).not.toThrow();
    expect(() =>
      quiet.observability.onEvent?.({
        kind: 'stage',
        traceId: 'trace-quiet',
        spanId: 's',
        stage: 'generate',
        phase: 'start',
        startMs: 0,
        attempt: 1,
      }),
    ).not.toThrow();
    expect(() =>
      quiet.observability.onFailure?.({
        kind: 'stage',
        traceId: 'trace-quiet-2',
        spanId: 's2',
        stage: 'guard',
        terminal: true,
        startMs: 0,
        endMs: 1,
        durationMs: 1,
      }),
    ).not.toThrow();

    const brokenOpen: MicrogliaHost = {
      recall: async () => ({ rendered: '', ids: [], hash: '', tokens: 0 }),
      openTask: () => {
        throw new Error('open down');
      },
    };
    const noted: string[] = [];
    const reported = createMicrogliaBridge({
      microglia: brokenOpen,
      onError: (error) => {
        noted.push((error as Error).message);
      },
    });
    expect(() => reported.onTraceStart({ traceId: 'trace-open', question: 'q', schema })).not.toThrow();
    expect(() =>
      reported.observability.onEvent?.({
        kind: 'stage',
        traceId: 'trace-open',
        spanId: 's',
        stage: 'prompt',
        phase: 'start',
        startMs: 0,
      }),
    ).not.toThrow();
    expect(noted).toEqual(['open down', 'open down']);
  });

  it('reports an asynchronous store failure while closing a failed attempt', async () => {
    const notes: string[] = [];
    const failingRun = {
      id: 'run-1',
      complete: async () => {
        throw new Error('disk full');
      },
      outcome: async () => undefined,
      edit: async () => undefined,
      rate: async () => undefined,
      clarify: async () => undefined,
      abstain: async () => undefined,
    };
    const host: MicrogliaHost = {
      recall: async () => ({ rendered: '', ids: [], hash: '', tokens: 0 }),
      openTask: () => ({
        id: 'task-async',
        taskType: 'sql.ask',
        begin: () => failingRun,
        complete: async () => undefined,
      }),
    };
    const bridge = createMicrogliaBridge({
      microglia: host,
      onError: (error) => {
        notes.push((error as Error).message);
      },
    });
    bridge.observability.onEvent?.({
      kind: 'stage',
      traceId: 'trace-async',
      spanId: 's1',
      stage: 'generate',
      phase: 'start',
      startMs: 0,
      attempt: 1,
    });
    bridge.observability.onEvent?.({
      kind: 'stage',
      traceId: 'trace-async',
      spanId: 's2',
      stage: 'repair',
      phase: 'start',
      startMs: 0,
      attempt: 2,
    });
    await bridge.flush();
    expect(notes).toEqual(['disk full']);
  });

  it('recalls a host-assigned reason code with scope, options and the same isolation rules', async () => {
    const recalls: Record<string, unknown>[] = [];
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({
      microglia: {
        openTask: host.openTask,
        recall: async (query) => {
          recalls.push(query as unknown as Record<string, unknown>);
          return host.recall(query);
        },
      },
      task: 'sql.ask',
      scopeOf: () => ({ field: 'sql', schemaDigest: 'host-digest' }),
      recall: { limit: 3, minCoverage: 0.01 },
    });
    expect(await bridge.recallForReason('', 'values', 'Which orders are wrong?')).toBeUndefined();
    expect(recalls[0]).toMatchObject({
      task: 'sql.ask',
      text: 'Which orders are wrong?',
      limit: 3,
      minCoverage: 0.01,
      scope: { reasonCode: 'values', field: 'sql', schemaDigest: 'host-digest' },
    });

    const trace = createPipeline({
      provider: scriptedProvider(['SELECT COUNT(*) FROM orders']).provider,
      observability: bridge.observability,
      onTraceStart: bridge.onTraceStart,
    });
    const started = await trace.ask({ question: 'How many orders?', schema });
    const traceId = started.traceId as string;
    expect(await bridge.recallForReason(traceId, 'column-count', 'How many orders?')).toBeUndefined();
    expect(recalls[1]?.['scope']).toMatchObject({ reasonCode: 'column-count', field: 'sql', schemaDigest: 'host-digest' });

    const silent = createMicrogliaBridge({
      microglia: {
        openTask: host.openTask,
        recall: async () => ({ rendered: '   ', ids: [], hash: '', tokens: 0 }),
      },
    });
    expect(await silent.recallForReason('', 'values', 'q')).toBeUndefined();

    const notes: string[] = [];
    const broken = createMicrogliaBridge({
      microglia: {
        openTask: host.openTask,
        recall: async () => {
          throw new Error('recall down');
        },
      },
      onError: (error, operation) => {
        notes.push(`${operation}:${(error as Error).message}`);
      },
    });
    expect(await broken.recallForReason('', 'values', 'q')).toBeUndefined();
    expect(notes).toEqual(['recall:recall down']);

    const disabled = createMicrogliaBridge({ microglia: host, recallOnFailure: false });
    const before = recalls.length;
    expect(await disabled.recallForReason('', 'values', 'q')).toBeUndefined();
    expect(recalls).toHaveLength(before);
  });

  it('delivers a host-reason pack once repeated down-ratings activate a rule', async () => {
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.ask' });
    const { provider } = scriptedProvider(['SELECT COUNT(*) AS total FROM orders']);
    for (let index = 0; index < 17; index += 1) {
      const pipeline = createPipeline({
        provider,
        observability: bridge.observability,
        onTraceStart: bridge.onTraceStart,
      });
      const result = await pipeline.ask({ question: `How many orders ${String(index)}?`, schema });
      const traceId = result.traceId as string;
      await bridge.record(traceId, result.sql);
      await bridge.rate(traceId, 'down', ['values']);
    }
    await bridge.flush();
    await mg.distill();
    const pack = await bridge.recallForReason('', 'values', 'How many orders are there?');
    expect(pack).toBeDefined();
    expect(pack ?? '').toContain('values');
  });

  it('drives the task lifecycle through PipelineCallbacks and archives the accepted result', async () => {
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.callback', model: 'scripted-model' });
    const { provider, requests } = scriptedProvider(['SELECT COUNT(*) AS total FROM orders']);
    const pipeline = createPipeline({ provider, callbacks: bridge.callbacks });
    const result = await pipeline.ask({ question: 'How many orders?', schema });
    expect(requests).toHaveLength(1);
    const traceId = result.traceId as string;
    // Feedback can be filed immediately: complete is queued before the edit behind it.
    await bridge.edit(traceId, 'SELECT COUNT(*) FROM orders', { note: 'filed before flush' });
    await bridge.flush();

    const events = await store.listEvents({ namespace: 'tenant-a' });
    expect(events).toHaveLength(2);
    const accepted = events.find((event) => event.kind === 'outcome');
    expect(accepted).toMatchObject({
      kind: 'outcome',
      taskId: traceId,
      attempt: 1,
      signal: { type: 'outcome', ok: true, code: 'accepted' },
    });
    const run = await store.getRun(accepted?.runId ?? '');
    expect(run?.output).toBe(result.sql);
    expect(run?.provenance.model).toBe('scripted-model');
    expect(run?.provenance.metadata).toMatchObject({ traceId, attempt: 1 });
    const edited = events.find((event) => event.kind === 'edit');
    expect(edited?.signal).toMatchObject({ type: 'edit', after: 'SELECT COUNT(*) FROM orders' });
  });

  it('closes a failed attempt and opens the repair attempt through PipelineCallbacks', async () => {
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.callback' });
    const { provider, requests } = scriptedProvider(['DELETE FROM orders', 'SELECT COUNT(*) AS total FROM orders']);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 2,
      callbacks: { ...bridge.callbacks, ...createMicrogliaPromptCallbacks(bridge) },
    });
    const result = await pipeline.ask({ question: 'How many orders?', schema });
    expect(result.attempts).toBe(2);
    expect(requests).toHaveLength(2);
    await bridge.flush();

    const events = await store.listEvents({ namespace: 'tenant-a' });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.attempt).sort()).toEqual([1, 2]);
    expect(events.every((event) => event.kind === 'outcome')).toBe(true);
    const failed = events.find((event) => event.attempt === 1);
    expect(failed).toMatchObject({ taskId: result.traceId, signal: { type: 'outcome', ok: false, code: 'guard' } });
    const run = await store.getRun(failed?.runId ?? '');
    expect(run?.output).toMatchObject({ failed: true, failureClass: 'guard', stage: 'guard' });
    const accepted = events.find((event) => event.attempt === 2);
    expect(accepted?.signal).toMatchObject({ type: 'outcome', ok: true, code: 'accepted' });
    const finalRun = await store.getRun(accepted?.runId ?? '');
    expect(finalRun?.output).toBe(result.sql);
  });

  it('abandons a terminally failing task through PipelineCallbacks with one outcome per attempt', async () => {
    const { host } = wrapHost(mg);
    const bridge = createMicrogliaBridge({ microglia: host, task: 'sql.callback' });
    const { provider } = scriptedProvider(['DELETE FROM orders', 'DELETE FROM orders']);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 1,
      callbacks: { ...bridge.callbacks, ...createMicrogliaPromptCallbacks(bridge) },
    });
    await expect(pipeline.ask({ question: 'How many orders?', schema })).rejects.toThrow();
    await bridge.flush();

    const events = await store.listEvents({ namespace: 'tenant-a' });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.attempt).sort()).toEqual([1, 2]);
    for (const event of events) {
      expect(event.signal).toMatchObject({ type: 'outcome', ok: false, code: 'guard' });
    }
    expect(events.some((event) => event.signal['ok'] === true)).toBe(false);
  });

  it('maps host dimensions into a recall scope only when scopeOf asks for them', async () => {
    const { host, recalls } = wrapHost(mg);
    const scopeInputs: Record<string, unknown>[] = [];
    const bridge = createMicrogliaBridge({
      microglia: host,
      task: 'sql.callback',
      scopeOf: (input) => {
        scopeInputs.push(input as unknown as Record<string, unknown>);
        return { field: input.dimensions?.['app.tenant'] === 'acme' ? 'tenant-aware' : 'sql' };
      },
    });
    const { provider } = scriptedProvider(['DELETE FROM orders', 'SELECT COUNT(*) FROM orders']);
    const pipeline = createPipeline({
      provider,
      maxRepairs: 2,
      dimensions: { 'app.tenant': 'acme', 'request.id': 'r-1' },
      callbacks: { ...bridge.callbacks, ...createMicrogliaPromptCallbacks(bridge) },
    });
    await pipeline.ask({ question: 'How many orders?', schema });
    await bridge.flush();

    expect(scopeInputs[0]?.dimensions).toEqual({ 'app.tenant': 'acme', 'request.id': 'r-1' });
    const scope = recalls[0]?.['scope'] as Record<string, unknown>;
    expect(scope).toMatchObject({ reasonCode: 'guard', field: 'tenant-aware' });
    expect(scope).not.toHaveProperty('app.tenant');
    expect(scope).not.toHaveProperty('request.id');
    expect(JSON.stringify(scope)).not.toContain('r-1');
  });

  it('stores the same lifecycle through the legacy observability path and PipelineCallbacks', async () => {
    const { host } = wrapHost(mg);
    const legacy = createMicrogliaBridge({ microglia: host, task: 'sql.legacy' });
    const legacyPipeline = createPipeline({
      provider: scriptedProvider(['SELECT COUNT(*) AS total FROM orders']).provider,
      observability: legacy.observability,
      onTraceStart: legacy.onTraceStart,
    });
    const legacyResult = await legacyPipeline.ask({ question: 'How many orders?', schema });
    await legacy.record(legacyResult.traceId as string, legacyResult.sql);
    await legacy.flush();
    const legacyEvents = (await store.listEvents({ namespace: 'tenant-a' })).filter(
      (event) => event.taskId === legacyResult.traceId,
    );

    const modern = createMicrogliaBridge({ microglia: host, task: 'sql.callback' });
    const modernPipeline = createPipeline({
      provider: scriptedProvider(['SELECT COUNT(*) AS total FROM orders']).provider,
      callbacks: modern.callbacks,
    });
    const modernResult = await modernPipeline.ask({ question: 'How many orders?', schema });
    await modern.flush();
    const modernEvents = (await store.listEvents({ namespace: 'tenant-a' })).filter(
      (event) => event.taskId === modernResult.traceId,
    );

    const summary = (events: Awaited<ReturnType<MgStore['listEvents']>>) =>
      events.map((event) => ({ kind: event.kind, attempt: event.attempt, signal: event.signal }));
    expect(summary(modernEvents)).toEqual(summary(legacyEvents));
    expect(legacyResult.traceId).not.toBe(modernResult.traceId);
  });

});
