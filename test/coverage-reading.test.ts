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
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EVAL_SOURCE,
  MAIN_SOURCE,
  auditLegacyReadings,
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

describe('auditLegacyReadings', () => {
  /** A pre-round-409 reading: no threshold/source, and a `main` block carrying its own eval percentages. */
  const legacy = (round: number, opts: { source?: boolean; mirrored?: boolean } = {}) => ({
    round,
    main: {
      files: 475,
      statements: { pct: opts.mirrored === false ? 99.49 : 99.71, covered: 990, total: 1000 },
      lines: { pct: opts.mirrored === false ? 99.49 : 99.71, covered: 990, total: 1000 },
      branches: { pct: opts.mirrored === false ? 97.8 : 98.79, covered: 98, total: 100 },
      functions: { pct: opts.mirrored === false ? 99.71 : 100, covered: 10, total: 10 },
      ...(opts.source === true ? { source: MAIN_SOURCE } : {}),
    },
    eval: {
      files: 277,
      statements: 99.71,
      lines: 99.71,
      branches: 98.79,
      functions: 100,
      ...(opts.source === true ? { source: EVAL_SOURCE, totals: { lines: { covered: 1, total: 1 }, statements: { covered: 1, total: 1 }, branches: { covered: 1, total: 1 }, functions: { covered: 1, total: 1 } } } : {}),
    },
  });

  const first = <T,>(items: readonly T[]): T => {
    const head = items[0];
    if (head === undefined) throw new Error('expected an entry');
    return head;
  };

  it('records missing thresholds and sources without rewriting the legacy reading', () => {
    const reading = legacy(406);
    const snapshot = JSON.stringify(reading);
    const audit = auditLegacyReadings([{ path: 'readings/406/coverage-406.json', reading }], {
      mainSummary: PACKAGES_SUMMARY,
      evalSummary: EVAL_SUMMARY,
    });
    expect(audit.kind).toBe('legacy-coverage-audit');
    expect(audit.readOnly).toBe(true);
    expect(audit.rewritten).toBe(false);
    const entry = first(audit.entries);
    expect(entry.path).toBe('readings/406/coverage-406.json');
    expect(entry.round).toBe(406);
    expect(entry.accepted).toBe(false);
    expect(entry.missingThreshold).toEqual(['main', 'eval']);
    expect(entry.missingSource).toEqual(['main', 'eval']);
    expect(entry.mainMirrorsEval).toBe(true);
    expect(entry.categories).toContain('missing-threshold');
    expect(entry.categories).toContain('missing-source');
    expect(entry.categories).toContain('main-mirrors-eval');
    expect(entry.problems.length).toBeGreaterThan(0);
    // Read-only: the audit never touches the object it was handed.
    expect(JSON.stringify(reading)).toBe(snapshot);
    expect(audit.summary).toEqual({ files: 1, accepted: 0, refused: 1 });
  });

  it('separates a round-409-shaped reading (source present, no threshold) from a mixed-scope one', () => {
    const audit = auditLegacyReadings(
      [{ path: 'readings/409/coverage-409.json', reading: legacy(409, { source: true, mirrored: false }) }],
      { mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY },
    );
    const entry = first(audit.entries);
    expect(entry.missingThreshold).toEqual(['main', 'eval']);
    expect(entry.missingSource).toEqual([]);
    expect(entry.mainMirrorsEval).toBe(false);
    expect(entry.categories).toContain('missing-threshold');
    expect(entry.categories).not.toContain('main-mirrors-eval');
    expect(entry.categories).not.toContain('missing-source');
  });

  it('accepts a current reading as current, so the audit cannot quietly pass off a clean file as legacy', () => {
    const current = buildReading({ round: 410, mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY });
    const audit = auditLegacyReadings([{ path: 'readings/410/coverage-410.json', reading: current }], {
      mainSummary: PACKAGES_SUMMARY,
      evalSummary: EVAL_SUMMARY,
    });
    const entry = first(audit.entries);
    expect(entry.accepted).toBe(true);
    expect(entry.categories).toEqual([]);
    expect(audit.summary).toEqual({ files: 1, accepted: 1, refused: 0 });
  });

  it('records an unreadable shape rather than crashing on a reading with no blocks', () => {
    const audit = auditLegacyReadings([{ path: 'broken.json', reading: null }], {
      mainSummary: PACKAGES_SUMMARY,
      evalSummary: EVAL_SUMMARY,
    });
    expect(first(audit.entries).accepted).toBe(false);
    expect(first(audit.entries).categories).toContain('missing-block');
    expect(first(audit.entries).problems.some((p) => p.includes('main block'))).toBe(true);
  });
});

describe('command line', () => {
  const tool = fileURLToPath(new URL('../tools/coverage-reading.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'coverage-reading-'));
  const mainPath = join(dir, 'main.json');
  const evalPath = join(dir, 'eval.json');
  writeFileSync(mainPath, JSON.stringify(PACKAGES_SUMMARY));
  writeFileSync(evalPath, JSON.stringify(EVAL_SUMMARY));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [tool, '--main', mainPath, '--eval', evalPath, ...args], { encoding: 'utf8' });

  it('writes a reading to --out and checks it back clean', () => {
    const out = join(dir, 'reading.json');
    const built = run('--round', '411', '--tests', '12542 passed | 38 skipped', '--out', out);
    expect(built.status).toBe(0);
    expect(existsSync(out)).toBe(true);
    const parsed = JSON.parse(readFileSync(out, 'utf8')) as { round: number; main: { tests: string } };
    expect(parsed.round).toBe(411);
    expect(parsed.main.tests).toBe('12542 passed | 38 skipped');
    const checked = run('--check', out);
    expect(checked.status).toBe(0);
    expect(checked.stdout).toContain('matches both summaries');
  });

  it('exits non-zero when --check refuses a reading, naming the problem', () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ round: 406, main: {}, eval: {} }));
    const checked = run('--check', bad);
    expect(checked.status).toBe(1);
    expect(checked.stderr).toContain('threshold');
  });

  it('writes a dated legacy audit receipt and refuses an invocation with no paths', () => {
    const legacyPath = join(dir, 'legacy.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        round: 406,
        main: {
          files: 1,
          statements: { pct: 100, covered: 10, total: 10 },
          lines: { pct: 100, covered: 10, total: 10 },
          branches: { pct: 100, covered: 10, total: 10 },
          functions: { pct: 100, covered: 10, total: 10 },
        },
        eval: { files: 1, statements: 100, lines: 100, branches: 100, functions: 100 },
      }),
    );
    const out = join(dir, 'audit.json');
    const audited = run('--legacy-audit', legacyPath, '--round', '411', '--out', out);
    expect(audited.status).toBe(0);
    expect(audited.stdout).toContain('1 of 1 refused');
    const receipt = JSON.parse(readFileSync(out, 'utf8')) as {
      round: number;
      readOnly: boolean;
      summary: { refused: number };
      entries: { categories: string[] }[];
    };
    expect(receipt.round).toBe(411);
    expect(receipt.readOnly).toBe(true);
    expect(receipt.summary.refused).toBe(1);
    expect(receipt.entries[0]?.categories).toContain('main-mirrors-eval');
    const missing = run('--legacy-audit');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('at least one reading path');
    // Without --out the receipt goes to stdout as the same JSON.
    const printed = run('--legacy-audit', legacyPath);
    expect(printed.status).toBe(0);
    expect(JSON.parse(printed.stdout).kind).toBe('legacy-coverage-audit');
  });

  it('exits non-zero when a path handed to the legacy audit is already a current reading', () => {
    const clean = join(dir, 'clean.json');
    writeFileSync(clean, JSON.stringify(buildReading({ round: 410, mainSummary: PACKAGES_SUMMARY, evalSummary: EVAL_SUMMARY })));
    const audited = run('--legacy-audit', clean);
    expect(audited.status).toBe(1);
    expect(audited.stderr).toContain('is accepted by the current tool and is not a legacy reading');
  });
});
