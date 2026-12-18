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
 * it ran; the baseline must carry the incumbent. Nothing here calls a model.
 *
 *   pnpm bench:bird:card-verdict --artifact card.json --baseline macsql.json --out verdict.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { runIfEntry } from '../graph/entry.js';
import { pairedInterval } from './contrast.js';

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
  /** Candidate mean bill-bearing tokens must stay strictly below this multiple. */
  maxBillBearingRatio: 1.0,
  /** Candidate cached share may not fall by more than this many points. */
  maxCachedShareDropPp: 0.5,
  /** No non-error failure shape may grow by more than this many points of the split. */
  maxShapeRegressionPp: 1.0,
} as const;

export const CARD_SHAPES = ['values', 'row-count', 'column-count', 'empty'] as const;

export type CardVerdictKind = 'confirm' | 'close' | 'unreadable';
export type CardAction = 'second-confirming-dispatch' | 'close-lever' | 'fix-artifact';

export interface CardBar {
  readonly bar: 'accuracy' | 'cost' | 'shapes';
  readonly passed: boolean;
  readonly detail: string;
}

export interface CardShapeReading {
  readonly shape: (typeof CARD_SHAPES)[number];
  readonly leftCases: number;
  readonly rightCases: number;
  /** Challenger share minus incumbent share, in points of the split; positive is a regression. */
  readonly deltaPp: number;
  readonly regressed: boolean;
}

export interface CardVerdict {
  readonly verdict: CardVerdictKind;
  readonly action: CardAction;
  readonly left: string;
  readonly right: string;
  readonly lever: string;
  readonly examined: number;
  readonly wins: number;
  readonly losses: number;
  readonly both: number;
  readonly neither: number;
  readonly deltaPp: number;
  readonly lowerBoundPp: number;
  readonly upperBoundPp: number;
  readonly p: number;
  readonly budget?: {
    readonly leftPrompt: number;
    readonly rightPrompt: number;
    readonly leftBillBearing: number;
    readonly rightBillBearing: number;
    readonly promptRatio: number;
    readonly billBearingRatio: number;
    readonly cachedShareDropPp: number;
  };
  readonly bars: readonly CardBar[];
  readonly shapes: readonly CardShapeReading[];
  readonly problems: readonly string[];
}

interface CardCase {
  readonly arm?: unknown;
  readonly id?: unknown;
  readonly passed?: unknown;
  readonly reason?: unknown;
}

interface CardArm {
  readonly arm?: unknown;
  readonly tokens?: { readonly prompt?: unknown; readonly cached?: unknown; readonly completion?: unknown };
  readonly calls?: { readonly mean?: unknown };
}

interface CardArtifact {
  readonly model?: unknown;
  readonly arms?: unknown;
  readonly cases?: unknown;
}

interface ArmReading {
  readonly passed: Map<string, { readonly passed: boolean; readonly reason: string }>;
  readonly tokens: { readonly prompt: number; readonly cached: number; readonly completion: number };
  readonly callsMean: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Read one arm's cases and token ledger; return the problem that stops the reading instead of guessing. */
function readArm(artifact: unknown, arm: string, label: string): ArmReading | string {
  if (!isRecord(artifact)) return `${label} artifact must be an object`;
  const { arms, cases } = artifact as CardArtifact;
  if (!Array.isArray(arms)) return `${label} artifact has no arms array`;
  if (!Array.isArray(cases)) return `${label} artifact has no cases array`;
  const row = arms.find((entry): entry is CardArm => isRecord(entry) && (entry as CardArm).arm === arm);
  if (row === undefined) return `${label} artifact has no arm row for '${arm}'`;
  const tokens = row.tokens;
  if (!isRecord(tokens)) return `${label} arm '${arm}' carries no tokens`;
  if (!finite(tokens.prompt) || !finite(tokens.completion)) {
    return `${label} arm '${arm}' carries no prompt/completion tokens`;
  }
  const cached = finite(tokens.cached) ? tokens.cached : 0;
  if (!isRecord(row.calls) || !finite(row.calls.mean)) {
    return `${label} arm '${arm}' carries no mean call count`;
  }
  const passed = new Map<string, { readonly passed: boolean; readonly reason: string }>();
  for (const [index, entry] of cases.entries()) {
    if (!isRecord(entry)) return `${label} cases[${index}] must be an object`;
    const item = entry as CardCase;
    if (item.arm !== arm) continue;
    if (typeof item.id !== 'string' && typeof item.id !== 'number') return `${label} cases[${index}].id must be a string or number`;
    const id = String(item.id);
    if (passed.has(id)) return `${label} artifact has duplicate case id '${id}' for arm '${arm}'`;
    if (typeof item.passed !== 'boolean') return `${label} cases[${index}].passed must be a boolean`;
    passed.set(id, { passed: item.passed, reason: typeof item.reason === 'string' ? item.reason : '' });
  }
  if (passed.size === 0) return `${label} artifact holds no case for arm '${arm}'`;
  return {
    passed,
    tokens: { prompt: tokens.prompt, cached, completion: tokens.completion },
    callsMean: row.calls.mean,
  };
}

function countShape(reading: ArmReading, ids: readonly string[], shape: string): number {
  return ids.filter((id) => reading.passed.get(id)?.reason === shape).length;
}

function signedPp(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}pp`;
}

/** Apply the three registered bars to the challenger and baseline artifacts. */
export function judgeCard(
  artifact: unknown,
  baseline: unknown,
  options: { readonly left?: string; readonly right?: string; readonly lever?: string } = {},
): CardVerdict {
  const left = options.left ?? CARD_LEFT;
  const right = options.right ?? CARD_RIGHT;
  const lever = options.lever ?? CARD_LEVER;
  const base = { left, right, lever } as const;
  const challenger = readArm(artifact, right, 'challenger');
  const incumbent = readArm(baseline, left, 'baseline');
  const problems: string[] = [];
  if (typeof challenger === 'string') problems.push(challenger);
  if (typeof incumbent === 'string') problems.push(incumbent);
  if (typeof challenger === 'string' || typeof incumbent === 'string') {
    return {
      verdict: 'unreadable',
      action: 'fix-artifact',
      ...base,
      examined: 0,
      wins: 0,
      losses: 0,
      both: 0,
      neither: 0,
      deltaPp: 0,
      lowerBoundPp: 0,
      upperBoundPp: 0,
      p: 1,
      bars: [],
      shapes: [],
      problems,
    };
  }

  const ids = [...challenger.passed.keys()];
  const unpaired = ids.filter((id) => !incumbent.passed.has(id));
  const missing = [...incumbent.passed.keys()].filter((id) => !challenger.passed.has(id));
  if (unpaired.length > 0 || missing.length > 0) {
    return {
      verdict: 'unreadable',
      action: 'fix-artifact',
      ...base,
      examined: 0,
      wins: 0,
      losses: 0,
      both: 0,
      neither: 0,
      deltaPp: 0,
      lowerBoundPp: 0,
      upperBoundPp: 0,
      p: 1,
      bars: [],
      shapes: [],
      problems: [`the artifacts are not paired: ${String(unpaired.length)} challenger-only and ${String(missing.length)} baseline-only id(s)`],
    };
  }

  let wins = 0;
  let losses = 0;
  let both = 0;
  let neither = 0;
  for (const id of ids) {
    const a = incumbent.passed.get(id)!.passed;
    const b = challenger.passed.get(id)!.passed;
    if (a && b) both += 1;
    else if (b) wins += 1;
    else if (a) losses += 1;
    else neither += 1;
  }
  const examined = ids.length;
  const deltaPp = ((wins - losses) / examined) * 100;
  const p = mcnemarExact(losses, wins);
  const [low, high] = pairedInterval(losses, wins, examined);

  const accuracy: CardBar = {
    bar: 'accuracy',
    passed: low >= CARD_BARS.minLowerBoundPp,
    detail:
      `lower bound ${low.toFixed(2)}pp (limit >= ${CARD_BARS.minLowerBoundPp.toFixed(1)}pp); ` +
      `delta ${signedPp(deltaPp)} (${String(wins)} won, ${String(losses)} lost), ` +
      `CI [${low.toFixed(2)}, ${high.toFixed(2)}], exact McNemar p = ${p.toFixed(4)}`,
  };

  const billBearing = (tokens: ArmReading['tokens']): number => tokens.prompt - tokens.cached + tokens.completion;
  const promptRatio = incumbent.tokens.prompt === 0 ? 0 : challenger.tokens.prompt / incumbent.tokens.prompt;
  const billRatio = billBearing(incumbent.tokens) === 0 ? 0 : billBearing(challenger.tokens) / billBearing(incumbent.tokens);
  const leftShare = incumbent.tokens.prompt === 0 ? 0 : incumbent.tokens.cached / incumbent.tokens.prompt;
  const rightShare = challenger.tokens.prompt === 0 ? 0 : challenger.tokens.cached / challenger.tokens.prompt;
  const cachedShareDropPp = (leftShare - rightShare) * 100;
  const callsPassed = incumbent.callsMean <= CARD_BARS.maxCallsMean && challenger.callsMean <= CARD_BARS.maxCallsMean;
  const costPassed =
    callsPassed &&
    promptRatio <= CARD_BARS.maxPromptRatio &&
    billRatio < CARD_BARS.maxBillBearingRatio &&
    cachedShareDropPp <= CARD_BARS.maxCachedShareDropPp;
  const cost: CardBar = {
    bar: 'cost',
    passed: costPassed,
    detail:
      `calls ${incumbent.callsMean.toFixed(2)} -> ${challenger.callsMean.toFixed(2)} (limit ${String(CARD_BARS.maxCallsMean)}); ` +
      `prompt ${promptRatio.toFixed(2)}x (limit <= ${CARD_BARS.maxPromptRatio.toFixed(2)}x); ` +
      `bill-bearing ${String(billBearing(incumbent.tokens))} -> ${String(billBearing(challenger.tokens))} ` +
      `(${billRatio.toFixed(2)}x, limit < ${CARD_BARS.maxBillBearingRatio.toFixed(2)}x); ` +
      `cached share ${(leftShare * 100).toFixed(1)}% -> ${(rightShare * 100).toFixed(1)}% ` +
      `(drop ${cachedShareDropPp.toFixed(2)}pp, limit <= ${CARD_BARS.maxCachedShareDropPp.toFixed(1)}pp)`,
  };

  const shapes: CardShapeReading[] = CARD_SHAPES.map((shape) => {
    const leftCases = countShape(incumbent, ids, shape);
    const rightCases = countShape(challenger, ids, shape);
    const delta = ((rightCases - leftCases) / examined) * 100;
    return { shape, leftCases, rightCases, deltaPp: delta, regressed: delta > CARD_BARS.maxShapeRegressionPp };
  });
  const regressed = shapes.filter((shape) => shape.regressed);
  const shapesBar: CardBar = {
    bar: 'shapes',
    passed: regressed.length === 0,
    detail:
      `limit +${CARD_BARS.maxShapeRegressionPp.toFixed(1)}pp each; ` +
      shapes.map((shape) => `${shape.shape} ${signedPp(shape.deltaPp)}`).join(', ') +
      (regressed.length === 0 ? '' : `; regressed: ${regressed.map((shape) => shape.shape).join(', ')}`),
  };

  const bars = [accuracy, cost, shapesBar];
  const passed = bars.every((bar) => bar.passed);
  return {
    verdict: passed ? 'confirm' : 'close',
    action: passed ? 'second-confirming-dispatch' : 'close-lever',
    ...base,
    examined,
    wins,
    losses,
    both,
    neither,
    deltaPp: round2(deltaPp),
    lowerBoundPp: round2(low),
    upperBoundPp: round2(high),
    p,
    budget: {
      leftPrompt: incumbent.tokens.prompt,
      rightPrompt: challenger.tokens.prompt,
      leftBillBearing: billBearing(incumbent.tokens),
      rightBillBearing: billBearing(challenger.tokens),
      promptRatio: round2(promptRatio),
      billBearingRatio: round2(billRatio * 100) / 100,
      cachedShareDropPp: round2(cachedShareDropPp),
    },
    bars,
    shapes,
    problems: [],
  };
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
