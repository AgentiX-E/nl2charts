/**
 * Generation-side mechanism attribution for the 8.67pp OpenSearch-SQL gap (Z.66 P1).
 *
 * The paired artifact records aggregate cells, not per-question SQL, so per-question mechanism
 * labels cannot be honestly assigned without a new paid run or fabricating data. What the artifact
 * *does* support is an exact decomposition of where the gap lives: entirely in the 50 competitor-
 * only cells against 20 ours-only cells, with a 26-question unfinished tail that bounds the reading
 * from below. This module turns those recorded numbers into a named, auditable table — so "the gap
 * is on the generation/retrieval side" is a conclusion from arithmetic, not a guess.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decomposeGap, formatMechanismTable } from '../tools/gap-mechanism.mjs';

const ROOT = process.cwd();
const BASELINE = JSON.parse(
  readFileSync(join(ROOT, 'eval/baseline/opensearch-sql-minidev.json'), 'utf8'),
) as {
  readonly scope: { readonly asked: number; readonly judged: number };
  readonly execution: { readonly passed: number; readonly executable: number; readonly judged: number };
  readonly paired: {
    readonly competitorOnly: number;
    readonly oursOnly: number;
    readonly both: number;
    readonly neither: number;
    readonly delta: number;
    readonly p: number;
  };
  readonly recoveredFrom: string;
};

describe('the gap decomposition is arithmetic over the recorded cells', () => {
  const table = decomposeGap(BASELINE);

  it('attributes the whole gap to the two exclusive cells', () => {
    expect(table.competitorExclusive).toBe(50);
    expect(table.oursExclusive).toBe(20);
    expect(table.netExclusive).toBe(30);
    expect(table.deltaPp).toBeCloseTo(-8.67, 1);
  });

  it('accounts for every judged question exactly once', () => {
    expect(table.both + table.neither + table.competitorExclusive + table.oursExclusive).toBe(
      BASELINE.scope.judged,
    );
  });

  it('names the unfinished tail as a lower bound, not an attributed mechanism', () => {
    // 346 judged - 320 executable = 26 questions unfinished at the job cap.
    expect(table.unattributedTail).toBe(BASELINE.scope.judged - BASELINE.execution.executable);
    expect(table.unattributedTail).toBe(26);
    expect(table.competitorAnsweredSetAccuracy).toBeCloseTo(72.5, 0);
  });

  it('states the coordinate argument: only the method differs between the two arms', () => {
    expect(table.sameCoordinates).toContain('model');
    expect(table.sameCoordinates).toContain('judge');
    expect(table.differingCoordinate).toBe('generation/retrieval method');
  });

  it('renders a table that includes the sign reading and the lower-bound caveat', () => {
    const text = formatMechanismTable(table);
    expect(text).toMatch(/competitor/i);
    expect(text).toMatch(/generation\/retrieval/i);
    expect(text).toMatch(/lower bound/i);
  });
});
