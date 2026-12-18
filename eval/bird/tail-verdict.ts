/**
 * The pre-registered verdict for the two billable-tail candidates.
 *
 * Round 407 registered `tail-user-lead` (`userLeadOnly`) and `tail-closing-first` (`closingFirst`)
 * as one-lever candidates on the shipped `macsql-prompt`
 * (readings/407/bird-tail-*-preregistration-407.json). Each candidate is judged against a frozen
 * `macsql-prompt` artifact of the same dev split, model and judge, paired by question id, with
 * the bars written as arithmetic in `paired-verdict.ts`:
 *
 * - accuracy: two-sided 95% lower bound of the paired difference (candidate minus shipped) at or
 *   above -1.0pp, from the exact discordant counts and McNemar test;
 * - cost: one call a case, mean prompt <= 1.00x (the closing reorder may add one token of
 *   tokenisation slack; the removing candidate has none), mean bill-bearing
 *   `(prompt - cached) + completion` strictly below 1.00x, cached share down at most 0.5pp;
 * - shapes: no non-error shape (values, row-count, column-count, empty) regresses by > 1.0pp.
 *
 * A failure retires the lever into closed-levers with no second dispatch; a pass still requires a
 * second confirming dispatch before a default could move. Nothing here calls a model.
 *
 *   pnpm bench:bird:tail-verdict --artifact tail.json --baseline macsql.json --right tail-user-lead --out verdict.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfEntry } from '../graph/entry.js';
import { PAIRED_SHAPES, judgePaired } from './paired-verdict.js';
import type { PairedVerdict } from './paired-verdict.js';
import { TAIL_CANDIDATES, tailCandidateOf } from './tail.js';
import type { TailCandidateId } from './tail.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

export const TAIL_VERDICT_LEFT = 'macsql-prompt';

/**
 * The same-arm completion ledger consulted by default: the shipped `macsql-prompt` read three
 * times (134 -> 229 -> 228 completion tokens on unchanged prompt/cached tokens).
 */
export const DEFAULT_FRESHNESS_LEDGER = resolve(ROOT, 'eval/baseline/bird-freshness.json');

/**
 * The freshness gate registered beside the tail bars.
 *
 * Fourteen days keeps a pair inside one dispatch window (the canonical November artifact and a
 * December challenger were 25 days apart); ten completion tokens a case is the tolerance above
 * which a baseline's completion ledger is treated as drifted rather than noisy (the December
 * re-readings differed by one token, the drift was 94).
 */
export const TAIL_FRESHNESS_BARS = {
  maxBaselineAgeDays: 14,
  maxCompletionDriftTokens: 10,
} as const;

/** The registered thresholds shared by both tail candidates, as numbers. */
export const TAIL_VERDICT_BARS = {
  /** Lower bound of the two-sided 95% paired difference may not sit below this. */
  minLowerBoundPp: -1.0,
  /** Neither arm may spend more than this many calls a case. */
  maxCallsMean: 1,
  /** Candidate mean prompt tokens may not exceed this multiple of the baseline. */
  maxPromptRatio: 1.0,
  /** Candidate mean bill-bearing tokens must stay strictly below this multiple. */
  maxBillBearingRatio: 1.0,
  /** Candidate cached share may not fall by more than this many points. */
  maxCachedShareDropPp: 0.5,
  /** No non-error failure shape may grow by more than this many points of the split. */
  maxShapeRegressionPp: 1.0,
} as const;

export const TAIL_VERDICT_SHAPES = PAIRED_SHAPES;

/**
 * Prompt tokens each candidate may add on top of the 1.00x ratio.
 *
 * `tail-closing-first` reorders the closing instruction without changing its characters, so the
 * registered bar allows one token of tokenisation slack; `tail-user-lead` removes text and has
 * none. The table is keyed by the candidate registry so a new arm cannot omit its slack silently.
 */
export const TAIL_PROMPT_SLACK_TOKENS: Readonly<Record<TailCandidateId, number>> = {
  'tail-user-lead': 0,
  'tail-closing-first': 1,
};

/** Prompt slack tokens for a candidate arm; an unregistered name has none. */
export function promptSlackTokens(right: string): number {
  const spec = tailCandidateOf(right);
  return spec === undefined ? 0 : TAIL_PROMPT_SLACK_TOKENS[spec.arm];
}

export type TailVerdict = PairedVerdict & {
  /** Prompt tokens above the 1.00x ratio this candidate's registration allows. */
  readonly promptSlackTokens: number;
};

export interface TailJudgeOptions {
  /** The pre-registered candidate arm to judge. */
  readonly right: string;
  readonly left?: string;
  readonly lever?: string;
  /** Same-arm completion ledger; `null` skips the ledger check, omitted means no ledger passed. */
  readonly freshnessLedger?: unknown;
}

/** Apply the registered tail bars to the challenger and baseline artifacts. */
export function judgeTail(
  artifact: unknown,
  baseline: unknown,
  options: TailJudgeOptions,
): TailVerdict {
  const spec = tailCandidateOf(options.right);
  if (spec === undefined) {
    throw new Error(
      `tail verdict: '${options.right}' is not a registered tail candidate (${TAIL_CANDIDATES.join(', ')})`,
    );
  }
  const slack = TAIL_PROMPT_SLACK_TOKENS[spec.arm];
  const verdict = judgePaired(artifact, baseline, {
    left: options.left ?? spec.parent,
    right: options.right,
    lever: options.lever ?? spec.lever,
    bars: { ...TAIL_VERDICT_BARS, maxPromptSlackTokens: slack },
    freshness: {
      ...TAIL_FRESHNESS_BARS,
      ...(options.freshnessLedger === undefined ? {} : { ledger: options.freshnessLedger }),
    },
  });
  return { ...verdict, promptSlackTokens: slack };
}

function signedPp(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}pp`;
}

export function describeTailVerdict(verdict: TailVerdict): readonly string[] {
  const lines = [
    `tail verdict: ${verdict.verdict} (${verdict.left} -> ${verdict.right}; lever ${verdict.lever})`,
    `  paired: ${String(verdict.examined)} examined, ${String(verdict.wins)} won, ${String(verdict.losses)} lost, ` +
      `${String(verdict.both)} both, ${String(verdict.neither)} neither; ${signedPp(verdict.deltaPp)} ` +
      `CI [${verdict.lowerBoundPp.toFixed(2)}, ${verdict.upperBoundPp.toFixed(2)}], exact McNemar p = ${verdict.p.toFixed(4)}`,
  ];
  for (const bar of verdict.bars) {
    lines.push(`  bar ${bar.bar.padEnd(8)} ${bar.passed ? 'PASS' : 'FAIL'}  ${bar.detail}`);
  }
  if (verdict.freshness !== undefined) {
    const age = verdict.freshness.baselineAgeDays === null ? 'unknown' : `${verdict.freshness.baselineAgeDays.toFixed(1)} day(s)`;
    const drift = verdict.freshness.completionDriftTokens === null ? 'not checked' : `${String(verdict.freshness.completionDriftTokens)} token(s)`;
    lines.push(
      `  freshness: baseline age ${age} (window ${String(verdict.freshness.windowDays)} day(s)), completion drift ${drift}`,
    );
  }
  for (const problem of verdict.problems) lines.push(`  problem: ${problem}`);
  if (verdict.verdict === 'confirm') {
    lines.push(`  next: a second confirming dispatch is required before '${verdict.right}' may move a default`);
  } else if (verdict.verdict === 'close') {
    lines.push(`  next: retire '${verdict.lever}' into closed-levers; the registration forbids a second dispatch`);
  } else {
    lines.push('  next: the artifact cannot be judged; fix it before reading any bar');
  }
  return lines;
}

export interface TailVerdictOptions {
  readonly artifact: string;
  readonly baseline: string;
  readonly out: string;
  readonly left: string;
  readonly right: string;
  readonly lever: string;
  readonly freshness: string;
  readonly json: boolean;
}

export function parseTailVerdictArgs(argv: readonly string[]): TailVerdictOptions {
  const takesValue = new Set(['--artifact', '--baseline', '--out', '--left', '--right', '--lever', '--freshness']);
  let artifact: string | undefined;
  let baseline: string | undefined;
  let out = resolve(ROOT, 'eval/out/bird-tail-verdict.json');
  let left: string | undefined;
  let right: string | undefined;
  let lever: string | undefined;
  let freshness = DEFAULT_FRESHNESS_LEDGER;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === '--json') {
      json = true;
      continue;
    }
    if (!takesValue.has(token)) {
      throw new Error(
        `unrecognized argument ${token}: this harness takes --artifact, --baseline, --right, --left, --out, --lever, --freshness and --json`,
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--artifact') artifact = value;
    else if (token === '--baseline') baseline = value;
    else if (token === '--out') out = value;
    else if (token === '--left') left = value;
    else if (token === '--right') right = value;
    else if (token === '--freshness') freshness = value;
    else lever = value;
    index += 1;
  }
  if (artifact === undefined) throw new Error('--artifact <bird-eval.json> is required');
  if (baseline === undefined) throw new Error('--baseline <macsql-prompt artifact> is required');
  if (right === undefined) throw new Error(`--right <${TAIL_CANDIDATES.join('|')}> is required`);
  const spec = tailCandidateOf(right);
  if (spec === undefined) {
    throw new Error(
      `--right '${right}' is not a registered tail candidate (${TAIL_CANDIDATES.join(', ')})`,
    );
  }
  return {
    artifact,
    baseline,
    out,
    left: left ?? spec.parent,
    right,
    lever: lever ?? spec.lever,
    freshness,
    json,
  };
}

export interface TailVerdictMainDeps {
  readonly log?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: TailVerdictMainDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseTailVerdictArgs(argv);
  const artifact = JSON.parse(readFileSync(options.artifact, 'utf8')) as unknown;
  const baseline = JSON.parse(readFileSync(options.baseline, 'utf8')) as unknown;
  const ledger = JSON.parse(readFileSync(options.freshness, 'utf8')) as unknown;
  const verdict = judgeTail(artifact, baseline, {
    right: options.right,
    left: options.left,
    lever: options.lever,
    freshnessLedger: ledger,
  });
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(verdict, null, 2)}\n`);
  for (const line of options.json ? [JSON.stringify(verdict, null, 2)] : describeTailVerdict(verdict)) log(line);
  return verdict.verdict === 'unreadable' ? 1 : 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
