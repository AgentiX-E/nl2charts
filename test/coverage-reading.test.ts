/**
 * The coverage reading is built from two summaries, and rounds 406–408 proved the two can be mixed.
 *
 * Those readings put the eval totals (`coverage-eval/coverage-summary.json`, 279 files, 65k
 * statements) in the `main` block that is supposed to describe the packages
 * (`coverage/coverage-summary.json`, 16k statements). The numbers were real, belonged to a real
 * run, and were in the wrong column: nobody could have noticed from the JSON alone, because a
 * hand-assembled reading has no provenance. The fix is a read-only tool that builds both blocks
 * from their own summary and refuses a reading whose blocks disagree or do not name their
 * threshold.
 */
import { describe, expect, it } from 'vitest';
import {
  EVAL_SOURCE,
  MAIN_SOURCE,
  buildReading,
  checkReading,
  evalBlock,
  mainBlock,
} from '../tools/coverage-reading.mjs';

interface Metric {
  readonly covered: number;
  readonly total: number;
}

const metric = (covered: number, total: number): Metric => ({ covered, total });

/** A vitest json-summary file: per-file rows plus the aggregate `total` row. */
function summary(entries: readonly [string, Metric][], total?: Metric): Record<string, unknown> {
  const row = (value: Metric): Record<string, Metric> => ({
    lines: value,
    statements: value,
    branches: value,
    functions: value,
  });
  const summed = metric(
    entries.reduce((sum, [, value]) => sum + value.covered, 0),
    entries.reduce((sum, [, value]) => sum + value.total, 0),
  );
  const out: Record<string, unknown> = { total: row(total ?? summed) };
  for (const [file, value] of entries) out[file] = row(value);
  return out;
}

const PACKAGES_SUMMARY = summary([
  ['/r/packages/ai/src/a.ts', metric(99, 100)],
  ['/r/packages/ai/src/b.ts', metric(49, 50)],
  ['/r/packages/chart/src/c.ts', metric(30, 30)],
]);

const EVAL_SUMMARY = summary([
  ['/r/eval/ablate.ts', metric(96, 100)],
  ['/r/eval/bird/run.ts', metric(195, 200)],
]);

describe('mainBlock', () => {
  it('aggregates package entries by dimension and package, and records its threshold and source', () => {
    const { block, packages, problems } = mainBlock(PACKAGES_SUMMARY);
    expect(problems).toEqual([]);
    expect(block).toMatchObject({ files: 3, threshold: 95, source: MAIN_SOURCE });
    // 99 + 49 + 30 = 178 of 180 = 98.88% truncated, summed rather than averaged over three files.
    expect(block.statements).toEqual({ pct: 98.88, covered: 178, total: 180 });
    expect(block.lines).toEqual({ pct: 98.88, covered: 178, total: 180 });
    expect(packages['ai']?.statements).toBe(98.66);
    expect(packages['chart']?.branches).toBe(100);
  });

  it('refuses a summary that carries eval entries: that is the round-406 mix-up in the other direction', () => {
    const mixed = summary([
      ['/r/packages/ai/src/a.ts', metric(99, 100)],
      ['/r/eval/ablate.ts', metric(90, 100)],
    ]);
    const { problems } = mainBlock(mixed);
    expect(problems.some((problem) => problem.includes('non-package') && problem.includes('/r/eval/ablate.ts'))).toBe(
      true,
    );
    expect(problems.some((problem) => problem.includes('must be built from the packages summary'))).toBe(true);
  });

  it('refuses an empty summary and a dimension below the standard, and an unmeasured dimension as unmeasured', () => {
    expect(mainBlock({ total: summary([]).total }).problems.some((p) => p.includes('no package entries'))).toBe(true);
    const low = summary([['/r/packages/ai/src/a.ts', metric(94, 100)]], metric(94, 100));
    expect(mainBlock(low).problems.some((p) => p.includes('statements') && p.includes('below the 95%'))).toBe(true);
    const empty = summary([['/r/packages/ai/src/empty.ts', metric(0, 0)]]);
    expect(mainBlock(empty).problems.some((p) => p.includes('0/0') && p.includes('unmeasured'))).toBe(true);
  });

  it('refuses a summary whose total row contradicts its package entries', () => {
    const drifted = summary([['/r/packages/ai/src/a.ts', metric(99, 100)]], metric(100, 100));
    expect(mainBlock(drifted).problems.some((p) => p.includes('total row') && p.includes('entries'))).toBe(true);
  });
});

describe('evalBlock', () => {
  it('aggregates eval entries and records its own threshold and source', () => {
    const { block, problems } = evalBlock(EVAL_SUMMARY);
    expect(problems).toEqual([]);
    expect(block).toMatchObject({
      files: 2,
      lines: 97,
      statements: 97,
      functions: 97,
      branches: 97,
      threshold: 95,
      source: EVAL_SOURCE,
    });
    expect(block.totals.lines).toEqual({ covered: 291, total: 300 });
  });

  it('refuses package entries in the eval summary and names any file below the threshold', () => {
    const mixed = evalBlock(
      summary([
        ['/r/eval/ablate.ts', metric(90, 100)],
        ['/r/packages/ai/src/a.ts', metric(100, 100)],
      ]),
    );
    expect(mixed.problems.some((p) => p.includes('non-eval') && p.includes('/r/packages/ai/src/a.ts'))).toBe(true);
    const below = evalBlock(summary([['/r/eval/ablate.ts', metric(10, 100)]]));
    expect(below.problems.some((p) => p.includes('eval/ablate.ts') && p.includes('below the 95%'))).toBe(true);
  });

  it('treats a data module with no branches or functions to cover as complete, not as below standard', () => {
    const data = {
      total: {
        lines: { covered: 10, total: 10 },
        statements: { covered: 10, total: 10 },
        branches: { covered: 0, total: 0 },
        functions: { covered: 0, total: 0 },
      },
      '/r/eval/corpus.ts': {
        lines: { covered: 10, total: 10 },
        statements: { covered: 10, total: 10 },
        branches: { covered: 0, total: 0 },
        functions: { covered: 0, total: 0 },
      },
    };
    const { block, problems } = evalBlock(data);
    expect(problems).toEqual([]);
    expect(block.branches).toBe(100);
    expect(block.lines).toBe(100);
  });
});

describe('buildReading and checkReading', () => {
  it('builds a reading that checks clean against the same summaries', () => {
    const reading = buildReading({
      round: 410,
      mainSummary: PACKAGES_SUMMARY,
      evalSummary: EVAL_SUMMARY,
      tests: '12520 passed | 38 skipped',
    });
    expect(reading.problems).toEqual([]);
    expect(reading.main.tests).toBe('12520 passed | 38 skipped');
    expect(checkReading(reading, { mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY })).toEqual([]);
  });

  it('truncates two-decimal percentages from the aggregate ratio like vitest, not summing file pcts', () => {
    const thirds = summary([
      ['/r/packages/ai/src/a.ts', metric(2, 3)],
      ['/r/packages/ai/src/b.ts', metric(2, 3)],
    ]);
    const { block } = mainBlock(thirds);
    // 4/6 = 66.666… truncates to 66.66; summing per-file rounded 66.67s would have said 133.34.
    expect(block.statements.pct).toBe(66.66);
  });

  it('catches the round-406 mix-up: a main block that carries eval figures', () => {
    const reading = buildReading({ round: 406, mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY });
    const evalFigures = evalBlock(EVAL_SUMMARY).block;
    const mixed = {
      ...reading,
      main: {
        ...reading.main,
        files: evalFigures.files,
        statements: {
          pct: evalFigures.statements,
          covered: evalFigures.totals.statements.covered,
          total: evalFigures.totals.statements.total,
        },
        lines: {
          pct: evalFigures.lines,
          covered: evalFigures.totals.lines.covered,
          total: evalFigures.totals.lines.total,
        },
        branches: {
          pct: evalFigures.branches,
          covered: evalFigures.totals.branches.covered,
          total: evalFigures.totals.branches.total,
        },
        functions: {
          pct: evalFigures.functions,
          covered: evalFigures.totals.functions.covered,
          total: evalFigures.totals.functions.total,
        },
      },
    };
    const problems = checkReading(mixed, { mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY });
    expect(problems.some((p) => p.includes('mixed scope'))).toBe(true);
    expect(problems.some((p) => p.includes('eval summary'))).toBe(true);
  });

  it('rejects a reading that does not record its threshold, or records a lower one', () => {
    const reading = buildReading({ round: 410, mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY });
    const missing = { ...reading, main: { ...reading.main } };
    delete (missing.main as Record<string, unknown>).threshold;
    expect(checkReading(missing, { mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY }).some((p) => p.includes('threshold'))).toBe(true);
    const lowered = { ...reading, eval: { ...reading.eval, threshold: 90 } };
    expect(checkReading(lowered, { mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY }).some((p) => p.includes('threshold'))).toBe(true);
  });

  it('rejects drift in any dimension or file count against the summaries', () => {
    const reading = buildReading({ round: 410, mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY });
    const drifted = {
      ...reading,
      main: { ...reading.main, statements: { pct: 99.49, covered: 16653, total: 16737 } },
      eval: { ...reading.eval, files: 279 },
    };
    const problems = checkReading(drifted, { mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY });
    expect(problems.some((p) => p.includes('main.statements') && p.includes('16653'))).toBe(true);
    expect(problems.some((p) => p.includes('eval.files') && p.includes('279'))).toBe(true);
  });
});
