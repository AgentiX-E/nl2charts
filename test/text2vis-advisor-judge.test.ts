/**
 * The opt-in advisor judge dispatch: wiring r243's zero-call instrument to a payable, same-ruler
 * reading (Z.67 P0).
 *
 * r243 built `render.ts --advisor` so the vision judge can score the product's opt-in advisor form
 * on the same 94 rows. But the instrument could not be dispatched: (1) the cached LLM choices lived
 * in `eval/out/text2vis-llm.json`, which is NOT tracked, so a runner never had it; (2) `--advisor`
 * wants a top-level `{choices}` artifact, while the cache nests choices under `arms[]`; (3) the
 * judge workflow had no advisor input and its render step was hardcoded. A fourth risk is silent
 * misalignment: if the corpus changes, a stale choices array of the same length would attach the
 * wrong mark to the wrong question and buy a false reading.
 *
 * This file pins the four contracts before a single paid call is spent:
 *   1. a committed top-level choices artifact, one choice per scored row, on the recorded roster;
 *   2. a roster guard that refuses a stale / short / illegal artifact (fail-closed, self-tested);
 *   3. a judge workflow that injects `--advisor` only when explicitly asked, so the default path
 *      stays byte-for-byte the one every published floor was taken with;
 *   4. the workflow gate still accepts the file (declared inputs, comma-free cache keys).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RECOMMENDABLE_MARKS } from '@agentix-e/nl2charts-chart';

const ROOT = process.cwd();
const ARTIFACT = 'eval/baseline/text2vis-advisor-choices.json';
const GUARD = 'tools/check-text2vis-advisor.ts';
const WORKFLOW = '.github/workflows/text2vis-judge.yml';
const ROSTER = 'a5371fb5753fc8a62b1856718f1fa4d72192040b5345d85c1d00443cc520c8ab';

function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

interface AdvisorArtifact {
  readonly choices: readonly (string | null)[];
  readonly provenance: {
    readonly arm: string;
    readonly model: string;
    readonly roster: string;
    readonly scored: number;
    readonly top1: number;
  };
}

function artifact(): AdvisorArtifact {
  return JSON.parse(read(ARTIFACT)) as AdvisorArtifact;
}

function runGuard(...args: string[]): string {
  return execFileSync(resolve(ROOT, 'node_modules/.bin/tsx'), [GUARD, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('the committed advisor choices artifact', () => {
  it('carries a top-level choices array the render --advisor flag can consume', () => {
    expect(Array.isArray(artifact().choices)).toBe(true);
  });

  it('holds exactly one choice per scored row, so choicesAdvisor cannot misalign', () => {
    expect(artifact().choices).toHaveLength(1470);
  });

  it('records the roster it was taken over, so a corpus change is refused before paying', () => {
    expect(artifact().provenance.roster).toBe(ROSTER);
    expect(artifact().provenance.scored).toBe(1470);
    expect(artifact().provenance.arm).toBe('deepseek-reasoner:mark');
  });

  it('names only marks on the roster or null, so no chosen mark is off the chart vocabulary', () => {
    const allowed: readonly string[] = RECOMMENDABLE_MARKS;
    for (const choice of artifact().choices) {
      expect(choice === null || allowed.includes(choice), `${String(choice)} is not a recommendable mark`).toBe(true);
    }
  });
});

describe('the advisor roster guard fails closed', () => {
  it('self-tests every refusal branch without needing a corpus or a key', () => {
    expect(runGuard('--self-test')).toMatch(/advisor guard: ok/);
  });

  it('refuses a mismatched roster rather than spending a call on misaligned marks', () => {
    expect(() => runGuard('--self-test-mismatch')).toThrow();
  });
});

describe('the judge workflow wires the advisor opt-in', () => {
  function workflow(): string {
    return read(WORKFLOW);
  }

  it('declares an advisor input that defaults to none', () => {
    const wf = workflow();
    expect(wf).toMatch(/^\s{6}advisor:\s*$/mu);
    const block = wf.slice(wf.indexOf('\n      advisor:\n'));
    // Up to the next input/workflow section, not a fixed character count: the input carries a long
    // rationale comment, so a byte window would test the comment's length rather than the input.
    const inputBlock = block.slice(0, block.indexOf('\npermissions:'));
    expect(inputBlock).toMatch(/default: 'none'/);
    expect(inputBlock).toMatch(/cached-reasoner/);
  });

  it('guards the artifact roster before the corpus is drawn when advisor is requested', () => {
    const wf = workflow();
    expect(wf).toMatch(/check-text2vis-advisor\.ts/);
    expect(wf).toMatch(/inputs\.advisor/);
  });

  it('passes --advisor to the renderer only when advisor is not none', () => {
    const wf = workflow();
    expect(wf).toMatch(/--advisor eval\/baseline\/text2vis-advisor-choices\.json/);
    expect(wf).toMatch(/inputs\.advisor.*none/);
  });

  it('keeps the default render command byte-for-byte the one the floors were taken with', () => {
    const wf = workflow();
    // The original command, as a contiguous string, must survive the edit. When advisor=none the
    // injected variable is empty, so the executed command is exactly this line.
    expect(wf).toContain('pnpm bench:text2vis:render --artifact eval/out/text2vis-render.json --keep');
  });

  it('still passes the workflow gate (declared inputs, no raw input in a cache key)', () => {
    expect(() =>
      execFileSync(process.execPath, ['tools/check-workflows.mjs'], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });
});
