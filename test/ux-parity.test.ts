import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PARITY_MINIMUM_RUNS,
  PARITY_MODEL,
  PARITY_PROTOCOL_VERSION,
  armFromLive,
  armFromLiveReceipt,
  collectOfflineArm,
  describeArm,
  compareArms,
  describeParity,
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
  });
});
