/**
 * The first same-model paired reading of OpenSearch-SQL, kept as a scale rather than a claim.
 *
 * The run that produced it (46585379630) hit the six-hour GitHub job cap at 321 of 346
 * questions. Its 320 voted statements were recovered verbatim from the job log and scored by
 * this repository's own score.ts, so the artifact records a real measurement — but a dispatch
 * that finishes all 346 is still required before publishing an official number. These tests
 * pin what the reading does and, just as importantly, how to read its sign: a negative delta
 * means OUR arm is behind, because score.ts defines delta as (oursOnly - competitorOnly)/n.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const BASELINE = JSON.parse(
  readFileSync(join(ROOT, 'eval/baseline/opensearch-sql-minidev.json'), 'utf8'),
) as {
  readonly comparable: boolean;
  readonly violations: readonly unknown[];
  readonly execution: { readonly passed: number; readonly judged: number; readonly accuracy: number };
  readonly paired: {
    readonly competitorOnly: number;
    readonly oursOnly: number;
    readonly both: number;
    readonly neither: number;
    readonly delta: number;
    readonly p: number;
    readonly mde: number;
    readonly resolves: boolean;
  };
  readonly reference: {
    readonly questionIds: readonly number[];
    readonly arm: string;
    readonly model: string;
  };
  readonly sourceRun: string;
};

describe('the OpenSearch-SQL same-model baseline', () => {
  it('is a comparable measurement with five coordinates holding and no violations', () => {
    expect(BASELINE.comparable).toBe(true);
    expect(BASELINE.violations).toEqual([]);
    expect(BASELINE.reference.arm).toBe('metadata+evidence');
    expect(BASELINE.reference.model).toBe('deepseek-chat');
    expect(BASELINE.reference.questionIds).toHaveLength(346);
    expect(BASELINE.sourceRun).toBe('46585379630');
  });

  it('accounting: the four paired cells partition the judged questions', () => {
    const p = BASELINE.paired;
    const sum = p.competitorOnly + p.oursOnly + p.both + p.neither;
    expect(sum).toBe(BASELINE.execution.judged);
    // The competitor's correct count is its own-only plus the shared; ours likewise.
    expect(p.competitorOnly + p.both).toBe(BASELINE.execution.passed);
  });

  it('reads the sign correctly: the competitor is ahead, not us', () => {
    const p = BASELINE.paired;
    // score.ts: delta = (oursOnly - competitorOnly) / n. Fewer ours-only cells means ours trails.
    expect(p.delta).toBeCloseTo((p.oursOnly - p.competitorOnly) / BASELINE.execution.judged, 6);
    expect(p.competitorOnly).toBeGreaterThan(p.oursOnly);
    expect(p.delta).toBeLessThan(0);
    // The gap is outside the design's resolution, so it is a size, not noise.
    expect(p.resolves).toBe(true);
    expect(Math.abs(p.delta)).toBeGreaterThanOrEqual(p.mde);
    expect(p.p).toBeLessThan(0.05);
    // Guard the human reading against exactly the inversion that wrote "we lead" once.
    const competitorCorrect = p.competitorOnly + p.both;
    const oursCorrect = p.oursOnly + p.both;
    expect(competitorCorrect).toBeGreaterThan(oursCorrect);
  });
});
