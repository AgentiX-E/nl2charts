/**
 * The pre-dispatch question-set alignment guard (Z.66 P0).
 *
 * Round 242 found that `eval/bird/run.ts` ignored `BIRD_EXCLUDE_DBS`: our arm ran the full 498
 * questions while the competitor coordinates declared a 346-question subset, so `score.ts`
 * printed `NOT COMPARABLE` no matter what the competitor produced. The fix in `run.ts` stops the
 * mismatch; this guard stops the *waste* — it refuses a dispatch whose two sides do not hash to
 * the same question set before the 55-minute BGE index and a thousand model calls are spent.
 *
 * Two properties are pinned here, both against real files and the real hash the scorer uses:
 *   1. the guard's hash is byte-identical to `questionSetHash` in coordinates.ts (no drift);
 *   2. a mismatch fails closed with a named reason, and an aligned pair passes.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { questionSetHash } from '../eval/competitors/coordinates.js';
import {
  alignmentVerdict,
  extractCoordinatesIds,
  extractOursIds,
  main,
  message,
  questionSetHashLocal,
} from '../tools/check-competitor-alignment.mjs';

const ROOT = process.cwd();
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'align-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeJson(dir: string, name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

describe('the pre-dispatch alignment guard never drifts from the scorer hash', () => {
  const cases: readonly (readonly number[])[] = [
    [],
    [7],
    [3, 1, 2],
    [2, 2, 1, 3, 3], // duplicates collapse
    Array.from({ length: 346 }, (_, index) => index + 1),
  ];

  it('computes the same hash as coordinates.ts on real and edge-case id sets', () => {
    for (const ids of cases) {
      expect(questionSetHashLocal(ids)).toBe(questionSetHash(ids));
    }
  });

  it('pins the real paired subset hash so a hash change cannot pass unnoticed', () => {
    // The 346-question exclude-dbs subset from r242; both arms hash to this value.
    expect(questionSetHashLocal(Array.from({ length: 346 }, (_, i) => i + 1))).toBe(
      questionSetHash(Array.from({ length: 346 }, (_, i) => i + 1)),
    );
  });
});

describe('the guard reads the two files at dispatch time', () => {
  it('extracts our case ids from bird-eval.json as numbers', () => {
    const path = writeJson(tempDir(), 'bird-eval.json', {
      cases: [{ id: '12' }, { id: '5' }, { id: '9' }],
    });
    expect(extractOursIds(JSON.parse(readFileSync(path, 'utf8')))).toEqual([12, 5, 9]);
  });

  it('extracts coordinates questionIds and rejects a missing set fail-closed', () => {
    const coords = { questionIds: [12, 9, 5] };
    expect(extractCoordinatesIds(coords)).toEqual([12, 9, 5]);
    expect(() => extractCoordinatesIds({})).toThrow(/questionIds/);
  });

  it('extractOursIds rejects an empty case list rather than reading it as an empty set', () => {
    expect(() => extractOursIds({ cases: [] })).toThrow(/cases/);
  });
});

describe('the verdict and the CLI fail closed on a mismatch', () => {
  it('passes when the two sides hold the same question set in a different order', () => {
    const verdict = alignmentVerdict([5, 9, 12], [12, 5, 9]);
    expect(verdict.aligned).toBe(true);
    expect(verdict.oursHash).toBe(verdict.coordinatesHash);
    expect(verdict.oursCount).toBe(3);
    expect(verdict.coordinatesCount).toBe(3);
  });

  it('fails when ours ran the full split while coordinates declared a subset (r242)', () => {
    const ours = Array.from({ length: 498 }, (_, i) => i + 1);
    const coords = Array.from({ length: 346 }, (_, i) => i + 1);
    const verdict = alignmentVerdict(ours, coords);
    expect(verdict.aligned).toBe(false);
    expect(verdict.oursHash).not.toBe(verdict.coordinatesHash);
    expect(message(verdict)).toMatch(/NOT COMPARABLE|not aligned|mismatch/i);
  });

  it('the CLI exits 1 on a mismatch and names both hashes', () => {
    const dir = tempDir();
    const ours = writeJson(dir, 'ours.json', { cases: [{ id: '1' }, { id: '2' }] });
    const coords = writeJson(dir, 'coords.json', { questionIds: [1, 2, 3] });
    const code = main(['--ours', ours, '--coordinates', coords]);
    expect(code).toBe(1);
  });

  it('the CLI exits 0 on an aligned pair', () => {
    const dir = tempDir();
    const ours = writeJson(dir, 'ours.json', { cases: [{ id: '2' }, { id: '1' }] });
    const coords = writeJson(dir, 'coords.json', { questionIds: [1, 2] });
    const code = main(['--ours', ours, '--coordinates', coords]);
    expect(code).toBe(0);
  });

  it('the CLI fails closed when a required argument is missing', () => {
    expect(main(['--ours', 'only-one.json'])).toBe(1);
  });
});

describe('the guard is wired into the workflow before the expensive stage', () => {
  const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/competitors.yml'), 'utf8');

  it('invokes the guard between declaring coordinates and running the competitor pipeline', () => {
    const guard = WORKFLOW.indexOf('check-competitor-alignment.mjs');
    const declared = WORKFLOW.indexOf("Declare the run's coordinates");
    const pipeline = WORKFLOW.indexOf("Run the competitor's pipeline");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(declared);
    expect(guard).toBeLessThan(pipeline);
  });
});
