/**
 * The APEX exploration readout, driven through its entry points.
 *
 * The fixture is shaped like the artifact a credentialed arm writes: one row per
 * question with the loop's actions, whether it confirmed, the candidate it settled
 * on and both arms' correctness. The instrument scores the paired difference and
 * the loop's cost, using real data throughout — no mock of our own code.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  apexProblems,
  apexTable,
  isApexTrace,
  isEntry,
  main,
  readApexArtifact,
  runApex,
  scoreTrace,
  writeApexArtifact,
} from '../eval/bird/apex.js';
import type { ApexArtifact, ApexTrace } from '../eval/bird/apex.js';

function trace(overrides: Partial<ApexTrace> = {}): ApexTrace {
  return {
    id: '1',
    actions: ['EXPLORE', 'REFINE', 'SQL', 'CONFIRM'],
    confirmed: true,
    reason: 'confirmed',
    sql: 'SELECT 1',
    correct: true,
    shippedCorrect: false,
    steps: 4,
    ...overrides,
  };
}

function artifact(traces: readonly ApexTrace[]): ApexArtifact {
  return { kind: 'bird-apex', dataset: 'bird-mini-dev', recordedAt: '2026-12-05', traces: [...traces] };
}

describe('isApexTrace', () => {
  it('accepts a well-formed trace', () => {
    expect(isApexTrace(trace())).toBe(true);
  });

  it('rejects missing or mistyped fields', () => {
    expect(isApexTrace({ ...trace(), id: 1 })).toBe(false);
    expect(isApexTrace({ ...trace(), actions: 'EXPLORE' })).toBe(false);
    expect(isApexTrace({ ...trace(), steps: Number.NaN })).toBe(false);
    expect(isApexTrace(null)).toBe(false);
    expect(isApexTrace(7)).toBe(false);
  });
});

describe('scoreTrace', () => {
  it('scores a win, a loss and a tie', () => {
    expect(scoreTrace(trace()).gain).toBe(1);
    expect(scoreTrace(trace({ correct: false, shippedCorrect: true })).gain).toBe(-1);
    expect(scoreTrace(trace({ shippedCorrect: true })).gain).toBe(0);
    expect(scoreTrace(trace({ correct: false, shippedCorrect: false })).gain).toBe(0);
  });
});

describe('artifact io', () => {
  it('round-trips an artifact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-'));
    const path = join(dir, 'a.json');
    const a = artifact([trace()]);
    writeFileSync(path, JSON.stringify(a));
    expect(readApexArtifact(path)).toEqual(a);
  });

  it('writes a readout artifact with the expected shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-'));
    const path = join(dir, 'readout.json');
    writeApexArtifact(path, runApex(artifact([trace()])));
    expect(JSON.parse(readFileSync(path, 'utf8')).net).toBe(1);
  });

  it('refuses a missing traces array', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-'));
    const path = join(dir, 'none.json');
    writeFileSync(path, JSON.stringify({ kind: 'bird-apex' }));
    expect(() => readApexArtifact(path)).toThrow(/no traces array/);
  });

  it('refuses an empty trace set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-'));
    const path = join(dir, 'empty.json');
    writeFileSync(path, JSON.stringify(artifact([])));
    expect(() => readApexArtifact(path)).toThrow(/no traces/);
  });

  it('refuses a malformed trace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-'));
    const path = join(dir, 'bad.json');
    const bad = artifact([trace()]);
    (bad.traces as ApexTrace[])[0] = { id: 1 } as unknown as ApexTrace;
    writeFileSync(path, JSON.stringify(bad));
    expect(() => readApexArtifact(path)).toThrow(/malformed/);
  });
});

describe('runApex + reporting', () => {
  const traces = [
    trace({ id: 'win' }),
    trace({ id: 'lose', correct: false, shippedCorrect: true }),
    trace({ id: 'tie', shippedCorrect: true, confirmed: false, reason: 'step-limit', steps: 8 }),
  ];

  it('aggregates wins, losses, ties, net and cost', () => {
    const readout = runApex(artifact(traces));
    expect(readout.wins).toBe(1);
    expect(readout.losses).toBe(1);
    expect(readout.ties).toBe(1);
    expect(readout.net).toBe(0);
    expect(readout.confirmedPct).toBeCloseTo((2 / 3) * 100);
    expect(readout.avgSteps).toBeCloseTo((4 + 4 + 8) / 3);
  });

  it('flags a nonzero net as a finding', () => {
    expect(apexProblems(runApex(artifact([trace()])))).toContain('nonzero-net');
  });

  it('flags an empty trace set', () => {
    const readout = runApex({ kind: 'bird-apex', dataset: 'd', recordedAt: 'x', traces: [] });
    expect(apexProblems(readout)).toContain('no-traces');
  });

  it('renders a table with the paired net and cost', () => {
    const lines = apexTable(runApex(artifact(traces)));
    expect(lines.some((line) => line.includes('win'))).toBe(true);
    expect(lines.some((line) => /avg steps/.test(line))).toBe(true);
    expect(lines.some((line) => /paired net/.test(line))).toBe(true);
  });

  it('renders a negative paired net with a sign', () => {
    const lines = apexTable(runApex(artifact([trace({ correct: false, shippedCorrect: true })])));
    expect(lines.some((line) => line.includes('-1'))).toBe(true);
  });

  it('main writes the readout and returns zero on success', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-main-'));
    const inPath = join(dir, 'in.json');
    const outPath = join(dir, 'out.json');
    writeFileSync(inPath, JSON.stringify(artifact(traces)));
    const logs: string[] = [];
    expect(main(['--in', inPath, '--out', outPath], (line) => logs.push(line))).toBe(0);
    expect(JSON.parse(readFileSync(outPath, 'utf8')).net).toBe(0);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('main returns nonzero and logs on a missing input', () => {
    const logs: string[] = [];
    expect(main(['--in', '/nonexistent/apex.json'], (line) => logs.push(line))).toBe(1);
    expect(logs.join('\n')).toMatch(/no such|ENOENT|not found/i);
  });

  it('main rejects --in with no following path', () => {
    const logs: string[] = [];
    expect(main(['--in'], (line) => logs.push(line))).toBe(1);
    expect(logs.join('\n')).toContain('--in <artifact.json> is required');
  });

  it('identifies the entry point by file URL', () => {
    const url = pathToFileURL('/workspace/nl2charts/eval/bird/apex.ts').href;
    expect(isEntry('/workspace/nl2charts/eval/bird/apex.ts', url)).toBe(true);
    expect(isEntry(undefined, url)).toBe(false);
  });
});
