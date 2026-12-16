/**
 * The pre-registered verdict, written as arithmetic so the criteria are not read by hand.
 *
 * Round 370 registered `macsql-prompt-reasoning` against `macsql-prompt` on the dev split with
 * four bars, before any reading of the arm existed:
 *
 *   (a) accuracy: at least +1.0pp (>= 16 net cases of 1,532) and exact McNemar p < 0.05;
 *   (b) budget: one call a case and the prompt cost guard passes (prompt <= 1.20x, cached share
 *       down at most 10pp, list-price bill <= 1.50x);
 *   (c) shapes: none of the four non-error failure shapes (values, row-count, column-count, empty)
 *       regresses by more than 1.0pp;
 *   (d) procedure: a failure retires `sql-like-prompt` into closed-levers with no second arm, and
 *       a pass still needs a second confirming dispatch before the product may adopt it.
 *
 * A pre-registration that lives only in a document is read after the run by whoever is holding the
 * artifact, and that reader knows the result. This file decides the same four bars from the
 * artifact alone: it re-uses `pairOutcome` for the paired counts and the exact test, `costCheck`
 * for the three budget ratios, and the artifact's own failure reasons and token columns for the
 * rest. It spends no model call — it only reads a run that was already paid for.
 *
 * The verdict is a union of three states rather than a boolean, because a boolean would fold
 * "the experiment failed" together with "the artifact cannot be judged": the first closes a
 * lever, the second closes nothing and has to be fixed.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PROMPT_COST_CRITERION, costCheck } from './spend.js';
import type { CostCheck, TokenBill } from './spend.js';
import { pairOutcome } from './pair.js';
import type { PairArtifact, PairOutcome } from './pair.js';
import { billOf } from '../price.js';

/** The arm the product ships today; the left side of every pair this verdict reads. */
export const PREREG_INCUMBENT = 'macsql-prompt';

/** The pre-registered challenger: the same prompt plus the eight-label SQL-Like working note. */
export const PREREG_CHALLENGER = 'macsql-prompt-reasoning';

/** The name the lever takes when the bars fail and the axis enters closed-levers. */
export const PREREG_LEVER = 'sql-like-prompt';

/** The four non-error failure shapes whose shares may not regress. */
export const PREREG_SHAPES = ['values', 'row-count', 'column-count', 'empty'] as const;

/** The registration itself, as numbers, so the verdict and the printout cannot disagree. */
export const PREREG_BARS = {
  /** Accuracy must rise by at least this much, in percentage points. */
  minDeltaPp: 1.0,
  /** The paired exact test's threshold. */
  alpha: 0.05,
  /** Neither arm may spend more than this many calls a case. */
  maxCallsMean: 1,
  /** No non-error failure shape may grow by more than this many points of the split. */
  maxShapeRegressionPp: 1.0,
} as const;

/** One arm row as the artifact files it: calls, token columns and nothing else is read here. */
export interface PreregArm {
  readonly arm?: string;
  readonly calls?: { readonly mean?: number };
  readonly tokens?: {
    readonly prompt?: number;
    readonly completion?: number;
    readonly cached?: number;
  };
}

/** The artifact this verdict reads: the paired cases plus the arms' calls and tokens. */
export interface PreregArtifact extends Omit<PairArtifact, 'arms'> {
  readonly arms?: readonly PreregArm[];
}

export type PreregVerdictKind = 'confirm' | 'close' | 'unreadable';

export type PreregAction = 'second-confirming-dispatch' | 'close-lever' | 'fix-artifact';

/** One of the three measured bars, as a verdict and a sentence a log can carry. */
export interface PreregBarReading {
  readonly bar: 'accuracy' | 'budget' | 'shapes';
  readonly passed: boolean;
  readonly detail: string;
}

/** One shape's share on each side and whether it crossed the regression limit. */
export interface ShapeReading {
  readonly shape: (typeof PREREG_SHAPES)[number];
  readonly leftCases: number;
  readonly rightCases: number;
  /** Challenger share minus incumbent share, in points of the split; positive is a regression. */
  readonly deltaPp: number;
  readonly regressed: boolean;
}

/** Everything the verdict states, so a caller can print or serialise one object. */
export interface PreregVerdict {
  readonly verdict: PreregVerdictKind;
  readonly action: PreregAction;
  readonly left: string;
  readonly right: string;
  readonly lever: string;
  readonly examined: number;
  readonly wins: number;
  readonly losses: number;
  readonly deltaPp: number;
  readonly p: number;
  readonly bars: readonly PreregBarReading[];
  readonly shapes: readonly ShapeReading[];
  /** Cost ratios, when the artifact carried both arms' token columns. */
  readonly cost?: CostCheck;
  readonly problems: readonly string[];
}

/** What reading each arm's row found: a value, or the problem that stops the bar being priced. */
type Read<T> = { readonly ok: true; readonly left: T; readonly right: T } | { readonly ok: false; readonly problem: string };

/** The zero-token probe that asks whether a model has a price row at all. */
function priced(model: string): boolean {
  return billOf(model, { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 }) !== undefined;
}

/** The two arms' token bills, or the problem that stops the bill being read. */
function billsOf(artifact: PreregArtifact, left: string, right: string): Read<TokenBill> {
  const bill = (arm: string): TokenBill | string => {
    // The arm row is guaranteed here: `callsOf` ran first and refused an artifact that had none.
    const tokens = artifact.arms?.find((entry) => entry.arm === arm)?.tokens;
    const prompt = tokens?.prompt;
    const completion = tokens?.completion;
    if (prompt === undefined || completion === undefined) {
      return `arm '${arm}' carries no prompt/completion tokens, so its bill cannot be read`;
    }
    return { prompt, completion, cached: tokens?.cached ?? 0 };
  };
  const baseline = bill(left);
  const candidate = bill(right);
  if (typeof baseline === 'string') return { ok: false, problem: baseline };
  if (typeof candidate === 'string') return { ok: false, problem: candidate };
  return { ok: true, left: baseline, right: candidate };
}

/** Both arms' mean calls, or the problem that stops the one-call bar being read. */
function callsOf(artifact: PreregArtifact, left: string, right: string): Read<number> {
  const mean = (arm: string): number | string => {
    const row = artifact.arms?.find((entry) => entry.arm === arm);
    if (row === undefined) return `the artifact has no arm row for '${arm}', so its call count cannot be read`;
    const value = row.calls?.mean;
    if (value === undefined || !Number.isFinite(value)) {
      return `arm '${arm}' carries no mean call count, so the one-call bar cannot be read`;
    }
    return value;
  };
  const baseline = mean(left);
  const candidate = mean(right);
  if (typeof baseline === 'string') return { ok: false, problem: baseline };
  if (typeof candidate === 'string') return { ok: false, problem: candidate };
  return { ok: true, left: baseline, right: candidate };
}

/** One shape's count on the pair, without the summary table's sort order getting in the way. */
function shapeCases(outcome: PairOutcome, arm: string, shape: string): number {
  return outcome.shapes.find((row) => row.arm === arm && row.shape === shape)?.cases ?? 0;
}

/** A signed percentage-point reading with two decimals. */
function signedPp(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}pp`;
}

/** A signed integer count. */
function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${String(value)}`;
}

/** Read the three measured bars and combine them into the registered verdict. */
export function judgePrereg(
  artifact: PreregArtifact,
  options: { readonly left?: string; readonly right?: string; readonly lever?: string } = {},
): PreregVerdict {
  const left = options.left ?? PREREG_INCUMBENT;
  const right = options.right ?? PREREG_CHALLENGER;
  const outcome = pairOutcome(artifact, left, right);
  const baseline = {
    left,
    right,
    lever: options.lever ?? PREREG_LEVER,
    examined: outcome.examined,
    wins: outcome.wins,
    losses: outcome.losses,
    p: outcome.p,
  } as const;
  const problems: string[] = [...outcome.problems];

  // A pair that is not paired has no delta to judge, and the arithmetic below would still produce
  // one from whatever both arms happened to share — so the instrument stops before scoring.
  if (outcome.problems.length > 0) {
    return {
      verdict: 'unreadable',
      action: 'fix-artifact',
      ...baseline,
      deltaPp: 0,
      bars: [],
      shapes: [],
      problems,
    };
  }

  const deltaPp = ((outcome.wins - outcome.losses) / outcome.examined) * 100;
  const minimumNet = Math.ceil(outcome.examined * (PREREG_BARS.minDeltaPp / 100));
  const accuracy: PreregBarReading = {
    bar: 'accuracy',
    passed: deltaPp >= PREREG_BARS.minDeltaPp && outcome.p < PREREG_BARS.alpha,
    detail:
      `+${PREREG_BARS.minDeltaPp.toFixed(1)}pp (>= ${String(minimumNet)} net of ${String(outcome.examined)}) ` +
      `and exact McNemar p < ${String(PREREG_BARS.alpha)}; read ${signedPp(deltaPp)} net ${signed(outcome.wins - outcome.losses)} p = ${outcome.p.toFixed(4)}`,
  };

  const shapes: ShapeReading[] = PREREG_SHAPES.map((shape) => {
    const leftCases = shapeCases(outcome, left, shape);
    const rightCases = shapeCases(outcome, right, shape);
    const delta = ((rightCases - leftCases) / outcome.examined) * 100;
    return { shape, leftCases, rightCases, deltaPp: delta, regressed: delta > PREREG_BARS.maxShapeRegressionPp };
  });
  const regressed = shapes.filter((shape) => shape.regressed);
  const shapesBar: PreregBarReading = {
    bar: 'shapes',
    passed: regressed.length === 0,
    detail:
      `limit +${String(PREREG_BARS.maxShapeRegressionPp)}pp each; ` +
      shapes.map((shape) => `${shape.shape} ${signedPp(shape.deltaPp)}`).join(', ') +
      (regressed.length === 0 ? '' : `; regressed: ${regressed.map((shape) => shape.shape).join(', ')}`),
  };

  const fail = (problem: string): PreregVerdict => ({
    verdict: 'unreadable',
    action: 'fix-artifact',
    ...baseline,
    deltaPp,
    bars: [accuracy, shapesBar],
    shapes,
    problems: [problem],
  });
  const calls = callsOf(artifact, left, right);
  if (!calls.ok) return fail(calls.problem);
  const bills = billsOf(artifact, left, right);
  if (!bills.ok) return fail(bills.problem);
  const model = artifact.model;
  if (model === undefined || model === '') {
    return fail('the artifact names no model, so its bill has no price row to read');
  }
  if (!priced(model)) return fail(`model '${model}' has no price row, so the budget bar cannot be priced`);
  const cost = costCheck(model, bills.right, bills.left, PROMPT_COST_CRITERION);
  const callsPassed = calls.left <= PREREG_BARS.maxCallsMean && calls.right <= PREREG_BARS.maxCallsMean;
  const costPassed = cost.ok && cost.reasons.length === 0;
  const budget: PreregBarReading = {
    bar: 'budget',
    passed: callsPassed && costPassed,
    detail:
      `calls ${calls.left.toFixed(2)} -> ${calls.right.toFixed(2)} (limit ${String(PREREG_BARS.maxCallsMean)})` +
      `; prompt ${cost.promptRatio.toFixed(2)}x (limit ${PROMPT_COST_CRITERION.maxPromptRatio.toFixed(2)}x)` +
      `; cached share ${(cost.baselineCachedShare * 100).toFixed(1)}% -> ${(cost.cachedShare * 100).toFixed(1)}%` +
      ` (drop limit ${(PROMPT_COST_CRITERION.maxCachedDrop * 100).toFixed(0)}pp)` +
      `; bill ${cost.costRatio.toFixed(2)}x (limit ${PROMPT_COST_CRITERION.maxCostRatio.toFixed(2)}x)` +
      (costPassed ? '' : `; ${cost.reasons.join('; ')}`),
  };
  const bars = [accuracy, budget, shapesBar];
  const passed = bars.every((bar) => bar.passed);
  return {
    verdict: passed ? 'confirm' : 'close',
    action: passed ? 'second-confirming-dispatch' : 'close-lever',
    ...baseline,
    deltaPp,
    bars,
    shapes,
    cost,
    problems,
  };
}

/** The verdict as lines a workflow log or a report carries. */
export function preregLines(verdict: PreregVerdict): readonly string[] {
  const lines = [`prereg: ${verdict.verdict} (${verdict.left} -> ${verdict.right})`];
  lines.push(
    `  paired: ${String(verdict.examined)} examined, ${String(verdict.wins)} won, ${String(verdict.losses)} lost,` +
      ` ${signedPp(verdict.deltaPp)}, exact McNemar p = ${verdict.p.toFixed(4)}`,
  );
  for (const bar of verdict.bars) {
    lines.push(`  bar ${bar.bar.padEnd(8)} ${bar.passed ? 'PASS' : 'FAIL'}  ${bar.detail}`);
  }
  for (const problem of verdict.problems) lines.push(`  problem: ${problem}`);
  if (verdict.verdict === 'confirm') {
    lines.push('  next: a second confirming dispatch is required before the product may adopt it; nothing ships on one reading');
  } else if (verdict.verdict === 'close') {
    lines.push(`  next: retire '${verdict.lever}' into closed-levers; the registration forbids a second arm`);
  } else {
    lines.push('  next: the artifact cannot be judged; fix it before reading any bar');
  }
  return lines;
}

/** What the command line was asked to read. */
export interface PreregSettings {
  readonly artifact: string;
  readonly left: string;
  readonly right: string;
  /** The lever name a failed verdict retires; defaults to the working-note registration's. */
  readonly lever: string;
  readonly json: boolean;
}

/** Parse `--artifact`, `--left`, `--right` and `--json` without touching the filesystem. */
export function resolvePreregSettings(argv: readonly string[]): PreregSettings {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const artifact = value('--artifact');
  if (artifact === undefined || artifact === '') {
    throw new Error('prereg: --artifact <path> is required; the verdict reads a paid artifact and computes nothing without one');
  }
  return {
    artifact,
    left: value('--left') ?? PREREG_INCUMBENT,
    right: value('--right') ?? PREREG_CHALLENGER,
    lever: value('--lever') ?? PREREG_LEVER,
    json: argv.includes('--json'),
  };
}

/** The entry point, injectable so tests can drive it with a real temporary artifact. */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = console.log,
): number {
  let settings: PreregSettings;
  try {
    settings = resolvePreregSettings(argv);
  } catch (error) {
    log((error as Error).message);
    return 1;
  }
  const artifact = JSON.parse(readFileSync(settings.artifact, 'utf8')) as PreregArtifact;
  const verdict = judgePrereg(artifact, { left: settings.left, right: settings.right, lever: settings.lever });
  if (settings.json) log(JSON.stringify(verdict, null, 2));
  else for (const line of preregLines(verdict)) log(line);
  return verdict.verdict === 'unreadable' ? 1 : 0;
}

/** The CLI smoke: the verdict shape over an in-code pair, zero calls and no file. */
export function selfTest(): { readonly assertions: number; readonly problems: readonly string[] } {
  const artifact = (passedByLeft: number): PreregArtifact => ({
    split: 'dev',
    model: 'deepseek-chat',
    arms: [
      { arm: PREREG_INCUMBENT, calls: { mean: 1 }, tokens: { prompt: 100, completion: 10, cached: 80 } },
      { arm: PREREG_CHALLENGER, calls: { mean: 1 }, tokens: { prompt: 100, completion: 11, cached: 80 } },
    ],
    cases: [
      ...Array.from({ length: 20 }, (_, id) => ({ arm: PREREG_INCUMBENT, id, passed: id < passedByLeft, reason: id < passedByLeft ? 'match' : 'values' })),
      ...Array.from({ length: 20 }, (_, id) => ({ arm: PREREG_CHALLENGER, id, passed: true, reason: 'match' })),
    ],
  });
  const confirming = judgePrereg(artifact(12));
  const closing = judgePrereg(artifact(20));
  const checks: readonly (readonly [boolean, string])[] = [
    [confirming.verdict === 'confirm', 'a +40pp pair with one call a case must confirm'],
    [closing.verdict === 'close', 'a tie must close the lever'],
  ];
  const problems = checks.filter(([ok]) => !ok).map(([, message]) => message);
  return { assertions: checks.length, problems };
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes('--self-test')) {
    const { assertions, problems } = selfTest();
    for (const problem of problems) console.log(`FAILED ${problem}`);
    console.log(`prereg self-test: ${String(assertions)} assertions${problems.length === 0 ? '' : `, ${String(problems.length)} problems`}`);
    process.exit(problems.length === 0 ? 0 : 1);
  } else {
    process.exit(main());
  }
}
