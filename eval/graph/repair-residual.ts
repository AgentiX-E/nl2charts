/**
 * Zero-call residual re-bucketing of the round-477 single-turn repair arm and the second-round
 * ceiling it supports.
 *
 * Round 477 fixed 92 of the 331 post-clause CypherBench failures (2,109/2,348 = 89.82%) with one
 * database-grounded repair call per failure, leaving 239 residual failures. Before paying for a
 * second repair turn, this tool reads the seven recorded shard reports and answers three questions
 * without a model call:
 *
 * 1. How do the 239 residual failures split by the round-1 outcome (`wrong`, `engine-error`,
 *    `unrepairable`, `no-query`, `provider-error`) and by what the model was shown as feedback
 *    (rows, no rows, engine refusal)?
 * 2. What is the upper bound of a second round that re-asks only the actionable residual failures
 *    and never re-asks a question round 1 already fixed?
 * 3. What fix rate would a second round need to clear a +delta bar, and how many fixes would the
 *    observed round-1 rate project?
 *
 * The projection reuses the measured round-1 fix rate (per question, not per bucket) and the
 * measured round-1 token averages for its cost line; it is an expectation, not a guarantee, and
 * the residual population is harder than the full failure population — which is why the report
 * also prints the half-rate projection and the required rate beside it.
 *
 *   pnpm tsx eval/graph/repair-residual.ts --shards a.json,b.json --out report.json
 */
import { defaultLlmModel } from '../providers.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { billOf } from '../price.js';
import { runIfEntry } from './entry.js';
import { FULL_BASELINE, FULL_TOTAL } from './repair-arm.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-repair-residual-ceiling';
export const DEFAULT_MODEL = defaultLlmModel();
export const DEFAULT_MIN_DELTA_PP = 1.0;
export const SAFETY_MULTIPLE = 1.5;

export type FeedbackKind = 'engine-refused' | 'no-rows' | 'rows' | 'other';

export class ResidualError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResidualError';
  }
}

export interface ResidualCase {
  readonly qid: string;
  readonly outcome: string;
  readonly fixed: boolean;
  readonly reason: string;
  readonly feedbackKind: FeedbackKind;
}

export interface ResidualShard {
  readonly graph: string;
  readonly stage: string;
  readonly selected: number;
  readonly fixed: number;
  readonly tokens: { readonly promptTokens: number; readonly completionTokens: number; readonly cachedPromptTokens: number };
  readonly cases: readonly ResidualCase[];
}

export interface ResidualOptions {
  readonly total?: number;
  readonly baselinePassed?: number;
  readonly model?: string;
  readonly minDeltaPp?: number;
}

export interface ResidualBucket {
  readonly feedbackKind: FeedbackKind;
  readonly selected: number;
  readonly fixed: number;
  readonly fixRate: number;
  readonly residual: number;
  readonly residualByReason: Readonly<Record<string, number>>;
}

export interface ResidualCeiling {
  readonly actionableResidual: number;
  readonly upperBoundFixes: number;
  readonly upperBoundAccuracyPercent: number;
  readonly firstRoundFixRate: number;
  readonly expectedFixesAtFirstRoundRate: number;
  readonly expectedAccuracyPercent: number;
  readonly halfRateFixes: number;
  readonly halfRateAccuracyPercent: number;
  readonly requiredFixes: number;
  readonly requiredFixRate: number;
  readonly verdict: 'measure' | 'close';
}

export interface ResidualReport {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly generatedBy: string;
  readonly model: string;
  readonly stage: string;
  readonly denominator: number;
  readonly baselinePassed: number;
  readonly selected: number;
  readonly fixed: number;
  readonly residual: number;
  readonly accuracyPercent: number;
  readonly buckets: readonly ResidualBucket[];
  readonly residualByReason: Readonly<Record<string, number>>;
  readonly perGraph: Readonly<Record<string, { readonly selected: number; readonly fixed: number; readonly residual: number; readonly actionableResidual: number }>>;
  readonly costProjection: {
    readonly promptTokensPerQuestion: number;
    readonly cachedPromptTokensPerQuestion: number;
    readonly completionTokensPerQuestion: number;
    readonly projectedCny: number | null;
    readonly safetyCny: number | null;
  };
  readonly ceiling: ResidualCeiling;
}

/** What the model was shown as feedback on the failed statement. */
export function classifyFeedback(feedback: string): FeedbackKind {
  if (feedback.startsWith('The engine refused the statement:')) return 'engine-refused';
  if (feedback.includes('returned no rows')) return 'no-rows';
  if (/returned \d+ row\(s\)/.test(feedback)) return 'rows';
  return 'other';
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function tokenField(record: Record<string, unknown>, key: string, path: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ResidualError(`${path}: tokens.${key} must be a non-negative number`);
  }
  return value;
}

/** Load and validate one round-1 shard report. */
export function loadResidualShard(path: string): ResidualShard {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new ResidualError(`${path}: not JSON: ${(error as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ResidualError(`${path}: expected an object`);
  }
  const record = raw as Record<string, unknown>;
  if (typeof record['graph'] !== 'string' || typeof record['stage'] !== 'string') {
    throw new ResidualError(`${path}: graph and stage must be strings`);
  }
  const tokens = record['tokens'];
  if (typeof tokens !== 'object' || tokens === null || Array.isArray(tokens)) {
    throw new ResidualError(`${path}: tokens must be an object`);
  }
  const cases = record['cases'];
  if (!Array.isArray(cases)) throw new ResidualError(`${path}: cases must be a list`);
  const parsed: ResidualCase[] = cases.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ResidualError(`${path}: cases[${String(index)}] is not an object`);
    }
    const item = entry as Record<string, unknown>;
    if (typeof item['qid'] !== 'string' || typeof item['outcome'] !== 'string' || typeof item['reason'] !== 'string') {
      throw new ResidualError(`${path}: cases[${String(index)}] needs qid, outcome and reason strings`);
    }
    if (typeof item['feedback'] !== 'string' || typeof item['fixed'] !== 'boolean') {
      throw new ResidualError(`${path}: cases[${String(index)}] needs a feedback string and a fixed boolean`);
    }
    return {
      qid: item['qid'],
      outcome: item['outcome'],
      fixed: item['fixed'],
      reason: item['reason'],
      feedbackKind: classifyFeedback(item['feedback']),
    };
  });
  return {
    graph: record['graph'],
    stage: record['stage'],
    selected: parsed.length,
    fixed: parsed.filter((item) => item.fixed).length,
    tokens: {
      promptTokens: tokenField(tokens as Record<string, unknown>, 'promptTokens', path),
      completionTokens: tokenField(tokens as Record<string, unknown>, 'completionTokens', path),
      cachedPromptTokens: tokenField(tokens as Record<string, unknown>, 'cachedPromptTokens', path),
    },
    cases: parsed,
  };
}

/** A residual failure a second round can ask again: everything except an unrepairable entry. */
function isActionable(item: ResidualCase): boolean {
  return !item.fixed && item.reason !== 'unrepairable';
}

function countByReasons(cases: readonly ResidualCase[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of cases) counts[item.reason] = (counts[item.reason] ?? 0) + 1;
  return counts;
}

const FEEDBACK_KINDS: readonly FeedbackKind[] = ['rows', 'no-rows', 'engine-refused', 'other'];

/** Bucket the recorded round-1 shards and project the second-round ceiling. Zero model calls. */
export function buildResidualReport(shards: readonly ResidualShard[], options: ResidualOptions = {}): ResidualReport {
  const first = shards[0];
  if (first === undefined) throw new ResidualError('at least one shard report is required');
  const total = options.total ?? FULL_TOTAL;
  const baselinePassed = options.baselinePassed ?? FULL_BASELINE;
  const model = options.model ?? DEFAULT_MODEL;
  const minDeltaPp = options.minDeltaPp ?? DEFAULT_MIN_DELTA_PP;
  const cases = shards.flatMap((shard) => shard.cases);
  const selected = cases.length;
  const fixed = cases.filter((item) => item.fixed).length;
  const residualCases = cases.filter((item) => !item.fixed);
  const residual = residualCases.length;
  const actionableCases = cases.filter(isActionable);
  const actionableResidual = actionableCases.length;

  const buckets: ResidualBucket[] = [];
  for (const feedbackKind of FEEDBACK_KINDS) {
    const inBucket = cases.filter((item) => item.feedbackKind === feedbackKind);
    if (inBucket.length === 0) continue;
    const bucketFixed = inBucket.filter((item) => item.fixed).length;
    buckets.push({
      feedbackKind,
      selected: inBucket.length,
      fixed: bucketFixed,
      fixRate: roundFour(bucketFixed / inBucket.length),
      residual: inBucket.length - bucketFixed,
      residualByReason: countByReasons(inBucket.filter((item) => !item.fixed)),
    });
  }

  const perGraph: Record<string, { selected: number; fixed: number; residual: number; actionableResidual: number }> = {};
  for (const shard of shards) {
    perGraph[shard.graph] = {
      selected: shard.cases.length,
      fixed: shard.cases.filter((item) => item.fixed).length,
      residual: shard.cases.filter((item) => !item.fixed).length,
      actionableResidual: shard.cases.filter(isActionable).length,
    };
  }

  const promptTokens = shards.reduce((sum, shard) => sum + shard.tokens.promptTokens, 0);
  const completionTokens = shards.reduce((sum, shard) => sum + shard.tokens.completionTokens, 0);
  const cachedPromptTokens = shards.reduce((sum, shard) => sum + shard.tokens.cachedPromptTokens, 0);
  const projectedPrompt = Math.round((promptTokens / selected) * actionableResidual);
  const projectedCached = Math.round((cachedPromptTokens / selected) * actionableResidual);
  const projectedCompletion = Math.round((completionTokens / selected) * actionableResidual);
  const projectedCny = billOf(model, {
    promptTokens: projectedPrompt,
    cachedPromptTokens: projectedCached,
    completionTokens: projectedCompletion,
  });

  const firstRoundFixRate = fixed / selected;
  const expectedFixes = Math.round(actionableResidual * firstRoundFixRate);
  const halfRateFixes = Math.round(actionableResidual * firstRoundFixRate * 0.5);
  const requiredFixes = Math.ceil((total * minDeltaPp) / 100);
  const accuracyPercent = roundFour(((baselinePassed + fixed) / total) * 100);
  const expectedAccuracy = roundFour(((baselinePassed + fixed + expectedFixes) / total) * 100);
  const halfRateAccuracy = roundFour(((baselinePassed + fixed + halfRateFixes) / total) * 100);
  const upperBoundAccuracy = roundFour(((baselinePassed + fixed + actionableResidual) / total) * 100);

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    generatedBy: 'eval/graph/repair-residual.ts',
    model,
    // The caller (`runCli`) refuses a mixed-stage input before this point; the shard list is
    // non-empty, so the first shard names the stage.
    stage: first.stage,
    denominator: total,
    baselinePassed,
    selected,
    fixed,
    residual,
    accuracyPercent,
    buckets,
    residualByReason: countByReasons(residualCases),
    perGraph,
    costProjection: {
      promptTokensPerQuestion: roundFour(promptTokens / selected),
      cachedPromptTokensPerQuestion: roundFour(cachedPromptTokens / selected),
      completionTokensPerQuestion: roundFour(completionTokens / selected),
      projectedCny: projectedCny === undefined ? null : roundFour(projectedCny),
      safetyCny: projectedCny === undefined ? null : roundFour(projectedCny * SAFETY_MULTIPLE),
    },
    ceiling: {
      actionableResidual,
      upperBoundFixes: actionableResidual,
      upperBoundAccuracyPercent: upperBoundAccuracy,
      firstRoundFixRate: roundFour(firstRoundFixRate),
      expectedFixesAtFirstRoundRate: expectedFixes,
      expectedAccuracyPercent: expectedAccuracy,
      halfRateFixes,
      halfRateAccuracyPercent: halfRateAccuracy,
      requiredFixes,
      requiredFixRate: actionableResidual === 0 ? 0 : roundFour(requiredFixes / actionableResidual),
      verdict: expectedFixes >= requiredFixes ? 'measure' : 'close',
    },
  };
}

export interface ResidualArgs {
  readonly shards: readonly string[];
  readonly out: string;
  readonly total?: number;
  readonly baseline?: number;
}

/** Parse the command line: `--shards a,b,c` and `--out <path>`, plus optional `--total` / `--baseline`. */
export function parseArgs(argv: readonly string[]): ResidualArgs {
  const known = new Set(['--shards', '--out', '--total', '--baseline']);
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!known.has(token)) throw new ResidualError(`unknown option ${token}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new ResidualError(`${token} needs a value`);
    values.set(token, value);
    index += 1;
  }
  const shardsText = values.get('--shards');
  const out = values.get('--out');
  if (shardsText === undefined) throw new ResidualError('--shards is required (comma-separated shard report paths)');
  if (out === undefined) throw new ResidualError('--out is required');
  const shards = shardsText.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  if (shards.length === 0) throw new ResidualError('--shards names no report');
  const number = (flag: string): number | undefined => {
    const text = values.get(flag);
    if (text === undefined) return undefined;
    const parsed = Number(text);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new ResidualError(`${flag} needs a positive integer; got "${text}"`);
    return parsed;
  };
  const total = number('--total');
  const baseline = number('--baseline');
  return {
    shards,
    out,
    ...(total === undefined ? {} : { total }),
    ...(baseline === undefined ? {} : { baseline }),
  };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface ResidualCliDeps {
  readonly log?: (line: string) => void;
}

/** Run the residual analysis and write the report; returns the process exit code. */
export function runCli(argv: readonly string[], deps: ResidualCliDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  const shards = args.shards.map((path) => loadResidualShard(path));
  const stages = new Set(shards.map((shard) => shard.stage));
  if (stages.size !== 1) throw new ResidualError(`shards mix stages: ${[...stages].sort().join(', ')}`);
  const report = buildResidualReport(shards, {
    ...(args.total === undefined ? {} : { total: args.total }),
    ...(args.baseline === undefined ? {} : { baselinePassed: args.baseline }),
  });
  writeReport(args.out, report);
  const ceiling = report.ceiling;
  log(
    `residual: ${String(report.residual)} of ${String(report.selected)} selected (fixed ${String(report.fixed)}, ${report.accuracyPercent.toFixed(2)}%); actionable ${String(ceiling.actionableResidual)}; ` +
      `expected fixes at round-1 rate ${String(ceiling.expectedFixesAtFirstRoundRate)} (half rate ${String(ceiling.halfRateFixes)}); required for +${DEFAULT_MIN_DELTA_PP.toFixed(1)}pp ${String(ceiling.requiredFixes)}; verdict ${ceiling.verdict}`,
  );
  return 0;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: ResidualCliDeps = {}): number {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
