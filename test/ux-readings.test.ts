import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedModel, describeReading, main, median, parseArgs, runReading } from '../eval/ux/readings.js';
import type { UxReading } from '../eval/ux/readings.js';

const directories: string[] = [];

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-ux-test-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

describe('the usability instrument', () => {
  it('reads twelve questions over one database through the real host', async () => {
    const reading = await runReading();
    expect(reading.dataset).toBe('ux-orders');
    expect(reading.offline).toBe(true);
    expect(reading.handshakeSteps).toBe(2);
    expect(reading.toolCount).toBe(7);
    expect(reading.tools).toContain('ask_question');
    expect(reading.questions).toHaveLength(12);
    expect(reading.questions.map((question) => question.schemaSource)).toEqual([
      ...Array.from({ length: 11 }, () => 'server'),
      undefined,
    ]);
    const summary = reading.summary;
    expect(summary.ok).toBe(10);
    expect(summary.recovered).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.totalSteps).toBe(14);
    expect(summary.medianSteps).toBe(1);
    expect(summary.maxSteps).toBe(2);
    expect(summary.totalToolCalls).toBe(14);
    expect(summary.totalRetries).toBe(2);
    expect(summary.totalServerRepairs).toBe(6);
    expect(summary.totalProviderCalls).toBe(23);
    expect(summary.failurePathsSeen).toEqual([
      'sql-repair',
      'provider-error-retried',
      'repair-exhausted',
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
    const repaired = reading.questions.find((question) => question.id === 'q02-revenue-by-region');
    expect(repaired?.outcome).toBe('ok');
    expect(repaired?.rowCount).toBe(4);
    const sqlRepair = reading.questions.find((question) => question.id === 'q05-web-orders');
    expect(sqlRepair?.failurePath).toBe('sql-repair');
    expect(sqlRepair?.serverRepairs).toBe(1);
    expect(sqlRepair?.steps).toBe(1);
    expect(sqlRepair?.providerCalls).toBe(2);
    const recovered = reading.questions.find((question) => question.id === 'q11-store-total');
    expect(recovered?.outcome).toBe('recovered');
    expect(recovered?.failurePath).toBe('provider-error-retried');
    expect(recovered?.steps).toBe(2);
    expect(recovered?.retries).toBe(1);
    const failed = reading.questions.find((question) => question.id === 'q12-unanswerable');
    expect(failed?.outcome).toBe('failed');
    expect(failed?.failurePath).toBe('repair-exhausted');
    expect(failed?.serverAttempts).toBe(4);
    expect(failed?.serverRepairs).toBe(3);
    expect(failed?.providerCalls).toBe(8);
    expect(failed?.rowCount).toBeNull();
    expect(failed?.error).toContain('NL2C_E_ENGINE_FAILED');
    expect(reading.probes.map((probe) => probe.id)).toEqual([
      'probe-missing-question',
      'probe-refused-write',
      'probe-unknown-tool',
      'probe-no-model',
      'probe-empty-catalog',
    ]);
    expect(reading.probes[0]).toMatchObject({ outcome: 'recovered', steps: 2, toolCalls: 2, retries: 1 });
    expect(reading.probes[1]?.detail).toContain('NL2C_E_GUARD_REJECTED');
    expect(reading.probes[2]).toMatchObject({ outcome: 'failed', steps: 1, retries: 0 });
    expect(reading.probes[3]).toMatchObject({ outcome: 'unavailable', steps: 2, toolCalls: 0 });
    expect(reading.probes[3]?.detail).toContain('6 tools');
    expect(reading.probes[4]?.detail).toContain('this database has no tables');
  });

  it('describes the reading in stable lines', async () => {
    const reading = await runReading();
    const lines = describeReading(reading);
    expect(lines[0]).toBe('ux-orders: 12 questions, offline scripted model (ux-scripted)');
    expect(lines[1]).toBe('handshake 2 steps, tools 7');
    expect(lines[2]).toBe('questions: ok 10, recovered 1, failed 1');
    expect(lines[3]).toContain('steps total 14, median 1, max 2');
    expect(lines[4]).toContain('probe-missing-question: recovered');
    expect(lines).toHaveLength(9);
  });

  it('computes a median for odd and even counts', () => {
    expect(median([1])).toBe(1);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('parses --out and defaults to the eval output directory', () => {
    expect(parseArgs([]).out).toMatch(/eval[\\/]out[\\/]ux-readings\.json$/);
    expect(parseArgs(['--out', '/tmp/ux-custom.json']).out).toBe('/tmp/ux-custom.json');
    expect(parseArgs(['--out']).out).toMatch(/eval[\\/]out[\\/]ux-readings\.json$/);
  });

  it('writes the artifact and logs its summary', async () => {
    const directory = scratch();
    const out = join(directory, 'nested', 'reading.json');
    const lines: string[] = [];
    const reading = await runReading();
    const code = await main(['--out', out], { log: (line) => lines.push(line), reading: async () => reading });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(reading);
    expect(lines.length).toBeGreaterThan(0);
  });

  it('uses the default logger and the real reading when none are injected', async () => {
    const directory = scratch();
    const out = join(directory, 'reading.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await main(['--out', out]);
      expect(code).toBe(0);
      expect(spy).toHaveBeenCalled();
      const written = JSON.parse(readFileSync(out, 'utf8')) as UxReading;
      expect(written.summary.questions).toBe(12);
    } finally {
      spy.mockRestore();
    }
  });

  it('scripts replies in order and repeats the last one', async () => {
    const model = new ScriptedModel();
    expect(model.provider.id).toBe('ux-scripted');
    model.set([{ sql: 'SELECT 1' }, { fail: 'later' }]);
    expect(model.callCount()).toBe(0);
    await expect(model.provider.complete({ messages: [] })).resolves.toEqual({ text: 'SELECT 1', model: 'ux-scripted' });
    expect(model.callCount()).toBe(1);
    await expect(model.provider.complete({ messages: [] })).rejects.toThrow('later');
    await expect(model.provider.complete({ messages: [] })).rejects.toThrow('later');
    expect(model.callCount()).toBe(3);
    model.set([{}]);
    await expect(model.provider.complete({ messages: [] })).resolves.toEqual({ text: '', model: 'ux-scripted' });
    expect(model.callCount()).toBe(1);
  });
});
