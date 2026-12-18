#!/usr/bin/env node
/**
 * Build and check a coverage reading from its two summaries.
 *
 * Rounds 406–408 recorded the eval coverage totals in the `main` block of their readings. The
 * numbers were real and belonged to a real run — the eval run — and sat in the column that says
 * "the packages". Nothing in a hand-assembled JSON says where a number came from, so the mistake
 * survived three rounds until round 409 traced both blocks back to their own file.
 *
 * This tool is the provenance. `main` is aggregated from `coverage/coverage-summary.json` and only
 * from entries under a package; `eval` is aggregated from `coverage-eval/coverage-summary.json` and
 * only from entries under `eval/`. A summary carrying entries from the other scope is refused, a
 * reading that omits its threshold is refused, and a reading whose `main` block carries the eval
 * figures is named for what it is. It is read-only: `--out` writes a new reading, never a summary.
 *
 *   node tools/coverage-reading.mjs                          # print the two blocks as JSON
 *   node tools/coverage-reading.mjs --round 410 --tests "…" --out <reading.json>
 *   node tools/coverage-reading.mjs --check <reading.json>   # verify a committed reading
 *   node tools/coverage-reading.mjs --self-test
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const DEFAULT_MAIN = join(ROOT, 'coverage/coverage-summary.json');
const DEFAULT_EVAL = join(ROOT, 'coverage-eval/coverage-summary.json');

export const DIMENSIONS = ['lines', 'statements', 'branches', 'functions'];
export const MAIN_SOURCE = 'coverage/coverage-summary.json (packages only)';
export const EVAL_SOURCE = 'coverage-eval/coverage-summary.json (eval only)';
export const THRESHOLD = 95;

// Vitest's json-summary truncates percentages to two decimals (99.4986 → 99.49). Matching that
// convention keeps a reading comparable with the gate output and the per-file summaries; rounding
// here would print 99.50 beside a gate line that says 99.49 for the same run.
const round2 = (value) => Math.floor(value * 100 + 1e-9) / 100;
const pctOf = (metric) => (metric.total === 0 ? null : round2((metric.covered / metric.total) * 100));
const formatPct = (value) => (value === null ? 'n/a' : value.toFixed(2));

/** Entries of a summary that are not the aggregate `total` row. */
function entriesOf(summary) {
  return Object.entries(summary).filter(([file]) => file !== 'total');
}

/** Sum four dimensions over a list of per-file rows. */
function aggregate(rows) {
  return Object.fromEntries(
    DIMENSIONS.map((dimension) => {
      const covered = rows.reduce((sum, [, metrics]) => sum + (metrics[dimension]?.covered ?? 0), 0);
      const total = rows.reduce((sum, [, metrics]) => sum + (metrics[dimension]?.total ?? 0), 0);
      return [dimension, { covered, total }];
    }),
  );
}

/** `/r/packages/ai/src/a.ts` → `ai`. */
function packageOf(file) {
  const match = /\/packages\/([^/]+)\//.exec(file);
  return match === null ? undefined : match[1];
}

function checkTotalRow(summary, totals, problems, label) {
  const declared = summary?.total;
  if (typeof declared !== 'object' || declared === null) return;
  for (const dimension of DIMENSIONS) {
    const row = declared[dimension];
    if (typeof row !== 'object' || row === null) continue;
    if (row.covered !== totals[dimension].covered || row.total !== totals[dimension].total) {
      problems.push(
        `${label}: total row ${dimension} is ${String(row.covered)}/${String(row.total)} but its entries sum to ` +
          `${String(totals[dimension].covered)}/${String(totals[dimension].total)}`,
      );
    }
  }
}

function checkBelow(problems, label, dimension, pct, threshold) {
  if (pct === null) {
    problems.push(`${label}: ${dimension} is unmeasured (0/0) and cannot pass a ${String(threshold)}% standard`);
  } else if (pct < threshold) {
    problems.push(`${label}: ${dimension} ${formatPct(pct)}% is below the ${String(threshold)}% standard`);
  }
}

/**
 * Build the `main` block from the packages summary.
 *
 * Returns the block, the per-package numbers beside it, and any problem that makes the reading
 * unfit to record. Every non-package entry is a mixed-scope summary and is refused by name.
 */
export function mainBlock(summary, { threshold = THRESHOLD } = {}) {
  const problems = [];
  const entries = entriesOf(summary ?? {});
  const stray = entries.filter(([file]) => !file.includes('/packages/'));
  for (const [file] of stray.slice(0, 3)) {
    problems.push(
      `main: non-package entry ${file} found in the packages summary; the main block must be built from the packages summary only (mixed scope)`,
    );
  }
  if (stray.length > 3) problems.push(`main: and ${String(stray.length - 3)} more non-package entries in the packages summary`);
  const rows = entries.filter(([file]) => file.includes('/packages/'));
  if (rows.length === 0) {
    problems.push('main: no package entries found; the summary is empty or names no packages');
  }
  const totals = aggregate(rows);
  checkTotalRow(summary, totals, problems, 'main');
  const block = {
    files: rows.length,
    threshold,
    source: MAIN_SOURCE,
  };
  for (const dimension of DIMENSIONS) {
    const pct = pctOf(totals[dimension]);
    block[dimension] = { pct, covered: totals[dimension].covered, total: totals[dimension].total };
    if (rows.length > 0) checkBelow(problems, 'main', dimension, pct, threshold);
  }
  // Per-package numbers, summed per package so a small file cannot weigh like a large one.
  const byPackage = new Map();
  for (const [file, metrics] of rows) {
    const pkg = packageOf(file);
    if (pkg === undefined) continue;
    const bucket = byPackage.get(pkg) ?? new Map(DIMENSIONS.map((dimension) => [dimension, { covered: 0, total: 0 }]));
    for (const dimension of DIMENSIONS) {
      bucket.get(dimension).covered += metrics[dimension]?.covered ?? 0;
      bucket.get(dimension).total += metrics[dimension]?.total ?? 0;
    }
    byPackage.set(pkg, bucket);
  }
  const packages = Object.fromEntries(
    [...byPackage.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([pkg, bucket]) => [
        pkg,
        Object.fromEntries(DIMENSIONS.map((dimension) => [dimension, pctOf(bucket.get(dimension))])),
      ]),
  );
  return { block, packages, problems };
}

/**
 * Build the `eval` block from the eval summary.
 *
 * Every file must clear the standard on every dimension; the offenders are named (capped at eight)
 * rather than folded into a group ratio that a large file can carry.
 */
export function evalBlock(summary, { threshold = THRESHOLD } = {}) {
  const problems = [];
  const entries = entriesOf(summary ?? {});
  const stray = entries.filter(([file]) => !file.includes('/eval/'));
  for (const [file] of stray.slice(0, 3)) {
    problems.push(
      `eval: non-eval entry ${file} found in the eval summary; the eval block must be built from the eval summary only (mixed scope)`,
    );
  }
  if (stray.length > 3) problems.push(`eval: and ${String(stray.length - 3)} more non-eval entries in the eval summary`);
  const rows = entries.filter(([file]) => file.includes('/eval/'));
  if (rows.length === 0) problems.push('eval: no eval entries found; the summary is empty or names no eval files');
  const totals = aggregate(rows);
  checkTotalRow(summary, totals, problems, 'eval');
  let shortFiles = 0;
  for (const [file, metrics] of rows) {
    const index = file.indexOf('/eval/');
    const name = file.slice(index + 1);
    const short = DIMENSIONS.filter((dimension) => {
      const metric = metrics[dimension] ?? { covered: 0, total: 0 };
      // A data module has no branches or functions to cover; v8 renders 0/0 as 100% and the
      // ledger records it as 100. Only a measurable dimension can fall short of the standard.
      if (metric.total === 0) return false;
      return pctOf(metric) < threshold;
    });
    if (short.length === 0) continue;
    shortFiles += 1;
    if (shortFiles <= 8) {
      const detail = short
        .map((dimension) => `${dimension} ${formatPct(pctOf(metrics[dimension] ?? { covered: 0, total: 0 }))}%`)
        .join(', ');
      problems.push(`eval: ${name} is below the ${String(threshold)}% standard (${detail})`);
    }
  }
  if (shortFiles > 8) problems.push(`eval: and ${String(shortFiles - 8)} more files below the ${String(threshold)}% standard`);
  const block = {
    files: rows.length,
    threshold,
    source: EVAL_SOURCE,
  };
  for (const dimension of DIMENSIONS) {
    // A dimension with no measurable code (all data modules, no branches anywhere) renders as
    // complete, the same way v8 and the eval ledger record 0/0 for one file.
    block[dimension] = totals[dimension].total === 0 ? 100 : pctOf(totals[dimension]);
  }
  block.totals = Object.fromEntries(
    DIMENSIONS.map((dimension) => [dimension, { covered: totals[dimension].covered, total: totals[dimension].total }]),
  );
  return { block, problems };
}

/** One reading: both blocks from their own summary plus the per-package view. */
export function buildReading({ round, mainSummary, evalSummary, threshold = THRESHOLD, tests }) {
  const main = mainBlock(mainSummary, { threshold });
  const evaluation = evalBlock(evalSummary, { threshold });
  return {
    round,
    main: { ...main.block, ...(tests === undefined ? {} : { tests }), source: MAIN_SOURCE },
    eval: { ...evaluation.block, source: EVAL_SOURCE },
    packages: main.packages,
    problems: [...main.problems, ...evaluation.problems],
  };
}

function matchesEvalFigures(claimed, expectedEval) {
  return DIMENSIONS.every((dimension) => {
    const row = claimed?.[dimension];
    const totals = expectedEval.totals?.[dimension];
    if (row === undefined || totals === undefined) return false;
    return row.pct === expectedEval[dimension] && row.covered === totals.covered && row.total === totals.total;
  });
}

function compareRows(problems, claimed, expected, label, prefix) {
  for (const dimension of DIMENSIONS) {
    if (claimed[dimension] === undefined) {
      problems.push(`${label}.${prefix}${dimension} is missing; the summary measured ${String(expected[dimension])}`);
      continue;
    }
    const a = claimed[dimension];
    const b = expected[dimension];
    if (typeof a === 'object' && a !== null) {
      if (a.pct !== b.pct) problems.push(`${label}.${prefix}${dimension} pct ${String(a.pct)} does not match ${String(b.pct)}`);
      if (a.covered !== b.covered || a.total !== b.total) {
        problems.push(
          `${label}.${prefix}${dimension} covered ${String(a.covered)}/${String(a.total)} does not match ` +
            `${String(b.covered)}/${String(b.total)}`,
        );
      }
    } else if (a !== b) {
      problems.push(`${label}.${prefix}${dimension} ${String(a)} does not match ${String(b)}`);
    }
  }
}

/**
 * Check a committed reading against both summaries. Returns every disagreement by name; an empty
 * list is the only pass.
 */
export function checkReading(reading, { mainSummary, evalSummary, threshold = THRESHOLD } = {}) {
  const problems = [];
  const expectedMain = mainBlock(mainSummary, { threshold });
  const expectedEval = evalBlock(evalSummary, { threshold });
  problems.push(...expectedMain.problems, ...expectedEval.problems);
  const claimedMain = reading?.main;
  const claimedEval = reading?.eval;
  if (typeof claimedMain !== 'object' || claimedMain === null) {
    problems.push('main: the reading has no main block');
  } else {
    if (typeof claimedMain.threshold !== 'number') {
      problems.push('main: the main block does not record a numeric threshold');
    } else if (claimedMain.threshold !== threshold) {
      problems.push(`main: threshold ${String(claimedMain.threshold)} does not match the ${String(threshold)}% standard`);
    }
    if (claimedMain.source !== MAIN_SOURCE) {
      problems.push(`main: source ${String(claimedMain.source)} must be ${MAIN_SOURCE}`);
    }
    if (matchesEvalFigures(claimedMain, expectedEval.block)) {
      problems.push(
        'main: the main block reports the eval summary figures (mixed scope); the main block must be built from ' +
          `${MAIN_SOURCE}, not the eval summary`,
      );
    } else {
      compareRows(problems, claimedMain, expectedMain.block, 'main', '');
      if (claimedMain.files !== expectedMain.block.files) {
        problems.push(`main.files ${String(claimedMain.files)} does not match ${String(expectedMain.block.files)}`);
      }
    }
  }
  if (typeof claimedEval !== 'object' || claimedEval === null) {
    problems.push('eval: the reading has no eval block');
  } else {
    if (typeof claimedEval.threshold !== 'number') {
      problems.push('eval: the eval block does not record a numeric threshold');
    } else if (claimedEval.threshold !== threshold) {
      problems.push(`eval: threshold ${String(claimedEval.threshold)} does not match the ${String(threshold)}% standard`);
    }
    if (claimedEval.source !== EVAL_SOURCE) {
      problems.push(`eval: source ${String(claimedEval.source)} must be ${EVAL_SOURCE}`);
    }
    if (claimedEval.files !== expectedEval.block.files) {
      problems.push(`eval.files ${String(claimedEval.files)} does not match ${String(expectedEval.block.files)}`);
    }
    compareRows(problems, claimedEval, expectedEval.block, 'eval', '');
    for (const dimension of DIMENSIONS) {
      const claimedTotal = claimedEval.totals?.[dimension];
      const expectedTotal = expectedEval.block.totals[dimension];
      if (claimedTotal === undefined) {
        problems.push(`eval.totals.${dimension} is missing`);
      } else if (claimedTotal.covered !== expectedTotal.covered || claimedTotal.total !== expectedTotal.total) {
        problems.push(
          `eval.totals.${dimension} ${String(claimedTotal.covered)}/${String(claimedTotal.total)} does not match ` +
            `${String(expectedTotal.covered)}/${String(expectedTotal.total)}`,
        );
      }
    }
  }
  return problems;
}

/**
 * Whether a reading's `main` block mirrors its own `eval` percentages.
 *
 * The pre-round-409 readings wrote the eval totals under `main` while keeping the eval block
 * beside them, so the two blocks repeated one scope's percentages. That signature is what names
 * the round-406–408 mix-up on a file whose historical summaries no longer exist to compare with:
 * the figures cannot equal today's summaries, but they still equal each other inside the file.
 */
function mainMirrorsEval(reading) {
  const main = reading?.main;
  const evaluation = reading?.eval;
  if (typeof main !== 'object' || main === null || typeof evaluation !== 'object' || evaluation === null) return false;
  let comparable = 0;
  for (const dimension of DIMENSIONS) {
    const mainRow = main[dimension];
    const mainPct = typeof mainRow === 'object' && mainRow !== null ? mainRow.pct : mainRow;
    const evalRow = evaluation[dimension];
    const evalPct = typeof evalRow === 'object' && evalRow !== null ? evalRow.pct : evalRow;
    if (typeof mainPct !== 'number' || typeof evalPct !== 'number') return false;
    comparable += 1;
    if (mainPct !== evalPct) return false;
  }
  return comparable === DIMENSIONS.length;
}

/**
 * Audit legacy readings against the current tool without rewriting them.
 *
 * Rounds 406–409 were written before the reading carried a threshold or a source, and 406–408
 * also placed the eval totals in the `main` block. Those files are history and must stay as
 * written; this audit records what the current checker says about each one, names the missing
 * fields structurally, and counts how many the checker refuses. It never mutates its input and
 * never writes a legacy file back.
 */
export function auditLegacyReadings(entries, { mainSummary, evalSummary, threshold = THRESHOLD } = {}) {
  const audited = entries.map(({ path, reading }) => {
    const problems = checkReading(reading, { mainSummary, evalSummary, threshold });
    const main = typeof reading?.main === 'object' && reading.main !== null ? reading.main : undefined;
    const evaluation = typeof reading?.eval === 'object' && reading.eval !== null ? reading.eval : undefined;
    const missingBlock = main === undefined || evaluation === undefined;
    const missingThreshold = [];
    if (main !== undefined && typeof main.threshold !== 'number') missingThreshold.push('main');
    if (evaluation !== undefined && typeof evaluation.threshold !== 'number') missingThreshold.push('eval');
    const missingSource = [];
    if (main !== undefined && main.source !== MAIN_SOURCE) missingSource.push('main');
    if (evaluation !== undefined && evaluation.source !== EVAL_SOURCE) missingSource.push('eval');
    const mirrors = mainMirrorsEval(reading);
    const categories = [];
    if (missingBlock) categories.push('missing-block');
    if (missingThreshold.length > 0) categories.push('missing-threshold');
    if (missingSource.length > 0) categories.push('missing-source');
    if (mirrors) categories.push('main-mirrors-eval');
    if (problems.length > 0) categories.push('refused-by-check');
    const accepted = problems.length === 0 && categories.length === 0;
    return {
      path,
      round: typeof reading?.round === 'number' ? reading.round : null,
      accepted,
      missingThreshold,
      missingSource,
      mainMirrorsEval: mirrors,
      categories,
      problems: [...problems],
    };
  });
  return {
    kind: 'legacy-coverage-audit',
    readOnly: true,
    rewritten: false,
    threshold,
    entries: audited,
    summary: {
      files: audited.length,
      accepted: audited.filter((entry) => entry.accepted).length,
      refused: audited.filter((entry) => !entry.accepted).length,
    },
  };
}

function readJson(path) {
  if (!existsSync(path)) throw new Error(`coverage-reading: ${path} does not exist`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Compact self-check over synthetic summaries; the full cases live in test/coverage-reading.test.ts. */
function selfTest() {
  const row = (covered, total) => ({
    lines: { covered, total },
    statements: { covered, total },
    branches: { covered, total },
    functions: { covered, total },
  });
  const main = {
    total: row(99, 100),
    '/r/packages/ai/src/a.ts': row(99, 100),
  };
  const evaluation = {
    total: row(100, 100),
    '/r/eval/ablate.ts': row(100, 100),
  };
  const failures = [];
  const reading = buildReading({ round: 0, mainSummary: main, evalSummary: evaluation });
  if (reading.problems.length > 0) failures.push(`clean fixture reported problems: ${reading.problems.join('; ')}`);
  if (checkReading(reading, { mainSummary: main, evalSummary: evaluation }).length > 0) {
    failures.push('a clean reading did not check clean');
  }
  const mixedSummary = { ...main, '/r/eval/ablate.ts': row(100, 100) };
  if (mainBlock(mixedSummary).problems.length === 0) failures.push('a main summary carrying an eval entry was accepted');
  const mixedReading = {
    ...reading,
    main: {
      ...reading.main,
      files: 1,
      statements: { pct: 100, covered: 100, total: 100 },
      lines: { pct: 100, covered: 100, total: 100 },
      branches: { pct: 100, covered: 100, total: 100 },
      functions: { pct: 100, covered: 100, total: 100 },
    },
  };
  if (!checkReading(mixedReading, { mainSummary: main, evalSummary: evaluation }).some((p) => p.includes('mixed scope'))) {
    failures.push('a main block carrying eval figures was not named mixed scope');
  }
  const noThreshold = { ...reading, main: { ...reading.main } };
  delete noThreshold.main.threshold;
  if (!checkReading(noThreshold, { mainSummary: main, evalSummary: evaluation }).some((p) => p.includes('threshold'))) {
    failures.push('a reading without a threshold was accepted');
  }
  const legacy = {
    round: 406,
    main: {
      files: 1,
      statements: { pct: 100, covered: 10, total: 10 },
      lines: { pct: 100, covered: 10, total: 10 },
      branches: { pct: 100, covered: 10, total: 10 },
      functions: { pct: 100, covered: 10, total: 10 },
    },
    eval: { files: 1, statements: 100, lines: 100, branches: 100, functions: 100 },
  };
  const audit = auditLegacyReadings([{ path: 'legacy.json', reading: legacy }], { mainSummary: main, evalSummary: evaluation });
  const entry = audit.entries[0];
  if (entry.accepted || !entry.categories.includes('main-mirrors-eval') || !entry.categories.includes('missing-threshold')) {
    failures.push('a legacy reading was not refused with its structural categories named');
  }
  if (audit.readOnly !== true || audit.rewritten !== false || audit.summary.refused !== 1) {
    failures.push('the legacy audit did not report itself as read-only and refused');
  }
  if (!auditLegacyReadings([{ path: 'clean.json', reading }], { mainSummary: main, evalSummary: evaluation }).entries[0].accepted) {
    failures.push('a clean reading was not accepted by the legacy audit');
  }
  return failures;
}

function main(argv) {
  if (argv.includes('--self-test')) {
    const failures = selfTest();
    for (const failure of failures) console.error(failure);
    if (failures.length > 0) process.exit(1);
    console.log('coverage reading self-test: a clean reading passes, a mixed-scope main summary is refused, a main block carrying eval figures is named mixed scope, a missing threshold is refused, and a legacy reading is audited read-only');
    return;
  }
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const mainPath = value('--main') ?? DEFAULT_MAIN;
  const evalPath = value('--eval') ?? DEFAULT_EVAL;
  const mainSummary = readJson(mainPath);
  const evalSummary = readJson(evalPath);
  const auditIndex = argv.indexOf('--legacy-audit');
  if (auditIndex !== -1) {
    const paths = [];
    for (let index = auditIndex + 1; index < argv.length; index += 1) {
      const token = argv[index];
      if (token.startsWith('--')) break;
      paths.push(token);
    }
    if (paths.length === 0) {
      console.error('coverage reading: --legacy-audit needs at least one reading path');
      process.exit(1);
      return;
    }
    const entries = paths.map((path) => ({ path, reading: readJson(resolve(path)) }));
    const audit = auditLegacyReadings(entries, { mainSummary, evalSummary });
    const roundArg = value('--round');
    const receipt = roundArg === undefined ? audit : { round: Number(roundArg), ...audit };
    const out = value('--out');
    const text = `${JSON.stringify(receipt, null, 2)}\n`;
    if (out !== undefined) {
      writeFileSync(resolve(out), text);
      console.log(`coverage reading: wrote legacy audit ${resolve(out)} (${String(audit.summary.refused)} of ${String(audit.summary.files)} refused)`);
    } else {
      process.stdout.write(text);
    }
    if (audit.summary.accepted > 0) {
      for (const entry of audit.entries.filter((item) => item.accepted)) {
        console.error(`coverage reading: ${entry.path} is accepted by the current tool and is not a legacy reading`);
      }
      process.exit(1);
    }
    return;
  }
  const checkPath = value('--check');
  if (checkPath !== undefined) {
    const problems = checkReading(readJson(resolve(checkPath)), { mainSummary, evalSummary });
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
    console.log(`coverage reading: ${resolve(checkPath)} matches both summaries at the ${String(THRESHOLD)}% standard`);
    return;
  }
  const round = value('--round');
  const reading = buildReading({
    round: round === undefined ? null : Number(round),
    mainSummary,
    evalSummary,
    ...(value('--tests') === undefined ? {} : { tests: value('--tests') }),
  });
  for (const problem of reading.problems) console.error(problem);
  if (reading.problems.length > 0) process.exit(1);
  const out = value('--out');
  const text = `${JSON.stringify(reading, null, 2)}\n`;
  if (out !== undefined) {
    writeFileSync(resolve(out), text);
    console.log(`coverage reading: wrote ${resolve(out)}`);
  } else {
    process.stdout.write(text);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main(process.argv.slice(2));
}
