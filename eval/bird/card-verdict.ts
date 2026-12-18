/**
 * The pre-registered verdict for `card-lines-160`, written as arithmetic.
 *
 * Round 401 registered the arm as *non-inferiority* against the shipped `macsql-prompt`
 * (readings/401/bird-card-160-preregistration-401.json): a 160-line schema card instead of 400,
 * one lever, one call a case. The ceiling approved for the dispatch covered one arm (¥5.36), so
 * the challenger ran alone in `bird-dev` run `50228891544` and is paired by question id against
 * the frozen `macsql-prompt` artifact of run `49462063252` — the same dev split, model and judge.
 * This module states the three registered bars as numbers:
 *
 * - accuracy: two-sided 95% lower bound of the paired difference (160 minus 400) >= -1.0pp,
 *   from the exact discordant counts; no superiority claim from this reading either way;
 * - cost: one call a case, mean prompt <= 1.00x, mean bill-bearing ((prompt - cached) +
 *   completion) < 1.00x, and cached share down at most 0.5pp;
 * - shapes: no non-error shape (values, row-count, column-count, empty) regresses by > 1.0pp.
 *
 * A failure retires the lever into closed-levers with no second dispatch; a pass still requires a
 * second confirming dispatch before `BIRD_SCHEMA_LINES` could move. The artifact names which arm
 * it ran; the baseline must carry the incumbent. Nothing here calls a model. The arithmetic lives
 * in `paired-verdict.ts`, shared with the tail candidate verdicts so the two cannot drift.
 *
 *   pnpm bench:bird:card-verdict --artifact card.json --baseline macsql.json --out verdict.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfEntry } from '../graph/entry.js';
import { PAIRED_SHAPES, judgePaired } from './paired-verdict.js';
import type {
  PairedAction,
  PairedBar,
  PairedShapeReading,
  PairedVerdict,
  PairedVerdictKind,
} from './paired-verdict.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

export const CARD_LEFT = 'macsql-prompt';
export const CARD_RIGHT = 'card-lines-160';
export const CARD_LEVER = 'card-lines-160';

/** The registered thresholds of the card-lines-160 pre-registration, as numbers. */
export const CARD_BARS = {
  /** Lower bound of the two-sided 95% paired difference may not sit below this. */
  minLowerBoundPp: -1.0,
  /** Neither arm may spend more than this many calls a case. */
  maxCallsMean: 1,
  /** Candidate mean prompt tokens may not exceed this multiple of the baseline. */
  maxPromptRatio: 1.0,
  /** The card registration allows no tokenisation slack on top of the prompt ratio. */
  maxPromptSlackTokens: 0,
  /** Candidate mean bill-bearing tokens must stay strictly below this multiple. */
  maxBillBearingRatio: 1.0,
  /** Candidate cached share may not fall by more than this many points. */
  maxCachedShareDropPp: 0.5,
  /** No non-error failure shape may grow by more than this many points of the split. */
  maxShapeRegressionPp: 1.0,
} as const;

export const CARD_SHAPES = PAIRED_SHAPES;

export type CardVerdictKind = PairedVerdictKind;
export type CardAction = PairedAction;
export type CardBar = PairedBar;
export type CardShapeReading = PairedShapeReading;
export type CardVerdict = PairedVerdict;

/** Apply the three registered bars to the challenger and baseline artifacts. */
export function judgeCard(
  artifact: unknown,
  baseline: unknown,
  options: { readonly left?: string; readonly right?: string; readonly lever?: string } = {},
): CardVerdict {
  return judgePaired(artifact, baseline, {
    left: options.left ?? CARD_LEFT,
    right: options.right ?? CARD_RIGHT,
    lever: options.lever ?? CARD_LEVER,
    bars: CARD_BARS,
  });
}

function signedPp(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}pp`;
}

export function describeCard(verdict: CardVerdict): readonly string[] {
  const lines = [
    `card verdict: ${verdict.verdict} (${verdict.left} -> ${verdict.right}; lever ${verdict.lever})`,
    `  paired: ${String(verdict.examined)} examined, ${String(verdict.wins)} won, ${String(verdict.losses)} lost, ` +
      `${String(verdict.both)} both, ${String(verdict.neither)} neither; ${signedPp(verdict.deltaPp)} ` +
      `CI [${verdict.lowerBoundPp.toFixed(2)}, ${verdict.upperBoundPp.toFixed(2)}], exact McNemar p = ${verdict.p.toFixed(4)}`,
  ];
  for (const bar of verdict.bars) {
    lines.push(`  bar ${bar.bar.padEnd(8)} ${bar.passed ? 'PASS' : 'FAIL'}  ${bar.detail}`);
  }
  for (const problem of verdict.problems) lines.push(`  problem: ${problem}`);
  if (verdict.verdict === 'confirm') {
    lines.push('  next: a second confirming dispatch is required before the shipped card width may move');
  } else if (verdict.verdict === 'close') {
    lines.push(`  next: retire '${verdict.lever}' into closed-levers; the registration forbids a second dispatch`);
  } else {
    lines.push('  next: the artifact cannot be judged; fix it before reading any bar');
  }
  return lines;
}

export interface CardOptions {
  readonly artifact: string;
  readonly baseline: string;
  readonly out: string;
  readonly left: string;
  readonly right: string;
  readonly lever: string;
  readonly json: boolean;
}

export function parseArgs(argv: readonly string[]): CardOptions {
  const takesValue = new Set(['--artifact', '--baseline', '--out', '--left', '--right', '--lever']);
  let artifact: string | undefined;
  let baseline: string | undefined;
  let out = resolve(ROOT, 'eval/out/bird-card-verdict.json');
  let left = CARD_LEFT;
  let right = CARD_RIGHT;
  let lever = CARD_LEVER;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === '--json') {
      json = true;
      continue;
    }
    if (!takesValue.has(token)) {
      throw new Error(
        `unrecognized argument ${token}: this harness takes --artifact, --baseline, --out, --left, --right, --lever and --json`,
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--artifact') artifact = value;
    else if (token === '--baseline') baseline = value;
    else if (token === '--out') out = value;
    else if (token === '--left') left = value;
    else if (token === '--right') right = value;
    else lever = value;
    index += 1;
  }
  if (artifact === undefined) throw new Error('--artifact <bird-eval.json> is required');
  if (baseline === undefined) throw new Error('--baseline <macsql-prompt artifact> is required');
  return { artifact, baseline, out, left, right, lever, json };
}

export interface CardMainDeps {
  readonly log?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: CardMainDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const artifact = JSON.parse(readFileSync(options.artifact, 'utf8')) as unknown;
  const baseline = JSON.parse(readFileSync(options.baseline, 'utf8')) as unknown;
  const verdict = judgeCard(artifact, baseline, { left: options.left, right: options.right, lever: options.lever });
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(verdict, null, 2)}\n`);
  for (const line of options.json ? [JSON.stringify(verdict, null, 2)] : describeCard(verdict)) log(line);
  return verdict.verdict === 'unreadable' ? 1 : 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
