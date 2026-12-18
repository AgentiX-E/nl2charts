import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENTAR_CLAIM,
  AGENTAR_MODULES,
  auditAgentar,
  describeAgentar,
  main,
  parseArgs,
} from '../eval/bird/agentar.js';
import { DEFAULT_LEVERS, leverIdsOf } from '../eval/bird/grounding-ceiling.js';

const REAL_LEVERS = leverIdsOf(JSON.parse(readFileSync(DEFAULT_LEVERS, 'utf8')) as unknown);

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-agentar-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

describe('auditing Agentar-Scale-SQL against the closed-lever registry', () => {
  it('prices the nominal call budget and summarises the five ablation axes', () => {
    const audit = auditAgentar(REAL_LEVERS);
    expect(audit.competitor).toBe('agentar-scale-sql');
    expect(audit.calls).toEqual({ nominal: 70, multiple: 70, candidates: 17 });
    expect(audit.ourOneCall.devEx).toBe(65.93);
    expect(audit.claim.devEx).toBe(74.9);
    expect(audit.claim.testEx).toBe(81.67);
    expect(audit.moduleSummary).toEqual({ total: 5, measuredClosed: 4, trainingDependent: 1, open: 0 });
    expect(audit.admission).toEqual({ singleCall: false, trainingFree: false, zeroCallComparable: false });
    expect(audit.decision).toBe('no-new-arm');
    expect(audit.reasons).toHaveLength(5);
    expect(audit.reasons[0]).toBe('70 nominal calls per question (1 + 17 + 1 + 51) against a 1-call budget');
    expect(audit.reasons[2]).toContain('Selection-32B');
    expect(audit.reasons[3]).toBe('no public BIRD dev predictions, so no zero-call overlap like DeepEye is possible');
    expect(audit.closedLeversCited).toEqual([
      'askdata-demonstrations',
      'bird-error-rewrite',
      'candidate-pool-width',
      'corpus-compound',
      'decoding-mode',
      'selector-redesign',
      'shape-rewrite',
      'sql-like-prompt',
      'values-rewrite',
    ]);
  });

  it('refuses to cite a lever the registry does not hold', () => {
    expect(() => auditAgentar(new Set(['values-rewrite']))).toThrow(
      /task-understanding cites closed lever corpus-compound, which the registry does not hold/,
    );
  });

  it('describes the audit with one line per module and a decision', () => {
    const lines = describeAgentar(auditAgentar(REAL_LEVERS));
    expect(lines[0]).toBe('agentar: dev 74.90 / test 81.67 / R-VES 77.00 claimed against our one-call 1010/1532 = 65.93% dev');
    expect(lines[1]).toBe('calls: 70 nominal per question vs 1 (70x); 17 candidates; token cost not reported');
    expect(lines[2]).toContain('light-schema-engine');
    expect(lines[2]).toContain('sql-selection');
    expect(lines.some((line) => line.includes('reasoning-generator: ablation -4.89pp -> training-dependent'))).toBe(true);
    expect(lines[lines.length - 2]).toBe('admission: single-call false, training-free false, zero-call comparable false');
    expect(lines[lines.length - 1]).toContain('decision: no-new-arm');
  });
});

describe('agentar command line', () => {
  it('parses flags and refuses unknown or valueless arguments', () => {
    expect(parseArgs([])).toEqual({ levers: DEFAULT_LEVERS, out: expect.stringMatching(/bird-agentar\.json$/) });
    expect(parseArgs(['--levers', 'a.json', '--out', 'b.json'])).toEqual({ levers: 'a.json', out: 'b.json' });
    expect(parseArgs(['--out', 'b.json'])).toEqual({ levers: DEFAULT_LEVERS, out: 'b.json' });
    expect(() => parseArgs(['--wat'])).toThrow(/unrecognized argument --wat/);
    expect(() => parseArgs(['--out'])).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--out', '--levers'])).toThrow(/--out needs a value/);
  });

  it('writes the audit and logs through injected sinks', () => {
    const out = join(scratch(), 'agentar.json');
    const logged: string[] = [];
    const code = main(['--levers', DEFAULT_LEVERS, '--out', out], { log: (line) => logged.push(line) });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { decision: string; calls: { nominal: number } };
    expect(written.decision).toBe('no-new-arm');
    expect(written.calls.nominal).toBe(70);
    expect(logged.length).toBe(AGENTAR_MODULES.length + 5);
  });

  it('defaults to the console and the filesystem writer', () => {
    const out = join(scratch(), 'nested', 'agentar.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(main(['--out', out])).toBe(0);
    expect(spy).toHaveBeenCalledTimes(AGENTAR_MODULES.length + 5);
    expect((JSON.parse(readFileSync(out, 'utf8')) as { competitor: string }).competitor).toBe('agentar-scale-sql');
    expect(AGENTAR_CLAIM.publicDevPredictions).toBe(false);
  });
});
