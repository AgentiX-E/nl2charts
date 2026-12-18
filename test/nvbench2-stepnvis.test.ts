import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STEPNVIS_CLAIM,
  STEPNVIS_COMPONENTS,
  auditStepNvis,
  describeStepNvis,
  main,
  parseArgs,
} from '../eval/nvbench2/stepnvis.js';
import type { StepNvisComponent } from '../eval/nvbench2/stepnvis.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-stepnvis-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

describe('auditing Step-NL2VIS for training-free reachability', () => {
  it('separates the two prompt-compatible components from the two trained ones', () => {
    const audit = auditStepNvis();
    expect(audit.competitor).toBe('step-nl2vis');
    expect(audit.claim.f1At3).toBe(81.5);
    expect(audit.summary).toEqual({ total: 4, trainingFree: 2, trainingDependent: 2, unshippedTrainingFree: [] });
    expect(audit.gaps).toEqual({ toPromptingBaselinePp: 22.54, toBestTrainingFreePp: 2.88 });
    expect(audit.verdict).toBe('not-replicable-training-free');
    expect(audit.reason).toContain('fine-tuning and preference learning');
    expect(STEPNVIS_COMPONENTS.map((component) => component.status)).toEqual(['shipped', 'shipped', 'training-dependent', 'training-dependent']);
    expect(STEPNVIS_CLAIM.trainingFreeBest.f1At3).toBe(78.62);
  });

  it('reports an open training-free component when one is not shipped', () => {
    const custom: StepNvisComponent[] = [
      ...STEPNVIS_COMPONENTS,
      { id: 'ambiguity-graph', paperName: 'Probe', trainingFree: true, status: 'open', evidence: 'none' },
    ];
    const audit = auditStepNvis(custom);
    expect(audit.summary.unshippedTrainingFree).toEqual(['ambiguity-graph']);
    expect(audit.verdict).toBe('training-free-component-open');
    expect(audit.reason).toBe('training-free components still open: ambiguity-graph');
  });

  it('describes the claim, every component and the verdict', () => {
    const lines = describeStepNvis(auditStepNvis());
    expect(lines[0]).toBe(
      'step-nl2vis: 81.50 F1@3 / 80.88 F1@5 on Qwen2.5-7B-Instruct with SFT on 6,377 train queries and Step-DPO on dev (not training-free)',
    );
    expect(lines[1]).toBe(
      'training-free references: Qwen3-235B-Step 78.62, GPT-4o 58.96; gap to prompting baseline 22.54pp, to best training-free 2.88pp',
    );
    expect(lines[2]).toBe('  stepwise-reasoning: training-free true -> shipped');
    expect(lines[5]).toBe('  step-dpo: training-free false -> training-dependent');
    expect(lines[6]).toBe('components: 4 (2 training-free, 2 training-dependent)');
    expect(lines[7]).toContain('verdict: not-replicable-training-free');
  });
});

describe('stepnvis command line', () => {
  it('parses --out and refuses unknown or valueless arguments', () => {
    expect(parseArgs([]).out).toMatch(/nvbench2-stepnvis\.json$/);
    expect(parseArgs(['--out', 'x.json'])).toEqual({ out: 'x.json' });
    expect(() => parseArgs(['--wat'])).toThrow(/unrecognized argument --wat/);
    expect(() => parseArgs(['--out'])).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--out', '--other'])).toThrow(/--out needs a value/);
  });

  it('writes the audit and logs through injected sinks', () => {
    const out = join(scratch(), 'stepnvis.json');
    const logged: string[] = [];
    expect(main(['--out', out], { log: (line) => logged.push(line) })).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { verdict: string };
    expect(written.verdict).toBe('not-replicable-training-free');
    expect(logged).toHaveLength(8);
  });

  it('defaults to the console and the filesystem writer', () => {
    const out = join(scratch(), 'nested', 'stepnvis.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(main(['--out', out])).toBe(0);
    expect(spy).toHaveBeenCalledTimes(8);
    expect((JSON.parse(readFileSync(out, 'utf8')) as { summary: { total: number } }).summary.total).toBe(4);
  });
});
