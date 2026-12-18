import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PARITY_METRICS,
  PARITY_MINIMUM_RUNS,
  PARITY_MODEL,
  PARITY_PROTOCOL_VERSION,
  aggregateArms,
  armFromLive,
  armFromLiveReceipt,
  collectOfflineArm,
  compareArms,
  compareMultiRun,
  describeArm,
  describeMultiRun,
  describeParity,
  validateMultiRunReading,
  fingerprintOf,
  main,
  parseArgs,
  runParity,
  summarizeArm,
  validateArmReading,
} from '../eval/ux/parity.js';
import type { ParityArmReading, ParityQuestion, ParityReport } from '../eval/ux/parity.js';
import { runLiveReading } from '../eval/ux/live.js';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import type { HostModel } from '../eval/ux/readings.js';

const directories: string[] = [];

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-ux-parity-test-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

/** Keep an arm's summary consistent with its records after a test edits one of them. */
function recomputed(arm: ParityArmReading, questions: readonly ParityQuestion[]): ParityArmReading {
  return { ...arm, questions, summary: summarizeArm(questions, arm.probes) };
}

describe('the parity fingerprint and metric ledger', () => {
  it('pins a dataset, model and turn budget to hex digests that differ when any input does', () => {
    const base = fingerprintOf('ux-orders', 'deepseek-chat', 6);
    expect(base.protocolVersion).toBe(PARITY_PROTOCOL_VERSION);
    expect(base.dataset).toBe('ux-orders');
    expect(base.model).toBe('deepseek-chat');
    expect(base.maxTurns).toBe(6);
    expect(base.fixtureDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(base.questionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOf('ux-orders', 'deepseek-chat')).toEqual(fingerprintOf('ux-orders', 'deepseek-chat', 6));
    expect(fingerprintOf('ux-tickets', 'deepseek-chat', 6).fixtureDigest).not.toBe(base.fixtureDigest);
    expect(fingerprintOf('ux-tickets', 'deepseek-chat', 6).questionDigest).not.toBe(base.questionDigest);
    expect(fingerprintOf('ux-orders', 'other-model', 6).fixtureDigest).toBe(base.fixtureDigest);
    expect(fingerprintOf('ux-orders', 'deepseek-chat', 4).maxTurns).toBe(4);
  });

  it('summarizes correctness, steps, retries, failure paths and latency percentiles', () => {
    const questions: ParityQuestion[] = Array.from({ length: 20 }, (_, index) => ({
      id: `q${String(index)}`,
      question: 'q',
      outcome: index === 19 ? 'failed' : 'ok',
      failurePath: index === 18 ? 'tool-error-retried' : index === 19 ? 'step-limit' : 'none',
      steps: index === 18 ? 2 : 1,
      toolCalls: index === 18 ? 2 : 1,
      retries: index === 18 ? 1 : 0,
      latencyMs: (index + 1) * 10,
      verdict: index < 15 ? 'correct' : index === 19 ? 'unanswered' : 'incorrect',
    }));
    const probes = [
      { id: 'p1', outcome: 'recovered' as const, steps: 2, toolCalls: 2, retries: 1 },
      { id: 'p2', outcome: 'ok' as const, steps: 1, toolCalls: 1, retries: 0 },
    ];
    const summary = summarizeArm(questions, probes);
    expect(summary.questions).toBe(20);
    expect(summary.correct).toBe(15);
    expect(summary.incorrect).toBe(4);
    expect(summary.unanswered).toBe(1);
    expect(summary.accuracyPercent).toBe(75);
    expect(summary.totalSteps).toBe(21);
    expect(summary.medianSteps).toBe(1);
    expect(summary.maxSteps).toBe(2);
    expect(summary.totalToolCalls).toBe(21);
    expect(summary.totalRetries).toBe(1);
    expect(summary.failedQuestions).toBe(1);
    expect(summary.questionsWithFailurePath).toBe(2);
    expect(summary.probeFailures).toBe(1);
    expect(summary.totalLatencyMs).toBe(2100);
    expect(summary.medianLatencyMs).toBe(105);
    // Nearest-rank p95 over 20 ordered values is the 19th, 190ms.
    expect(summary.p95LatencyMs).toBe(190);
    expect(summarizeArm([], [])).toMatchObject({ questions: 0, accuracyPercent: 0, medianSteps: 0, p95LatencyMs: 0, probeFailures: 0 });
  });
});

describe('collecting the nl2charts arm offline', () => {
  it('answers the twelve questions through the real host with a scripted model and no network', async () => {
    const arm = await collectOfflineArm('ux-orders');
    expect(arm.descriptor).toEqual({
      armId: 'nl2charts-mcp',
      kind: 'nl2charts-mcp',
      hosting: 'self-hosted',
      product: 'nl2charts',
      latencyBasis: 'harness-only',
      runs: 1,
      model: PARITY_MODEL,
    });
    expect(arm.fingerprint).toEqual(fingerprintOf('ux-orders', PARITY_MODEL, 6));
    expect(arm.questions).toHaveLength(12);
    expect(arm.questions.every((question) => question.verdict === 'correct')).toBe(true);
    expect(arm.questions.every((question) => question.failurePath === 'none')).toBe(true);
    expect(arm.questions.every((question) => Number.isInteger(question.latencyMs) && question.latencyMs >= 0)).toBe(true);
    expect(arm.summary.accuracyPercent).toBe(100);
    expect(arm.summary.totalSteps).toBe(12);
    expect(arm.summary.totalRetries).toBe(0);
    expect(arm.probes.map((probe) => probe.id)).toEqual([
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
    expect(validateArmReading(arm)).toEqual([]);
  });

  it('answers the nine ticket questions, including the follow-ups and the declined average', async () => {
    const arm = await collectOfflineArm('ux-tickets', 4);
    expect(arm.questions).toHaveLength(9);
    expect(arm.summary.correct).toBe(9);
    expect(arm.summary.accuracyPercent).toBe(100);
    expect(arm.fingerprint.maxTurns).toBe(4);
    expect(validateArmReading(arm)).toEqual([]);
  });

  it('converts a live reading and keeps the live model and end-to-end latency basis', async () => {
    const agent: LlmProvider = {
      id: 'agent',
      model: 'live-model',
      complete: async (request) => {
        const last = request.messages.at(-1)!.content;
        const question = last.startsWith('Tool ') ? last : last;
        if (last.startsWith('You answer')) return { text: '{"tool":"ask_question","arguments":{"question":"How many orders are there?"}}', model: 'live-model' };
        if (question.includes('returned') || question.includes('How many orders')) return { text: '{"answer":"6"}', model: 'live-model' };
        return { text: '{"answer":"6"}', model: 'live-model' };
      },
    };
    const host: HostModel = {
      modelName: 'live-model',
      apiKey: 'offline-host',
      provider: { id: 'host', model: 'live-model', complete: async () => ({ text: 'SELECT 1 AS n', model: 'live-model' }) },
    };
    const reading = await runLiveReading(
      { baseUrl: 'http://ux.instrument/v1', model: 'live-model', apiKey: 'k', maxTurns: 3 },
      { agent, host },
    );
    const arm = armFromLive(reading, { maxTurns: 3 });
    expect(arm.descriptor).toMatchObject({
      armId: 'nl2charts-mcp',
      kind: 'nl2charts-mcp',
      hosting: 'self-hosted',
      product: 'nl2charts',
      latencyBasis: 'end-to-end',
      runs: 1,
      model: 'live-model',
    });
    expect(arm.fingerprint).toEqual(fingerprintOf('ux-orders', 'live-model', 3));
    expect(arm.questions[0]!.latencyMs).toBe(reading.questions[0]!.latencyMs);
    expect(arm.questions[0]!.failurePath).toBe(reading.questions[0]!.failurePath);
    expect(arm.questions[0]!.verdict).toBe('correct');
    expect(validateArmReading(arm)).toEqual([]);
    const custom = armFromLive(reading, {
      descriptor: { armId: 'other', kind: 'grafana-assistant', hosting: 'cloud', product: 'grafana', latencyBasis: 'harness-only', runs: 3 },
    });
    expect(custom.descriptor.kind).toBe('grafana-assistant');
    expect(custom.descriptor.runs).toBe(3);
  });
});

describe('validating an arm reading', () => {
  it('rejects values that are not shaped like an arm and names the field', () => {
    expect(validateArmReading(null)).toEqual(['reading must be an object']);
    expect(validateArmReading([])).toEqual(['reading must be an object']);
    expect(validateArmReading('x')).toEqual(['reading must be an object']);
  });

  it('rejects descriptor, fingerprint, question, probe and summary defects', async () => {
    const arm = await collectOfflineArm();
    const clone = (): ParityArmReading => JSON.parse(JSON.stringify(arm)) as ParityArmReading;

    const badDescriptor = clone() as unknown as { descriptor: Record<string, unknown> };
    badDescriptor.descriptor.kind = 'unknown';
    badDescriptor.descriptor.hosting = 'on-prem';
    badDescriptor.descriptor.latencyBasis = 'estimate';
    badDescriptor.descriptor.runs = 0;
    badDescriptor.descriptor.armId = '';
    badDescriptor.descriptor.product = '';
    badDescriptor.descriptor.model = '';
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.kind/);
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.hosting/);
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.latencyBasis/);
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.runs/);
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.armId/);
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.product/);
    expect(validateArmReading(badDescriptor).join('|')).toMatch(/descriptor\.model/);
    expect(validateArmReading({ ...clone(), descriptor: null }).join('|')).toMatch(/descriptor must be an object/);

    const badFingerprint = clone() as unknown as { fingerprint: Record<string, unknown>; descriptor: Record<string, unknown> };
    badFingerprint.fingerprint.protocolVersion = 99;
    badFingerprint.fingerprint.dataset = 'other';
    badFingerprint.fingerprint.model = 'mismatch';
    badFingerprint.fingerprint.maxTurns = 0;
    expect(validateArmReading(badFingerprint).join('|')).toMatch(/fingerprint\.protocolVersion/);
    expect(validateArmReading(badFingerprint).join('|')).toMatch(/fingerprint\.dataset/);
    expect(validateArmReading(badFingerprint).join('|')).toMatch(/fingerprint\.model must equal descriptor\.model/);
    expect(validateArmReading(badFingerprint).join('|')).toMatch(/fingerprint\.maxTurns/);
    expect(validateArmReading({ ...clone(), fingerprint: null }).join('|')).toMatch(/fingerprint must be an object/);

    const badDigest = clone();
    (badDigest.fingerprint as { fixtureDigest: string }).fixtureDigest = 'deadbeef';
    (badDigest.fingerprint as { questionDigest: string }).questionDigest = 'deadbeef';
    expect(validateArmReading(badDigest).join('|')).toMatch(/fixtureDigest does not match/);
    expect(validateArmReading(badDigest).join('|')).toMatch(/questionDigest does not match/);

    const missingQuestion = clone();
    (missingQuestion as unknown as { questions: ParityQuestion[] }).questions.pop();
    expect(validateArmReading(missingQuestion).join('|')).toMatch(/expected 12 question\(s\)/);

    const badQuestion = clone();
    const record = (badQuestion.questions as unknown as Record<string, unknown>[])[0]!;
    record.id = 'q99';
    record.question = 'other';
    record.outcome = 'weird';
    record.verdict = 'maybe';
    record.failurePath = '';
    record.steps = -1;
    record.toolCalls = 1.5;
    record.retries = -2;
    record.latencyMs = -1;
    const errors = validateArmReading(badQuestion).join('|');
    expect(errors).toMatch(/questions\[0\]\.id/);
    expect(errors).toMatch(/questions\[0\]\.question/);
    expect(errors).toMatch(/questions\[0\]\.outcome/);
    expect(errors).toMatch(/questions\[0\]\.verdict/);
    expect(errors).toMatch(/questions\[0\]\.failurePath/);
    expect(errors).toMatch(/questions\[0\]\.steps/);
    expect(errors).toMatch(/questions\[0\]\.toolCalls/);
    expect(errors).toMatch(/questions\[0\]\.retries/);
    expect(errors).toMatch(/questions\[0\]\.latencyMs/);
    expect(validateArmReading({ ...clone(), questions: 'x' }).join('|')).toMatch(/questions must be an array/);
    const nonObjectQuestion = clone();
    (nonObjectQuestion as unknown as { questions: unknown[] }).questions[0] = null;
    expect(validateArmReading(nonObjectQuestion).join('|')).toMatch(/questions\[0\] must be an object/);

    const badProbe = clone();
    (badProbe as unknown as { probes: unknown[] }).probes[0] = null;
    expect(validateArmReading(badProbe).join('|')).toMatch(/probes\[0\] must be an object/);
    const badProbeFields = clone();
    const probe = (badProbeFields.probes as unknown as Record<string, unknown>[])[0]!;
    probe.id = '';
    probe.outcome = 'weird';
    probe.steps = -1;
    probe.toolCalls = 1.5;
    probe.retries = -2;
    const probeErrors = validateArmReading(badProbeFields).join('|');
    expect(probeErrors).toMatch(/probes\[0\]\.id/);
    expect(probeErrors).toMatch(/probes\[0\]\.outcome/);
    expect(probeErrors).toMatch(/probes\[0\]\.steps/);
    expect(probeErrors).toMatch(/probes\[0\]\.toolCalls/);
    expect(probeErrors).toMatch(/probes\[0\]\.retries/);
    expect(validateArmReading({ ...clone(), probes: 'x' }).join('|')).toMatch(/probes must be an array/);

    const tampered = clone() as unknown as { summary: Record<string, unknown> };
    tampered.summary.correct = 99;
    expect(validateArmReading(tampered).join('|')).toMatch(/summary does not match the question records/);
    expect(validateArmReading({ ...clone(), summary: null }).join('|')).toMatch(/summary must be an object/);
  });

  it('re-validates an archived receipt only when asked for the protocol version it was written under', async () => {
    const arm = await collectOfflineArm();
    const archived = {
      ...arm,
      fingerprint: { ...arm.fingerprint, protocolVersion: 1 },
    };
    expect(validateArmReading(archived)).toContain(
      `fingerprint.protocolVersion must be ${PARITY_PROTOCOL_VERSION}`,
    );
    expect(validateArmReading(archived, { protocolVersion: 1 })).toEqual([]);
    expect(validateArmReading(archived, { protocolVersion: 2 })).toContain('fingerprint.protocolVersion must be 2');
  });
});

describe('comparing two arms', () => {
  it('refuses a comparison without a reference arm', async () => {
    const ours = await collectOfflineArm();
    const comparison = compareArms(ours);
    expect(comparison).toEqual({ status: 'not-comparable', reasons: ['reference-arm-absent'], claim: 'none' });
  });

  it('reports invalid inputs with the side they came from', async () => {
    const ours = await collectOfflineArm();
    const invalidOurs = compareArms(null, ours);
    expect(invalidOurs.status).toBe('invalid');
    expect(invalidOurs.reasons[0]).toMatch(/^ours: reading must be an object/);
    const invalidReference = compareArms(ours, { nope: true });
    expect(invalidReference.status).toBe('invalid');
    expect(invalidReference.reasons.some((reason) => reason.startsWith('reference: '))).toBe(true);
  });

  it('refuses arms that differ in fingerprint, latency basis or probe set', async () => {
    const ours = await collectOfflineArm();
    const arm = JSON.parse(JSON.stringify(ours)) as ParityArmReading;
    const tickets = await collectOfflineArm('ux-tickets');
    const crossDataset = compareArms(ours, tickets);
    expect(crossDataset.status).toBe('not-comparable');
    expect(crossDataset.reasons).toContain('dataset-mismatch');

    const otherModel = JSON.parse(JSON.stringify(arm)) as unknown as { descriptor: Record<string, unknown>; fingerprint: Record<string, unknown> };
    otherModel.descriptor.model = 'another-model';
    otherModel.fingerprint.model = 'another-model';
    expect(compareArms(ours, otherModel).reasons).toContain('model-mismatch');

    const otherTurns = JSON.parse(JSON.stringify(arm)) as unknown as { fingerprint: Record<string, unknown> };
    otherTurns.fingerprint.maxTurns = 4;
    expect(compareArms(ours, otherTurns).reasons).toContain('max-turns-mismatch');

    const endToEnd = JSON.parse(JSON.stringify(arm)) as ParityArmReading;
    (endToEnd.descriptor as { latencyBasis: string }).latencyBasis = 'end-to-end';
    expect(compareArms(ours, endToEnd).reasons).toEqual(['latency-basis-mismatch']);

    const probes = JSON.parse(JSON.stringify(arm)) as ParityArmReading;
    (probes.probes as unknown as Record<string, unknown>[])[0]!.id = 'other-probe';
    const comparison = compareArms(ours, probes);
    expect(comparison.status).toBe('not-comparable');
    expect(comparison.reasons).toContain('probe-set-mismatch');
  });

  it('computes deltas and leaves the claim empty when the runs are below the minimum', async () => {
    const ours = await collectOfflineArm();
    const reference = JSON.parse(JSON.stringify(ours)) as ParityArmReading;
    const comparison = compareArms(ours, reference);
    expect(comparison.status).toBe('comparable');
    expect(comparison.claim).toBe('none');
    expect(comparison.deltas).toEqual({
      accuracyPp: 0,
      totalSteps: 0,
      toolCalls: 0,
      retries: 0,
      questionsWithFailurePath: 0,
      probeFailures: 0,
      medianLatencyMs: 0,
      p95LatencyMs: 0,
    });
    expect(comparison.eligibility?.eligible).toBe(false);
    expect(comparison.eligibility?.unmet).toContain('runs-below-minimum');
    expect(comparison.eligibility?.unmet).toContain('no-metric-better-than-reference');
  });

  it('marks a pre-registered non-inferiority win eligible only when every dimension holds', async () => {
    const ours = await collectOfflineArm();
    const withRuns = (arm: ParityArmReading, runs: number): ParityArmReading => ({
      ...arm,
      descriptor: { ...arm.descriptor, runs },
    });
    const worseQuestions = (arm: ParityArmReading): ParityArmReading => {
      const questions = arm.questions.map((question, index) =>
        index === 0
          ? { ...question, verdict: 'incorrect' as const, latencyMs: question.latencyMs + 50, steps: 2, toolCalls: 2, retries: 1, failurePath: 'tool-error-retried' }
          : { ...question, latencyMs: question.latencyMs + 20 },
      );
      return recomputed(arm, questions);
    };
    const reference = worseQuestions(withRuns(JSON.parse(JSON.stringify(ours)) as ParityArmReading, PARITY_MINIMUM_RUNS));
    const oursThree = withRuns(ours, PARITY_MINIMUM_RUNS);
    const win = compareArms(oursThree, reference);
    expect(win.status).toBe('comparable');
    expect(win.eligibility).toEqual({ eligible: true, unmet: [] });
    expect(win.deltas!.accuracyPp).toBeGreaterThan(0);
    expect(win.deltas!.p95LatencyMs).toBeLessThan(0);
    expect(win.claim).toBe('none');

    const losing = compareArms(reference, oursThree);
    expect(losing.eligibility?.eligible).toBe(false);
    expect(losing.eligibility?.unmet).toEqual(
      expect.arrayContaining([
        'accuracy-below-reference',
        'steps-worse-than-reference',
        'tool-calls-worse-than-reference',
        'retries-worse-than-reference',
        'failure-paths-worse-than-reference',
        'latency-p50-worse-than-reference',
        'latency-p95-worse-than-reference',
      ]),
    );

    const oursSlow = recomputed(
      oursThree,
      oursThree.questions.map((question) => ({ ...question, latencyMs: question.latencyMs + 10 })),
    );
    const referenceCheaper = recomputed(
      reference,
      reference.questions.map((question) => ({ ...question, latencyMs: 0 })),
    );
    expect(compareArms(oursSlow, referenceCheaper).eligibility?.unmet).toEqual([
      'latency-p50-worse-than-reference',
      'latency-p95-worse-than-reference',
    ]);
  });
});

describe('the parity command', () => {
  it('writes a protocol reading that refuses to compare without a reference', async () => {
    const directory = scratch();
    const out = join(directory, 'nested', 'parity.json');
    const report = await runParity({ dataset: 'ux-orders' });
    expect(report.instrument).toBe('ux-parity');
    expect(report.protocolVersion).toBe(PARITY_PROTOCOL_VERSION);
    expect(report.protocol.claim).toBe('none');
    expect(report.protocol.metrics.map((metric) => metric.id)).toEqual([
      'answer-correctness',
      'steps',
      'tool-calls',
      'retries',
      'failure-paths',
      'latency',
    ]);
    expect(report.reference).toEqual({ present: false });
    expect(report.comparison).toEqual({ status: 'not-comparable', reasons: ['reference-arm-absent'], claim: 'none' });
    const lines = describeParity(report);
    expect(lines[0]).toContain('ux-orders: 12 questions');
    expect(lines[0]).toContain('harness-only');
    expect(lines.join('\n')).toContain('answers: correct 12, incorrect 0, unanswered 0 (100%');
    expect(lines.at(-1)).toContain('comparison: not-comparable');
    expect(lines.at(-1)).toContain('claim: none');

    const logs: string[] = [];
    const code = await main(['--out', out, '--dataset', 'ux-orders'], { log: (line) => logs.push(line) });
    expect(code).toBe(0);
    expect(logs).toEqual(describeParity(JSON.parse(readFileSync(out, 'utf8')) as ParityReport));

    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const defaultOut = join(directory, 'default-log.json');
      expect(await main(['--out', defaultOut])).toBe(0);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts a matching reference receipt and reports a comparable, empty-claim ledger', async () => {
    const directory = scratch();
    const ours = await collectOfflineArm();
    const reference = join(directory, 'reference.json');
    writeFileSync(reference, JSON.stringify(ours));
    const report = await runParity({ referencePath: reference });
    expect(report.reference).toEqual({ present: true, path: reference });
    expect(report.comparison.status).toBe('comparable');
    expect(report.comparison.claim).toBe('none');
    expect(describeParity(report).at(-1)).toContain('comparison: comparable');
  });

  it('treats a missing or malformed reference receipt as invalid rather than absent', async () => {
    const directory = scratch();
    const missing = await runParity({ referencePath: join(directory, 'missing.json') });
    expect(missing.reference.present).toBe(true);
    expect(missing.comparison.status).toBe('invalid');
    expect(missing.comparison.reasons[0]).toMatch(/^reference: /);
    const malformed = join(directory, 'malformed.json');
    writeFileSync(malformed, '{not json');
    const broken = await runParity({ referencePath: malformed });
    expect(broken.comparison.status).toBe('invalid');
    expect(broken.comparison.reasons[0]).toMatch(/^reference: /);
  });

  it('parses flags and rejects a bad dataset or argument', () => {
    expect(parseArgs([])).toEqual({
      out: expect.stringMatching(/eval[\\/]out[\\/]ux-parity\.json$/),
      dataset: 'ux-orders',
    });
    expect(parseArgs(['--out', '/tmp/p.json', '--dataset', 'ux-tickets', '--reference', '/tmp/r.json'])).toEqual({
      out: '/tmp/p.json',
      dataset: 'ux-tickets',
      reference: '/tmp/r.json',
    });
    expect(() => parseArgs(['--dataset', 'ux-nope'])).toThrow(/--dataset must be one of ux-orders, ux-tickets/);
    expect(() => parseArgs(['--out'])).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--bogus'])).toThrow(/unrecognized argument --bogus/);
  });

  it('uses an injected reader in main', async () => {
    const directory = scratch();
    const out = join(directory, 'parity.json');
    const report = await runParity({ dataset: 'ux-orders' });
    const logs: string[] = [];
    const code = await main(['--out', out], { log: (line) => logs.push(line), reading: async () => report });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(report);
    expect(logs).toEqual(describeParity(report));
  });
});

describe('filing a live reading as a canonical arm receipt', () => {
  async function liveReading(): Promise<Awaited<ReturnType<typeof runLiveReading>>> {
    const agent: LlmProvider = {
      id: 'agent',
      model: 'live-model',
      complete: async (request) => {
        const last = request.messages.at(-1)!.content;
        if (last.startsWith('You answer')) {
          return { text: '{"tool":"ask_question","arguments":{"question":"How many orders are there?"}}', model: 'live-model' };
        }
        return { text: '{"answer":"6"}', model: 'live-model' };
      },
    };
    const host: HostModel = {
      modelName: 'live-model',
      apiKey: 'offline-host',
      provider: { id: 'host', model: 'live-model', complete: async () => ({ text: 'SELECT 1 AS n', model: 'live-model' }) },
    };
    return runLiveReading(
      { baseUrl: 'http://ux.instrument/v1', model: 'live-model', apiKey: 'k', maxTurns: 3 },
      { agent, host },
    );
  }

  it('converts a valid live reading and keeps the end-to-end basis and model', async () => {
    const reading = await liveReading();
    const arm = armFromLiveReceipt(reading, 3);
    expect(arm).toEqual(armFromLive(reading, { maxTurns: 3 }));
    expect(arm.descriptor.latencyBasis).toBe('end-to-end');
    expect(arm.descriptor.model).toBe('live-model');
    expect(arm.fingerprint).toEqual(fingerprintOf('ux-orders', 'live-model', 3));
    expect(validateArmReading(arm)).toEqual([]);
    expect(describeArm(arm)[0]).toContain('latency end-to-end');
    expect(describeArm(arm)).toHaveLength(3);
  });

  it('refuses receipts that are not a canonical live reading', async () => {
    const reading = await liveReading();
    expect(() => armFromLiveReceipt(null)).toThrow(/must be an object/);
    expect(() => armFromLiveReceipt({ ...reading, instrument: 'ux-live-scripted' })).toThrow(/instrument must be ux-live/);
    expect(() => armFromLiveReceipt({ ...reading, dataset: 'ux-nope' })).toThrow(/dataset must be one of ux-orders, ux-tickets/);
    expect(() => armFromLiveReceipt({ ...reading, model: '  ' })).toThrow(/model must be a non-empty string/);
    expect(() => armFromLiveReceipt(reading, 0)).toThrow(/maxTurns must be a positive integer/);
    const missing = { ...reading, questions: reading.questions.slice(0, 3) };
    expect(() => armFromLiveReceipt(missing)).toThrow(/not a canonical source: questions expected 12/);
    const badProbe = { ...reading, probes: [{ id: '', outcome: 'ok', steps: 0, toolCalls: 0, retries: 0 }] };
    expect(() => armFromLiveReceipt(badProbe)).toThrow(/probes\[0\]\.id must be a non-empty string/);
  });

  it('writes the arm receipt through the command and compares it against a reference', async () => {
    const directory = scratch();
    const reading = await liveReading();
    const source = join(directory, 'ux-live.json');
    writeFileSync(source, JSON.stringify(reading));
    const out = join(directory, 'nested', 'ux-parity-arm.json');
    const logs: string[] = [];
    const code = await main(
      ['--from-live', source, '--out', out, '--dataset', 'ux-orders', '--max-turns', '3'],
      { log: (line) => logs.push(line) },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as ParityArmReading;
    expect(written).toEqual(armFromLiveReceipt(reading, 3));
    expect(logs.slice(0, 3)).toEqual(describeArm(written));
    expect(logs.at(-1)).toBe('comparison: not-comparable (reference-arm-absent); claim: none');

    const reference = join(directory, 'reference.json');
    writeFileSync(reference, JSON.stringify(written));
    const matched: string[] = [];
    const matchedCode = await main(
      ['--from-live', source, '--out', join(directory, 'matched.json'), '--dataset', 'ux-orders', '--max-turns', '3', '--reference', reference],
      { log: (line) => matched.push(line) },
    );
    expect(matchedCode).toBe(0);
    expect(matched.at(-1)).toBe('comparison: comparable; claim: none');

    const defaulted: string[] = [];
    const defaultedCode = await main(
      ['--from-live', source, '--out', join(directory, 'defaulted.json'), '--dataset', 'ux-orders'],
      { log: (line) => defaulted.push(line) },
    );
    expect(defaultedCode).toBe(0);
    expect(JSON.parse(readFileSync(join(directory, 'defaulted.json'), 'utf8'))).toMatchObject({
      fingerprint: { maxTurns: 6 },
    });

    const offlineOut = join(directory, 'offline.json');
    const offlineLogs: string[] = [];
    const offlineCode = await main(
      ['--dataset', 'ux-tickets', '--out', offlineOut],
      { log: (line) => offlineLogs.push(line) },
    );
    expect(offlineCode).toBe(0);
    expect(offlineLogs).toEqual(describeParity(JSON.parse(readFileSync(offlineOut, 'utf8')) as ParityReport));

    const brokenReference = join(directory, 'broken.json');
    writeFileSync(brokenReference, '{not json');
    const brokenLogs: string[] = [];
    const brokenCode = await main(
      ['--from-live', source, '--out', join(directory, 'broken-arm.json'), '--dataset', 'ux-orders', '--max-turns', '3', '--reference', brokenReference],
      { log: (line) => brokenLogs.push(line) },
    );
    expect(brokenCode).toBe(1);
    expect(brokenLogs.at(-1)).toMatch(/^comparison: invalid \(reference: /);

    await expect(
      main(['--from-live', source, '--out', join(directory, 'wrong.json'), '--dataset', 'ux-tickets', '--max-turns', '3'], { log: () => {} }),
    ).rejects.toThrow(/does not match the live reading dataset ux-orders/);
  });

  it('parses the live flags and rejects a bad turn budget', () => {
    expect(parseArgs(['--from-live', '/tmp/live.json', '--dataset', 'ux-tickets', '--max-turns', '4', '--out', '/tmp/a.json'])).toEqual({
      out: '/tmp/a.json',
      dataset: 'ux-tickets',
      fromLive: '/tmp/live.json',
      maxTurns: 4,
    });
    expect(parseArgs(['--from-live', '/tmp/live.json', '--out', '/tmp/a.json'])).toEqual({
      out: '/tmp/a.json',
      dataset: 'ux-orders',
      fromLive: '/tmp/live.json',
    });
    expect(() => parseArgs(['--max-turns', '0'])).toThrow(/--max-turns needs a positive integer/);
    expect(() => parseArgs(['--max-turns', '1.5'])).toThrow(/--max-turns needs a positive integer/);
    expect(parseArgs(['--from-live', '/tmp/live.json', '--rejudge', '--out', '/tmp/a.json'])).toEqual({
      out: '/tmp/a.json',
      dataset: 'ux-orders',
      fromLive: '/tmp/live.json',
      rejudge: true,
    });
    expect(() => parseArgs(['--rejudge'])).toThrow(/--rejudge is only valid with --from-live/);
  });

  it('migrates a frozen v1 reading to refusal judge v2 only through an explicit --rejudge', async () => {
    const directory = scratch();
    const reading = await liveReading();
    const refusalIndex = reading.questions.findIndex((question) => question.id === 'q12-unanswerable');
    expect(refusalIndex).toBeGreaterThanOrEqual(0);
    const v2Only = 'tax is a text field of labels.';
    const legacyQuestions = reading.questions.map((question, index) =>
      index === refusalIndex ? { ...question, answer: v2Only, verdict: 'incorrect' as const } : question,
    );
    const legacy = { ...reading, questions: legacyQuestions };
    // Without --rejudge the stored verdict is carried verbatim; with it the answer is judged v2.
    expect(armFromLiveReceipt(legacy, 3).questions[refusalIndex]?.verdict).toBe('incorrect');
    const migrated = armFromLiveReceipt(legacy, 3, { rejudge: true });
    expect(migrated.fingerprint.protocolVersion).toBe(PARITY_PROTOCOL_VERSION);
    expect(migrated.questions[refusalIndex]?.verdict).toBe('correct');
    expect(validateArmReading(migrated)).toEqual([]);

    const inconsistent = {
      ...reading,
      questions: reading.questions.map((question, index) =>
        index === refusalIndex ? { ...question, answer: v2Only, verdict: 'unanswered' as const } : question,
      ),
    };
    expect(() => armFromLiveReceipt(inconsistent, 3, { rejudge: true })).toThrow(
      /q12-unanswerable verdict unanswered matches neither the v2 judge nor the v1 judge/,
    );

    const source = join(directory, 'legacy-live.json');
    writeFileSync(source, JSON.stringify(legacy));
    const out = join(directory, 'migrated-arm.json');
    const logs: string[] = [];
    const code = await main(
      ['--from-live', source, '--out', out, '--dataset', 'ux-orders', '--max-turns', '3', '--rejudge'],
      { log: (line) => logs.push(line) },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as ParityArmReading;
    expect(written.questions[refusalIndex]?.verdict).toBe('correct');
    expect(written.summary.correct).toBe(migrated.summary.correct);
    expect(logs.slice(0, 3)).toEqual(describeArm(written));
  });
});

describe('filing several runs of one arm as a multi-run reading', () => {
  async function offlineArm(latencyBoostMs = 0, verdictFlip = false): Promise<ParityArmReading> {
    const base = await collectOfflineArm('ux-orders');
    // Wall-clock latency varies run to run; pin it so comparisons in these tests are deterministic.
    const questions = base.questions.map((question, index) =>
      index === 0 && verdictFlip
        ? { ...question, verdict: 'incorrect' as const, latencyMs: 100 + index + latencyBoostMs }
        : { ...question, latencyMs: 100 + index + latencyBoostMs },
    );
    return recomputed(base, questions);
  }

  it('aggregates the run means and dispersion and validates the folded receipt', async () => {
    const first = await offlineArm(0);
    const second = await offlineArm(10);
    const third = await offlineArm(20);
    const multi = aggregateArms([first, second, third]);
    expect(multi.protocolVersion).toBe(PARITY_PROTOCOL_VERSION);
    expect(multi.descriptor).toEqual({ ...first.descriptor, runs: 3 });
    expect(multi.fingerprint).toEqual(first.fingerprint);
    expect(multi.runs).toHaveLength(3);
    expect(multi.summary.runs).toBe(3);
    expect(multi.summary.questions).toBe(12);
    expect(multi.summary.accuracyPercent).toEqual({ runs: 3, mean: 100, min: 100, max: 100, stdDev: 0 });
    expect(multi.summary.medianLatencyMs.runs).toBe(3);
    expect(multi.summary.medianLatencyMs.max - multi.summary.medianLatencyMs.min).toBe(20);
    expect(multi.summary.medianLatencyMs.stdDev).toBeGreaterThan(0);
    expect(validateMultiRunReading(multi)).toEqual([]);
    const lines = describeMultiRun(multi);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('3 runs x 12 questions');
    expect(lines[0]).toContain('latency harness-only');
    expect(lines[1]).toContain('accuracy mean 100% sd 0');
    expect(lines[2]).toContain('latency median mean');
    const same = aggregateArms([first, first, first]);
    expect(same.summary.medianLatencyMs.stdDev).toBe(0);
    expect(same.summary.totalSteps).toEqual({ runs: 3, mean: 12, min: 12, max: 12, stdDev: 0 });
  });

  it('refuses empty input, invalid receipts, folded receipts and mismatched metadata', async () => {
    const base = await offlineArm();
    expect(() => aggregateArms([])).toThrow(/at least one arm receipt/);
    expect(() => aggregateArms([null as unknown as ParityArmReading])).toThrow(/arm 0 is not a canonical receipt/);
    const folded = { ...base, descriptor: { ...base.descriptor, runs: 2 } };
    expect(() => aggregateArms([folded])).toThrow(/claims 2 runs/);

    const otherModel = {
      ...base,
      descriptor: { ...base.descriptor, model: 'other-model' },
      fingerprint: fingerprintOf('ux-orders', 'other-model', 6),
    };
    expect(() => aggregateArms([base, otherModel])).toThrow(/arm 1 fingerprint differs from arm 0 in model/);

    const otherProduct = { ...base, descriptor: { ...base.descriptor, product: 'other-product' } };
    expect(() => aggregateArms([base, otherProduct])).toThrow(/arm 1 descriptor differs from arm 0 in product/);

    const shorter = recomputed(
      { ...base, probes: base.probes },
      base.questions.slice(0, 11),
    );
    // A twelve-question dataset receipt is refused by the question validator before the count rule.
    expect(() => aggregateArms([base, shorter])).toThrow(/arm 1 is not a canonical receipt: questions expected 12/);

    const tickets = await collectOfflineArm('ux-tickets');
    expect(() => aggregateArms([base, tickets])).toThrow(/arm 1 fingerprint differs from arm 0 in dataset/);
  });

  it('validates a multi-run receipt field by field and refuses tampering', async () => {
    const multi = aggregateArms([await offlineArm(), await offlineArm(5), await offlineArm(10)]);
    expect(validateMultiRunReading(null)).toEqual(['reading must be an object']);
    expect(validateMultiRunReading({ ...multi, protocolVersion: 0 })).toContain(
      `protocolVersion must be ${PARITY_PROTOCOL_VERSION}`,
    );
    expect(validateMultiRunReading({ ...multi, descriptor: null })).toContain('descriptor must be an object');
    expect(validateMultiRunReading({ ...multi, fingerprint: null })).toContain('fingerprint must be an object');
    expect(validateMultiRunReading({ ...multi, runs: [] })).toContain('reading.runs must be a non-empty array');
    expect(validateMultiRunReading({ ...multi, runs: 'nope' })).toContain('reading.runs must be a non-empty array');
    const brokenRun = validateMultiRunReading({ ...multi, runs: [null, ...multi.runs.slice(1)] });
    expect(brokenRun.some((error) => error.startsWith('runs[0]: reading must be an object'))).toBe(true);

    const tamperedSummary = { ...multi, summary: { ...multi.summary, runs: 4 } };
    expect(validateMultiRunReading(tamperedSummary)).toContain('reading.summary does not match the run receipts');
    const tamperedDescriptor = { ...multi, descriptor: { ...multi.descriptor, runs: 2 } };
    expect(validateMultiRunReading(tamperedDescriptor)).toContain('descriptor does not match the run receipts');
    const tamperedFingerprint = { ...multi, fingerprint: { ...multi.fingerprint, maxTurns: 5 } };
    expect(validateMultiRunReading(tamperedFingerprint)).toContain('fingerprint does not match the run receipts');

    const v1 = {
      ...multi,
      protocolVersion: 1,
      fingerprint: { ...multi.fingerprint, protocolVersion: 1 },
      runs: multi.runs.map((run) => ({ ...run, fingerprint: { ...run.fingerprint, protocolVersion: 1 } })),
    };
    expect(validateMultiRunReading(v1)).toContain(`protocolVersion must be ${PARITY_PROTOCOL_VERSION}`);
    expect(validateMultiRunReading(v1)).toContain(
      `runs[0]: fingerprint.protocolVersion must be ${PARITY_PROTOCOL_VERSION}`,
    );
    expect(validateMultiRunReading(v1, { protocolVersion: 1 })).toEqual([]);

    const mixed = [
      multi.runs[0] as ParityArmReading,
      {
        ...(multi.runs[1] as ParityArmReading),
        descriptor: { ...(multi.runs[1] as ParityArmReading).descriptor, model: 'other-model' },
        fingerprint: fingerprintOf('ux-orders', 'other-model', 6),
      },
    ];
    expect(validateMultiRunReading({ ...multi, runs: mixed })).toContain(
      'Error: arm 1 fingerprint differs from arm 0 in model',
    );
  });

  it('compares multi-run readings by run means behind the same claim gate', async () => {
    const run = await offlineArm();
    const multi = aggregateArms([run, run, run]);
    expect(compareMultiRun(null)).toEqual({ status: 'invalid', reasons: ['ours: reading must be an object'], claim: 'none' });
    expect(compareMultiRun(multi)).toEqual({
      status: 'not-comparable',
      reasons: ['reference-arm-absent'],
      claim: 'none',
    });
    expect(compareMultiRun(multi, [])).toMatchObject({
      status: 'invalid',
      reasons: ['reference: reading must be an object'],
      claim: 'none',
    });

    const single = aggregateArms([run]);
    const thin = compareMultiRun(single, single);
    expect(thin.status).toBe('comparable');
    expect(thin.deltas).toEqual({
      accuracyPp: 0,
      totalSteps: 0,
      toolCalls: 0,
      retries: 0,
      questionsWithFailurePath: 0,
      probeFailures: 0,
      medianLatencyMs: 0,
      p95LatencyMs: 0,
    });
    expect(thin.eligibility).toEqual({
      eligible: false,
      unmet: ['runs-below-minimum', 'no-metric-better-than-reference'],
    });

    const flipped = await offlineArm(0, true);
    const weaker = aggregateArms([flipped, flipped, flipped]);
    const winning = compareMultiRun(multi, weaker);
    expect(winning.status).toBe('comparable');
    expect(winning.deltas?.accuracyPp).toBe(8.33);
    expect(winning.eligibility).toEqual({ eligible: true, unmet: [] });

    const slower = aggregateArms([await offlineArm(50), await offlineArm(50), await offlineArm(50)]);
    const slowerVerdict = compareMultiRun(slower, weaker);
    expect(slowerVerdict.eligibility?.unmet).toContain('latency-p50-worse-than-reference');
    expect(slowerVerdict.eligibility?.unmet).toContain('latency-p95-worse-than-reference');

    const tickets = await collectOfflineArm('ux-tickets');
    const ticketsMulti = aggregateArms([tickets]);
    expect(compareMultiRun(ticketsMulti, multi).reasons).toContain('dataset-mismatch');

    const otherModelRun = {
      ...run,
      descriptor: { ...run.descriptor, model: 'other-model' },
      fingerprint: fingerprintOf('ux-orders', 'other-model', 6),
    };
    expect(compareMultiRun(aggregateArms([otherModelRun]), multi).reasons).toContain('model-mismatch');
    const otherTurnsRun = {
      ...run,
      fingerprint: fingerprintOf('ux-orders', PARITY_MODEL, 5),
    };
    expect(compareMultiRun(aggregateArms([otherTurnsRun]), multi).reasons).toContain('max-turns-mismatch');
    const otherBasis = {
      ...run,
      descriptor: { ...run.descriptor, latencyBasis: 'end-to-end' as const },
    };
    expect(compareMultiRun(aggregateArms([otherBasis]), multi).reasons).toContain('latency-basis-mismatch');
    const fewerProbes = recomputed(
      { ...run, probes: run.probes.slice(0, 4) },
      run.questions,
    );
    expect(compareMultiRun(aggregateArms([fewerProbes]), multi).reasons).toContain('probe-set-mismatch');
  });

  it('writes and compares a multi-run receipt through the command', async () => {
    const directory = scratch();
    const run = await offlineArm();
    const paths = [0, 1, 2].map((index) => {
      const path = join(directory, `arm-${String(index)}.json`);
      writeFileSync(path, JSON.stringify(recomputed(run, run.questions.map((q) => ({ ...q, latencyMs: q.latencyMs + index })))));
      return path;
    });
    const out = join(directory, 'nested', 'ux-multi.json');
    const logs: string[] = [];
    const code = await main(
      ['--from-arms', paths.join(','), '--dataset', 'ux-orders', '--out', out],
      { log: (line) => logs.push(line) },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as unknown;
    expect(validateMultiRunReading(written)).toEqual([]);
    expect(logs.slice(0, 3)).toEqual(describeMultiRun(written as Parameters<typeof describeMultiRun>[0]));
    expect(logs.at(-1)).toBe('comparison: not-comparable (reference-arm-absent); claim: none');

    const reference = join(directory, 'multi-ref.json');
    writeFileSync(reference, JSON.stringify(written));
    const matched: string[] = [];
    const matchedCode = await main(
      ['--from-arms', paths.join(','), '--dataset', 'ux-orders', '--out', join(directory, 'matched.json'), '--reference', reference],
      { log: (line) => matched.push(line) },
    );
    expect(matchedCode).toBe(0);
    expect(matched.at(-1)).toBe('comparison: comparable; claim: none');

    const broken = join(directory, 'broken-ref.json');
    writeFileSync(broken, '{"protocolVersion":0}');
    const brokenLogs: string[] = [];
    const brokenCode = await main(
      ['--from-arms', paths.join(','), '--out', join(directory, 'x.json'), '--reference', broken],
      { log: (line) => brokenLogs.push(line) },
    );
    expect(brokenCode).toBe(1);
    expect(brokenLogs.at(-1)).toMatch(/^comparison: invalid \(reference: protocolVersion must be/);

    const badJson = join(directory, 'bad-ref.json');
    writeFileSync(badJson, '{not json');
    const badLogs: string[] = [];
    const badCode = await main(
      ['--from-arms', paths.join(','), '--out', join(directory, 'y.json'), '--reference', badJson],
      { log: (line) => badLogs.push(line) },
    );
    expect(badCode).toBe(1);
    expect(badLogs.at(-1)).toMatch(/^comparison: invalid \(reference: /);

    await expect(
      main(['--from-arms', paths.join(','), '--dataset', 'ux-tickets', '--out', join(directory, 'z.json')], { log: () => {} }),
    ).rejects.toThrow(/does not match the arm dataset ux-orders/);
  });

  it('parses the multi-run flags and refuses conflicting sources', () => {
    expect(parseArgs(['--from-arms', ' a.json , b.json ', '--out', '/tmp/o.json'])).toEqual({
      out: '/tmp/o.json',
      dataset: 'ux-orders',
      fromArms: ['a.json', 'b.json'],
    });
    expect(() => parseArgs(['--from-arms', ' , '])).toThrow(/at least one receipt path/);
    expect(() => parseArgs(['--from-arms', 'a.json', '--from-live', 'live.json'])).toThrow(/are alternatives/);
    expect(() => parseArgs(['--from-live', 'live.json', '--from-arms', 'a.json'])).toThrow(/are alternatives/);
  });
});

describe('parity report lines for comparable deltas', () => {
  it('prints signed positive and negative deltas and both eligibility spellings', async () => {
    const ours = await collectOfflineArm('ux-orders');
    const base: ParityReport = {
      instrument: 'ux-parity',
      protocolVersion: PARITY_PROTOCOL_VERSION,
      protocol: {
        datasets: ['ux-orders', 'ux-tickets'],
        metrics: PARITY_METRICS,
        minimumRuns: PARITY_MINIMUM_RUNS,
        claim: 'none',
        note: '',
      },
      ours,
      reference: { present: true, path: 'ref' },
      comparison: {
        status: 'comparable',
        reasons: [],
        claim: 'none',
        deltas: {
          accuracyPp: 10,
          totalSteps: -2,
          toolCalls: 0,
          retries: -1,
          questionsWithFailurePath: 1,
          probeFailures: -1,
          medianLatencyMs: 5,
          p95LatencyMs: -8,
        },
        eligibility: { eligible: true, unmet: [] },
      },
    };
    const eligible = describeParity(base).at(-1) as string;
    expect(eligible).toContain('accuracy +10pp, steps -2, tool calls +0');
    expect(eligible).toContain('failure paths +1');
    expect(eligible).toContain('latency median +5ms p95 -8ms');
    expect(eligible).toContain('eligible yes; claim none');

    const withoutEligibility = describeParity({
      ...base,
      comparison: { ...base.comparison, eligibility: undefined },
    }).at(-1) as string;
    expect(withoutEligibility).toContain('eligible no; claim none');
  });
});
