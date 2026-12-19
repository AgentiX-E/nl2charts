import { describe, expect, it } from 'vitest';
import { EXECUTION_STAGES, FAILURE_CLASSES, createMetricsCollector, createObserver } from '../src/observability.js';
import type {
  FailureEvent,
  LlmCallEvent,
  ObservabilityEvent,
  StageEvent,
  TransportEvent,
} from '../src/observability.js';

function stageEnd(events: readonly ObservabilityEvent[], stage: string): StageEvent {
  const found = events.find(
    (event): event is StageEvent => event.kind === 'stage' && event.stage === stage && event.phase === 'end',
  );
  if (found === undefined) throw new Error(`no end event for ${stage}`);
  return found;
}

describe('observability contracts', () => {
  it('names the closed stage vocabulary and failure taxonomy', () => {
    expect(EXECUTION_STAGES).toContain('execute');
    expect(EXECUTION_STAGES).toContain('transport');
    expect(new Set(EXECUTION_STAGES).size).toBe(EXECUTION_STAGES.length);
    expect([...FAILURE_CLASSES].sort()).toEqual(
      ['ambiguity', 'binding', 'grouping', 'guard', 'permission', 'shape', 'syntax', 'timeout', 'type', 'unknown'].sort(),
    );
  });
});

describe('createObserver', () => {
  it('returns a shared no-op observer when no handler is configured', () => {
    const empty = createObserver();
    const configuredWithoutHandlers = createObserver({});
    const span = empty.start('validate', { 'nl2charts.one': 1 });
    const child = span.start('execute', undefined, { attempt: 1 });
    child.end({ status: 'error', errorCode: 'NL2C_E_ENGINE_FAILED' });
    child.llm({
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 1,
      endMs: 2,
      chars: 3,
    });
    empty.transport({ attempt: 1, maxAttempts: 1, status: 'ok', startMs: 1, endMs: 2 });
    expect(empty.traceId).toBe('');
    expect(configuredWithoutHandlers.traceId).toBe('');
    expect(configuredWithoutHandlers.start('guard').traceId).toBe('');
  });

  it('emits start/end events with nested spans, merged attrs, attempts and child llm calls', () => {
    const events: ObservabilityEvent[] = [];
    const failures: FailureEvent[] = [];
    const observer = createObserver({
      onEvent: (event) => events.push(event),
      onFailure: (failure) => failures.push(failure),
    });
    expect(observer.traceId).toMatch(/^trace-[0-9a-f]+$/);
    const prompt = observer.start('prompt', { 'nl2charts.schema.tables': 2 });
    const generate = prompt.start('generate', { 'nl2charts.attempt': 1 }, { attempt: 1 });
    const llmStart = Date.now() - 5;
    generate.llm({
      purpose: 'generate',
      provider: 'fake',
      model: 'fake-model',
      status: 'ok',
      startMs: llmStart,
      endMs: Date.now(),
      chars: 120,
      images: 2,
      usage: { promptTokens: 30, completionTokens: 10, cachedPromptTokens: 4, reasoningTokens: 3 },
      finishReason: 'stop',
      attempt: 1,
      attrs: { 'nl2charts.call': 'first' },
    });
    generate.llm({
      provider: 'fake',
      model: 'fake-model',
      status: 'error',
      startMs: llmStart,
      endMs: Date.now(),
      chars: 20,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
    });
    generate.end({ status: 'ok' });
    const guard = prompt.start('guard', undefined, { attempt: 2 });
    guard.end({
      status: 'error',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
      terminal: false,
      attrs: { 'nl2charts.guard.reason': 'write' },
    });
    prompt.end();
    const plainChild = observer.start('rewrite');
    plainChild.end({ status: 'error' });
    const okSpan = observer.start('execute', { 'nl2charts.engine': 'sqlite' });
    okSpan.end();
    const skipped = observer.start('render');
    skipped.end({ status: 'skipped' });

    const stages = events.filter((event): event is StageEvent => event.kind === 'stage');
    expect(stages.length).toBe(12);
    const starts = stages.filter((event) => event.phase === 'start');
    expect(starts.every((event) => event.traceId === observer.traceId)).toBe(true);
    const promptStart = stages.find((event) => event.stage === 'prompt' && event.phase === 'start') as StageEvent;
    expect(promptStart.attrs).toEqual({ 'nl2charts.schema.tables': 2 });
    expect('parentSpanId' in promptStart).toBe(false);
    const generateStart = stages.find((event) => event.stage === 'generate' && event.phase === 'start') as StageEvent;
    expect(generateStart.parentSpanId).toBe(promptStart.spanId);
    expect(generateStart.attempt).toBe(1);
    expect(generateStart.attrs).toEqual({ 'nl2charts.attempt': 1 });

    const promptEnd = stageEnd(events, 'prompt');
    expect(promptEnd.status).toBe('ok');
    expect(promptEnd.attrs).toEqual({ 'nl2charts.schema.tables': 2 });
    expect(promptEnd.durationMs).toBeGreaterThanOrEqual(0);

    const generateEnd = stageEnd(events, 'generate');
    expect(generateEnd.status).toBe('ok');
    expect(generateEnd.attrs).toEqual({ 'nl2charts.attempt': 1 });
    expect(generateEnd.attempt).toBe(1);

    const llmEvents = events.filter((event): event is LlmCallEvent => event.kind === 'llm');
    expect(llmEvents).toHaveLength(2);
    expect(llmEvents[0]).toMatchObject({
      traceId: observer.traceId,
      parentSpanId: generate.spanId,
      stage: 'generate',
      purpose: 'generate',
      provider: 'fake',
      model: 'fake-model',
      status: 'ok',
      chars: 120,
      images: 2,
      usage: { promptTokens: 30, completionTokens: 10, cachedPromptTokens: 4, reasoningTokens: 3 },
      finishReason: 'stop',
      attempt: 1,
      attrs: { 'nl2charts.call': 'first' },
    });
    expect(llmEvents[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(llmEvents[1]).toMatchObject({
      status: 'error',
      chars: 20,
      images: 0,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
    });
    expect('purpose' in (llmEvents[1] as object)).toBe(false);
    expect('usage' in (llmEvents[1] as object)).toBe(false);
    expect('finishReason' in (llmEvents[1] as object)).toBe(false);
    expect('attempt' in (llmEvents[1] as object)).toBe(false);
    expect('attrs' in (llmEvents[1] as object)).toBe(false);

    const guardEnd = stageEnd(events, 'guard');
    expect(guardEnd).toMatchObject({
      parentSpanId: prompt.spanId,
      status: 'error',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
      terminal: false,
      attempt: 2,
      attrs: { 'nl2charts.guard.reason': 'write' },
    });
    const plainEnd = stageEnd(events, 'rewrite');
    expect(plainEnd.status).toBe('error');
    expect(plainEnd.failureClass).toBeUndefined();
    expect('attrs' in plainEnd).toBe(false);
    expect(stageEnd(events, 'execute').status).toBe('ok');
    expect(stageEnd(events, 'render').status).toBe('skipped');

    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({
      kind: 'stage',
      traceId: observer.traceId,
      spanId: guard.spanId,
      parentSpanId: prompt.spanId,
      stage: 'guard',
      errorCode: 'NL2C_E_GUARD_REJECTED',
      failureClass: 'guard',
      terminal: false,
      attempt: 2,
      attrs: { 'nl2charts.guard.reason': 'write' },
    });
    expect(failures[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(failures[1]).toMatchObject({ stage: 'rewrite', terminal: true });
    expect('parentSpanId' in (failures[1] as object)).toBe(false);
    expect('errorCode' in (failures[1] as object)).toBe(false);
    expect('failureClass' in (failures[1] as object)).toBe(false);
    expect('attempt' in (failures[1] as object)).toBe(false);
    expect('attrs' in (failures[1] as object)).toBe(false);
  });

  it('ends a start-attrs span while tolerating overriding and absent end attrs', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event) });
    const onlyStart = observer.start('execute', { 'nl2charts.a': 1 });
    onlyStart.end();
    const onlyEnd = observer.start('execute');
    onlyEnd.end({ attrs: { 'nl2charts.b': 2 } });
    const both = observer.start('execute', { 'nl2charts.a': 1 });
    both.end({ attrs: { 'nl2charts.b': 2 } });
    const ends = events.filter(
      (event): event is StageEvent => event.kind === 'stage' && event.phase === 'end',
    );
    expect(ends.map((event) => event.attrs)).toEqual([
      { 'nl2charts.a': 1 },
      { 'nl2charts.b': 2 },
      { 'nl2charts.a': 1, 'nl2charts.b': 2 },
    ]);
  });

  it('isolates throwing event and failure handlers independently', () => {
    const seenFailures: FailureEvent[] = [];
    const observer = createObserver({
      onEvent: () => {
        throw new Error('event sink exploded');
      },
      onFailure: (failure) => {
        seenFailures.push(failure);
        throw new Error('failure sink exploded');
      },
    });
    const span = observer.start('execute');
    expect(() => span.end({ status: 'error', errorCode: 'NL2C_E_ENGINE_FAILED' })).not.toThrow();
    expect(seenFailures).toHaveLength(1);
    expect(seenFailures[0]?.stage).toBe('execute');
  });

  it('delivers failure events when only onFailure is configured and ignores failures when no failure handler exists', () => {
    const failures: FailureEvent[] = [];
    const onlyFailure = createObserver({ onFailure: (failure) => failures.push(failure) });
    const span = onlyFailure.start('guard');
    span.end({ status: 'error', terminal: true });
    expect(failures).toHaveLength(1);
    expect(failures[0]?.errorCode).toBeUndefined();

    const events: ObservabilityEvent[] = [];
    const onlyEvent = createObserver({ onEvent: (event) => events.push(event) });
    onlyEvent.start('guard').end({ status: 'error' });
    expect(events).toHaveLength(2);
  });

  it('emits transport attempts with and without optional fields', () => {
    const events: ObservabilityEvent[] = [];
    const observer = createObserver({ onEvent: (event) => events.push(event) });
    observer.transport({
      attempt: 1,
      maxAttempts: 2,
      status: 'error',
      httpStatus: 429,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      terminal: false,
      startMs: 100,
      endMs: 130,
      attrs: { 'nl2charts.transport.timedOut': true },
    });
    observer.transport({ attempt: 2, maxAttempts: 2, status: 'ok', startMs: 140, endMs: 160 });
    const transports = events.filter((event): event is TransportEvent => event.kind === 'transport');
    expect(transports).toHaveLength(2);
    expect(transports[0]).toMatchObject({
      traceId: observer.traceId,
      stage: 'transport',
      attempt: 1,
      maxAttempts: 2,
      status: 'error',
      httpStatus: 429,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      terminal: false,
      durationMs: 30,
      attrs: { 'nl2charts.transport.timedOut': true },
    });
    expect(transports[1]).toMatchObject({ status: 'ok', durationMs: 20 });
    expect('httpStatus' in (transports[1] as object)).toBe(false);
    expect('errorCode' in (transports[1] as object)).toBe(false);
    expect('retrying' in (transports[1] as object)).toBe(false);
    expect('terminal' in (transports[1] as object)).toBe(false);
    expect('attrs' in (transports[1] as object)).toBe(false);
  });
});

describe('createMetricsCollector', () => {
  it('starts with a complete zero snapshot that is safe to mutate', () => {
    const collector = createMetricsCollector();
    const snapshot = collector.snapshot();
    expect(snapshot.events).toBe(0);
    expect(snapshot.traces).toBe(0);
    expect(snapshot.startedAt).toBeLessThanOrEqual(snapshot.updatedAt);
    for (const stage of EXECUTION_STAGES) {
      expect(snapshot.stages[stage]).toEqual({ started: 0, ok: 0, failed: 0, skipped: 0, totalMs: 0, maxMs: 0 });
    }
    expect(snapshot.llm).toEqual({
      calls: 0,
      errors: 0,
      unbilled: 0,
      totalMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedPromptTokens: 0,
      reasoningTokens: 0,
      byPurpose: {},
    });
    expect(snapshot.transport).toEqual({ attempts: 0, retries: 0, errors: 0, httpStatuses: {} });
    expect(snapshot.failures).toEqual({ total: 0, terminal: 0, byClass: {}, byCode: {}, byStage: {} });
    // Mutating the returned copy must not move the collector's counters.
    (snapshot.stages.execute as { started: number }).started = 99;
    (snapshot.llm as { calls: number }).calls = 99;
    expect(collector.snapshot().stages.execute.started).toBe(0);
    expect(collector.snapshot().llm.calls).toBe(0);
  });

  it('aggregates stages, llm calls, transport retries and failures from real observer events', () => {
    const collector = createMetricsCollector();
    const observer = createObserver({ onEvent: collector.onEvent });
    const prompt = observer.start('prompt');
    const generate = prompt.start('generate', {}, { attempt: 1 });
    generate.llm({
      purpose: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 1,
      endMs: 11,
      chars: 100,
      usage: { promptTokens: 40, completionTokens: 8 },
      attempt: 1,
    });
    generate.llm({
      purpose: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 1,
      endMs: 5,
      chars: 50,
      usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 3, reasoningTokens: 1 },
    });
    generate.llm({
      purpose: 'generate',
      provider: 'p',
      model: 'm',
      status: 'error',
      startMs: 1,
      endMs: 4,
      chars: 50,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
    });
    generate.end({ status: 'ok' });
    prompt.end({ status: 'ok' });
    const guard = observer.start('guard', undefined, { attempt: 1 });
    guard.end({ status: 'error', errorCode: 'NL2C_E_GUARD_REJECTED', failureClass: 'guard', terminal: false });
    const execute = observer.start('execute');
    execute.end({ status: 'error', errorCode: 'NL2C_E_GUARD_REJECTED', failureClass: 'guard' });
    const skipped = observer.start('render');
    skipped.end({ status: 'skipped' });
    observer.transport({
      attempt: 1,
      maxAttempts: 2,
      status: 'error',
      httpStatus: 429,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      terminal: false,
      startMs: 0,
      endMs: 10,
    });
    observer.transport({ attempt: 2, maxAttempts: 2, status: 'ok', httpStatus: 200, retrying: false, startMs: 0, endMs: 20 });

    const snapshot = collector.snapshot();
    expect(snapshot.events).toBe(15);
    expect(snapshot.traces).toBe(1);
    expect(snapshot.stages.prompt).toMatchObject({ started: 1, ok: 1, failed: 0, skipped: 0 });
    expect(snapshot.stages.generate).toMatchObject({ started: 1, ok: 1, failed: 0, skipped: 0 });
    expect(snapshot.stages.guard).toMatchObject({ started: 1, ok: 0, failed: 1, skipped: 0 });
    expect(snapshot.stages.execute).toMatchObject({ started: 1, ok: 0, failed: 1, skipped: 0 });
    expect(snapshot.stages.render).toMatchObject({ started: 1, ok: 0, failed: 0, skipped: 1 });
    expect(snapshot.stages.guard.totalMs).toBeGreaterThanOrEqual(0);

    expect(snapshot.llm).toMatchObject({
      calls: 3,
      errors: 1,
      unbilled: 0,
      promptTokens: 50,
      completionTokens: 10,
      cachedPromptTokens: 3,
      reasoningTokens: 1,
    });
    expect(snapshot.llm.byPurpose.generate).toEqual({
      calls: 3,
      errors: 1,
      totalMs: 17,
      promptTokens: 50,
      completionTokens: 10,
      cachedPromptTokens: 3,
      reasoningTokens: 1,
    });
    expect(snapshot.transport).toEqual({ attempts: 2, retries: 1, errors: 1, httpStatuses: { '429': 1, '200': 1 } });
    expect(snapshot.failures).toEqual({
      total: 2,
      terminal: 1,
      byClass: { guard: 2 },
      byCode: { NL2C_E_GUARD_REJECTED: 2 },
      byStage: { guard: 1, execute: 1 },
    });
  });

  it('fills defaults for manually fed events, separates unlabelled and unbilled calls, and isolates snapshots', () => {
    const collector = createMetricsCollector();
    const base = { traceId: 't1', spanId: 's1', startMs: 10 };
    collector.onEvent({
      kind: 'stage',
      ...base,
      stage: 'execute',
      phase: 'start',
    });
    collector.onEvent({
      kind: 'stage',
      ...base,
      stage: 'execute',
      phase: 'end',
      endMs: 25,
    } as ObservabilityEvent);
    collector.onEvent({
      kind: 'stage',
      ...base,
      stage: 'rewrite',
      phase: 'end',
      status: 'error',
      durationMs: 7,
    } as ObservabilityEvent);
    collector.onEvent({
      kind: 'stage',
      ...base,
      traceId: 't2',
      stage: 'rewrite',
      phase: 'start',
    });
    collector.onEvent({
      kind: 'llm',
      traceId: 't2',
      spanId: 's2',
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      startMs: 1,
      endMs: 3,
      durationMs: 2,
      chars: 10,
      images: 0,
    });
    collector.onEvent({
      kind: 'llm',
      traceId: 't2',
      spanId: 's3',
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'error',
      startMs: 4,
      endMs: 6,
      durationMs: 2,
      chars: 10,
      images: 0,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
    });
    collector.onEvent({
      kind: 'llm',
      traceId: 't2',
      spanId: 's4',
      stage: 'generate',
      provider: 'p',
      model: 'm',
      status: 'ok',
      purpose: 'plan',
      startMs: 7,
      endMs: 8,
      durationMs: 1,
      chars: 5,
      images: 0,
      usage: { promptTokens: 2, completionTokens: 1 },
    });
    collector.onEvent({
      kind: 'transport',
      traceId: 't2',
      spanId: 's5',
      stage: 'transport',
      attempt: 1,
      maxAttempts: 1,
      status: 'ok',
      startMs: 1,
      endMs: 2,
      durationMs: 1,
    });

    let snapshot = collector.snapshot();
    expect(snapshot.traces).toBe(2);
    expect(snapshot.stages.execute).toMatchObject({ started: 1, ok: 1, totalMs: 15, maxMs: 15 });
    expect(snapshot.stages.rewrite).toMatchObject({ started: 1, failed: 1, totalMs: 7, maxMs: 7 });
    expect(snapshot.failures).toMatchObject({ total: 1, terminal: 1, byStage: { rewrite: 1 } });
    expect(snapshot.llm).toMatchObject({
      calls: 3,
      errors: 1,
      unbilled: 1,
      totalMs: 5,
      promptTokens: 2,
      completionTokens: 1,
    });
    expect(snapshot.llm.byPurpose.unlabelled).toMatchObject({ calls: 2, errors: 1, totalMs: 4 });
    expect(snapshot.llm.byPurpose.plan).toMatchObject({ calls: 1, errors: 0, totalMs: 1, promptTokens: 2 });
    expect(snapshot.transport).toEqual({ attempts: 1, retries: 0, errors: 0, httpStatuses: {} });

    snapshot = collector.snapshot();
    (snapshot.llm.byPurpose as Record<string, unknown>).plan = undefined;
    expect(collector.snapshot().llm.byPurpose.plan?.calls).toBe(1);

    // A second end with no endMs and no duration contributes zero and still defaults to ok.
    collector.onEvent({ kind: 'stage', ...base, stage: 'ground', phase: 'end' } as ObservabilityEvent);
    expect(collector.snapshot().stages.ground).toMatchObject({ ok: 1, totalMs: 0, maxMs: 0 });

    // Both maps count repeated keys through the existing-bucket branch.
    collector.onEvent({
      kind: 'transport',
      traceId: 't2',
      spanId: 's6',
      stage: 'transport',
      attempt: 1,
      maxAttempts: 1,
      status: 'error',
      httpStatus: 500,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      startMs: 1,
      endMs: 2,
      durationMs: 1,
    });
    collector.onEvent({
      kind: 'transport',
      traceId: 't2',
      spanId: 's7',
      stage: 'transport',
      attempt: 2,
      maxAttempts: 2,
      status: 'error',
      httpStatus: 500,
      errorCode: 'NL2C_E_LLM_UNAVAILABLE',
      retrying: true,
      startMs: 1,
      endMs: 2,
      durationMs: 1,
    });
    expect(collector.snapshot().transport).toMatchObject({
      attempts: 3,
      retries: 2,
      errors: 2,
      httpStatuses: { '500': 2 },
    });

    const beforeReset = collector.snapshot().startedAt;
    collector.reset();
    const reset = collector.snapshot();
    expect(reset.events).toBe(0);
    expect(reset.traces).toBe(0);
    expect(reset.startedAt).toBeGreaterThanOrEqual(beforeReset);
    expect(reset.failures).toEqual({ total: 0, terminal: 0, byClass: {}, byCode: {}, byStage: {} });
  });
});
