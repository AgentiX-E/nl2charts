/**
 * The arithmetic of a pre-registered paired non-inferiority verdict.
 *
 * A dispatched candidate is judged against its frozen incumbent artifact by question id, with
 * three registered bars stated as numbers rather than prose:
 *
 * - accuracy: two-sided 95% lower bound of the paired difference (candidate minus incumbent) at
 *   or above the registered floor, from the exact discordant counts and McNemar test;
 * - cost: one call a case at most, mean prompt ratio at most the registered limit (plus the
 *   candidate's tokenisation slack, if any), mean bill-bearing `(prompt - cached) + completion`
 *   strictly below the registered multiple, and cached share down at most the registered points;
 * - shapes: no non-error failure shape (`values`, `row-count`, `column-count`, `empty`) regresses
 *   by more than the registered points of the split.
 *
 * Both the card-width verdict (`card-verdict.ts`) and the billable-tail verdicts
 * (`tail-verdict.ts`) share this engine so their arithmetic cannot drift apart; each policy file
 * supplies its own arm names, lever and bars. An artifact that cannot be read or is not paired
 * is `unreadable` (action `fix-artifact`) rather than guessed at. Nothing here calls a model.
 */
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { pairedInterval } from './contrast.js';

export const PAIRED_SHAPES = ['values', 'row-count', 'column-count', 'empty'] as const;
export type PairedShape = (typeof PAIRED_SHAPES)[number];

export type PairedVerdictKind = 'confirm' | 'close' | 'unreadable';
export type PairedAction = 'second-confirming-dispatch' | 'close-lever' | 'fix-artifact';

/** The registered thresholds of one non-inferiority verdict, as numbers. */
export interface PairedBars {
  /** Lower bound of the two-sided 95% paired difference may not sit below this. */
  readonly minLowerBoundPp: number;
  /** Neither arm may spend more than this many calls a case. */
  readonly maxCallsMean: number;
  /** Candidate mean prompt tokens may not exceed this multiple of the baseline. */
  readonly maxPromptRatio: number;
  /** Tokens the candidate may add to the mean prompt on top of the ratio (tokenisation slack). */
  readonly maxPromptSlackTokens: number;
  /** Candidate mean bill-bearing tokens must stay strictly below this multiple. */
  readonly maxBillBearingRatio: number;
  /** Candidate cached share may not fall by more than this many points. */
  readonly maxCachedShareDropPp: number;
  /** No non-error failure shape may grow by more than this many points of the split. */
  readonly maxShapeRegressionPp: number;
}

export interface PairedBar {
  readonly bar: 'accuracy' | 'cost' | 'shapes';
  readonly passed: boolean;
  readonly detail: string;
}

export interface PairedShapeReading {
  readonly shape: PairedShape;
  readonly leftCases: number;
  readonly rightCases: number;
  /** Challenger share minus incumbent share, in points of the split; positive is a regression. */
  readonly deltaPp: number;
  readonly regressed: boolean;
}

/** One same-arm reading in a freshness ledger (for example `eval/baseline/bird-freshness.json`). */
export interface FreshnessReading {
  readonly run?: unknown;
  readonly date?: unknown;
  readonly tokens?: { readonly prompt?: unknown; readonly cached?: unknown; readonly completion?: unknown };
}

/** A same-arm freshness ledger: the readings that show whether completion ledgers have drifted. */
export interface FreshnessLedger {
  readonly arm?: unknown;
  readonly model?: unknown;
  readonly served?: unknown;
  readonly readings?: unknown;
}

/**
 * The bars that stop a verdict against a baseline from another window or another endpoint.
 *
 * A model alias can keep its name while the service behind it changes how many completion tokens
 * it spends (BIRD `macsql-prompt` moved 134 -> 229 on unchanged prompt and cached tokens), so a
 * challenger judged against an old baseline can look cheaper or costlier for reasons that are not
 * the lever. The gate refuses such a pair instead of pricing the lever by the endpoint's drift.
 */
export interface PairedFreshnessPolicy {
  /** Largest allowed gap between the two artifacts' `generatedAt` timestamps, in days. */
  readonly maxBaselineAgeDays: number;
  /** Largest completion drift tolerated before a baseline is named stale, in tokens a case. */
  readonly maxCompletionDriftTokens: number;
  /** The same-arm completion ledger; when absent only timestamp and model checks run. */
  readonly ledger?: unknown;
}

/** What the freshness gate measured, echoed on every verdict it judged. */
export interface PairedFreshnessReading {
  readonly windowDays: number;
  /** Absolute day distance between the challenger and baseline timestamps, or null when unreadable. */
  readonly baselineAgeDays: number | null;
  /** Completion drift between the baseline and the newest same-arm ledger row, or null when unchecked. */
  readonly completionDriftTokens: number | null;
}

export interface PairedVerdict {
  readonly verdict: PairedVerdictKind;
  readonly action: PairedAction;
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
  readonly bars: readonly PairedBar[];
  readonly shapes: readonly PairedShapeReading[];
  readonly problems: readonly string[];
  readonly freshness?: PairedFreshnessReading;
}

/** One paired verdict policy: the two arm names, the lever name and its bars. */
export interface PairedPolicy {
  readonly left: string;
  readonly right: string;
  readonly lever: string;
  readonly bars: PairedBars;
  /** Optional baseline-freshness gate; when absent the policy reads only the registered bars. */
  readonly freshness?: PairedFreshnessPolicy;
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
  readonly servedModels?: unknown;
}

interface CardArtifact {
  readonly model?: unknown;
  readonly generatedAt?: unknown;
  readonly provenance?: unknown;
  readonly arms?: unknown;
  readonly cases?: unknown;
}

interface ArmReading {
  readonly passed: Map<string, { readonly passed: boolean; readonly reason: string }>;
  readonly tokens: { readonly prompt: number; readonly cached: number; readonly completion: number };
  readonly callsMean: number;
  readonly model?: string;
  readonly generatedAt?: number;
  readonly run?: string;
  readonly servedModels?: readonly string[];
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

function timestampOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Sorted names of the models an arm row says answered, when it recorded any. */
function servedModelsOf(row: CardArm): readonly string[] | undefined {
  if (!isRecord(row.servedModels)) return undefined;
  const names = Object.keys(row.servedModels).sort();
  return names.length === 0 ? undefined : names;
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
  const provenance = (artifact as CardArtifact).provenance;
  const run = isRecord(provenance) && typeof provenance.run === 'string' ? provenance.run : undefined;
  const model = typeof (artifact as CardArtifact).model === 'string' ? ((artifact as CardArtifact).model as string) : undefined;
  const servedModels = servedModelsOf(row);
  return {
    passed,
    tokens: { prompt: tokens.prompt, cached, completion: tokens.completion },
    callsMean: row.calls.mean,
    ...(model === undefined ? {} : { model }),
    ...(timestampOf((artifact as CardArtifact).generatedAt) === undefined
      ? {}
      : { generatedAt: timestampOf((artifact as CardArtifact).generatedAt) as number }),
    ...(run === undefined ? {} : { run }),
    ...(servedModels === undefined ? {} : { servedModels }),
  };
}

function countShape(reading: ArmReading, ids: readonly string[], shape: string): number {
  return ids.filter((id) => reading.passed.get(id)?.reason === shape).length;
}

function signedPp(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}pp`;
}

interface LedgerRow {
  readonly run: string;
  readonly date?: string;
  readonly at?: number;
  readonly prompt?: number;
  readonly cached?: number;
  readonly completion?: number;
  readonly order: number;
}

/** Parse a same-arm ledger; a malformed ledger is a named problem rather than silently skipped. */
function readLedgerRows(value: unknown): LedgerRow[] | string {
  if (!isRecord(value) || !Array.isArray(value.readings)) {
    return 'freshness-ledger-unreadable: ledger must be an object with a readings array';
  }
  const rows: LedgerRow[] = [];
  const seen = new Set<string>();
  for (const [order, entry] of value.readings.entries()) {
    if (!isRecord(entry) || typeof entry.run !== 'string') {
      return `freshness-ledger-unreadable: readings[${String(order)}] must name a run`;
    }
    if (seen.has(entry.run)) {
      return `freshness-ledger-duplicate-run: ledger names run '${entry.run}' more than once`;
    }
    seen.add(entry.run);
    const tokens = isRecord(entry.tokens) ? entry.tokens : {};
    const at = timestampOf(entry.date);
    rows.push({
      run: entry.run,
      ...(typeof entry.date === 'string' ? { date: entry.date } : {}),
      ...(at === undefined ? {} : { at }),
      ...(finite(tokens.prompt) ? { prompt: tokens.prompt } : {}),
      ...(finite(tokens.cached) ? { cached: tokens.cached } : {}),
      ...(finite(tokens.completion) ? { completion: tokens.completion } : {}),
      order,
    });
  }
  return rows;
}

/**
 * Measure the freshness of one pair and collect every named reason it cannot be judged.
 *
 * The gate exists because a baseline from another window can price a lever by endpoint drift:
 * the shipped `macsql-prompt` kept its 3,694 prompt and 3,511 cached tokens while completion
 * moved 134 -> 229 -> 228, so judging a December candidate against the November artifact
 * charged it about 95 completion tokens a case it did not spend. Timestamps catch the window,
 * the model/served names catch an alias swap, and the optional same-arm ledger catches a
 * completion ledger that drifted while the prompt stayed identical.
 */
function checkFreshness(
  challenger: ArmReading,
  incumbent: ArmReading,
  incumbentArm: string,
  policy: PairedFreshnessPolicy,
): { readonly problems: string[]; readonly reading: PairedFreshnessReading } {
  const problems: string[] = [];
  const dayMs = 86_400_000;
  if (incumbent.generatedAt === undefined) {
    problems.push('baseline artifact has no valid generatedAt timestamp; freshness cannot be established');
  }
  if (challenger.generatedAt === undefined) {
    problems.push('challenger artifact has no valid generatedAt timestamp; freshness cannot be established');
  }
  const ageDays =
    incumbent.generatedAt === undefined || challenger.generatedAt === undefined
      ? null
      : round2(Math.abs(challenger.generatedAt - incumbent.generatedAt) / dayMs);
  if (ageDays !== null && ageDays > policy.maxBaselineAgeDays) {
    problems.push(
      `stale-baseline: baseline is ${ageDays.toFixed(1)} day(s) from the challenger ` +
        `(limit ${String(policy.maxBaselineAgeDays)} day(s)); select a same-window baseline`,
    );
  }
  if (incumbent.model !== undefined && challenger.model !== undefined && incumbent.model !== challenger.model) {
    problems.push(
      `model-mismatch: baseline model '${incumbent.model}' differs from challenger model '${challenger.model}'`,
    );
  }
  if (incumbent.servedModels !== undefined && challenger.servedModels !== undefined) {
    const left = incumbent.servedModels.join(',');
    const right = challenger.servedModels.join(',');
    if (left !== right) {
      problems.push(`served-model-drift: baseline served [${left}] vs challenger served [${right}]`);
    }
  }
  let completionDrift: number | null = null;
  if (policy.ledger !== undefined) {
    const rows = readLedgerRows(policy.ledger);
    if (typeof rows === 'string') {
      problems.push(rows);
    } else {
      const arm = (policy.ledger as FreshnessLedger).arm;
      if (typeof arm !== 'string' || arm === '') {
        problems.push('freshness-ledger-unreadable: ledger must name the arm it tracks');
      } else if (arm !== incumbentArm) {
        problems.push(
          `freshness-ledger-arm-mismatch: ledger tracks '${arm}' but the baseline arm is '${incumbentArm}'`,
        );
      }
      const ledgerModel = (policy.ledger as FreshnessLedger).model;
      const sides = [
        ['baseline', incumbent],
        ['challenger', challenger],
      ] as const;
      if (ledgerModel !== undefined && typeof ledgerModel !== 'string') {
        problems.push('freshness-ledger-unreadable: ledger model must be a string');
      } else if (ledgerModel !== undefined) {
        for (const [label, side] of sides) {
          if (side.model === undefined) {
            problems.push(
              `freshness-ledger-model-unverified: ledger tracks model '${ledgerModel}' ` +
                `but the ${label} artifact names no model`,
            );
          } else if (side.model !== ledgerModel) {
            problems.push(
              `freshness-ledger-model-mismatch: ledger tracks model '${ledgerModel}' ` +
                `but the ${label} model is '${side.model}'`,
            );
          }
        }
      }
      const rawServed = (policy.ledger as FreshnessLedger).served;
      if (rawServed !== undefined) {
        if (!Array.isArray(rawServed) || rawServed.some((name) => typeof name !== 'string')) {
          problems.push('freshness-ledger-unreadable: ledger served must be a list of model names');
        } else if (rawServed.length > 0) {
          const ledgerServed = [...(rawServed as readonly string[])].sort().join(',');
          for (const [label, side] of sides) {
            if (side.servedModels === undefined) {
              problems.push(
                `freshness-ledger-served-unverified: ledger tracks served [${ledgerServed}] ` +
                  `but the ${label} artifact names no served models`,
              );
            } else {
              const sideServed = side.servedModels.join(',');
              if (sideServed !== ledgerServed) {
                problems.push(
                  `freshness-ledger-served-mismatch: ledger tracks served [${ledgerServed}] ` +
                    `but ${label} served [${sideServed}]`,
                );
              }
            }
          }
        }
      }
      if (incumbent.run === undefined) {
        problems.push(
          'freshness-baseline-run-unknown: baseline artifact names no provenance run, ' +
            'so the same-arm ledger cannot be matched',
        );
      } else {
        const own = rows.find((row) => row.run === incumbent.run && row.completion !== undefined);
        if (own !== undefined && own.completion !== incumbent.tokens.completion) {
          problems.push(
            `completion-ledger-mismatch: baseline run ${incumbent.run} records completion ` +
              `${String(incumbent.tokens.completion)} but the freshness ledger records ${String(own.completion)}`,
          );
        }
        const same = rows.filter(
          (row): row is LedgerRow & { readonly completion: number } =>
            row.completion !== undefined &&
            row.prompt === incumbent.tokens.prompt &&
            row.cached === incumbent.tokens.cached,
        );
        if (same.length > 0) {
          const newest = [...same].sort(
            (left, right) => (right.at ?? -Infinity) - (left.at ?? -Infinity) || right.order - left.order,
          )[0] as LedgerRow & { readonly completion: number };
          if (newest.run === incumbent.run) {
            completionDrift = 0;
          } else {
            completionDrift = Math.abs(newest.completion - incumbent.tokens.completion);
            if (completionDrift > policy.maxCompletionDriftTokens) {
              problems.push(
                `stale-completion-baseline: baseline run ${incumbent.run} records completion ` +
                  `${String(incumbent.tokens.completion)} but the newest same-arm reading ` +
                  `(run ${newest.run}, ${newest.date ?? 'undated'}) records ${String(newest.completion)} ` +
                  `(drift ${String(completionDrift)} > ${String(policy.maxCompletionDriftTokens)} tokens); ` +
                  'select a same-window baseline',
              );
            }
          }
        }
      }
    }
  }
  return {
    problems,
    reading: { windowDays: policy.maxBaselineAgeDays, baselineAgeDays: ageDays, completionDriftTokens: completionDrift },
  };
}

/** Apply a policy's three registered bars to the challenger and baseline artifacts. */
export function judgePaired(artifact: unknown, baseline: unknown, policy: PairedPolicy): PairedVerdict {
  const { left, right, lever, bars } = policy;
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

  const freshness = policy.freshness === undefined ? undefined : checkFreshness(challenger, incumbent, left, policy.freshness);
  const freshnessFields = freshness === undefined ? {} : { freshness: freshness.reading };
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
      problems: [
        `the artifacts are not paired: ${String(unpaired.length)} challenger-only and ${String(missing.length)} baseline-only id(s)`,
        ...(freshness?.problems ?? []),
      ],
      ...freshnessFields,
    };
  }
  if (freshness !== undefined && freshness.problems.length > 0) {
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
      problems: freshness.problems,
      ...freshnessFields,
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

  const accuracy: PairedBar = {
    bar: 'accuracy',
    passed: low >= bars.minLowerBoundPp,
    detail:
      `lower bound ${low.toFixed(2)}pp (limit >= ${bars.minLowerBoundPp.toFixed(1)}pp); ` +
      `delta ${signedPp(deltaPp)} (${String(wins)} won, ${String(losses)} lost), ` +
      `CI [${low.toFixed(2)}, ${high.toFixed(2)}], exact McNemar p = ${p.toFixed(4)}`,
  };

  const billBearing = (tokens: ArmReading['tokens']): number => tokens.prompt - tokens.cached + tokens.completion;
  const promptRatio = incumbent.tokens.prompt === 0 ? 0 : challenger.tokens.prompt / incumbent.tokens.prompt;
  const billRatio = billBearing(incumbent.tokens) === 0 ? 0 : billBearing(challenger.tokens) / billBearing(incumbent.tokens);
  const leftShare = incumbent.tokens.prompt === 0 ? 0 : incumbent.tokens.cached / incumbent.tokens.prompt;
  const rightShare = challenger.tokens.prompt === 0 ? 0 : challenger.tokens.cached / challenger.tokens.prompt;
  const cachedShareDropPp = (leftShare - rightShare) * 100;
  const callsPassed = incumbent.callsMean <= bars.maxCallsMean && challenger.callsMean <= bars.maxCallsMean;
  const promptPassed =
    incumbent.tokens.prompt === 0
      ? challenger.tokens.prompt <= bars.maxPromptSlackTokens
      : challenger.tokens.prompt <= incumbent.tokens.prompt * bars.maxPromptRatio + bars.maxPromptSlackTokens;
  const costPassed =
    callsPassed &&
    promptPassed &&
    billRatio < bars.maxBillBearingRatio &&
    cachedShareDropPp <= bars.maxCachedShareDropPp;
  const slackNote = bars.maxPromptSlackTokens > 0 ? ` + ${String(bars.maxPromptSlackTokens)} token` : '';
  const cost: PairedBar = {
    bar: 'cost',
    passed: costPassed,
    detail:
      `calls ${incumbent.callsMean.toFixed(2)} -> ${challenger.callsMean.toFixed(2)} (limit ${String(bars.maxCallsMean)}); ` +
      `prompt ${promptRatio.toFixed(2)}x (limit <= ${bars.maxPromptRatio.toFixed(2)}x${slackNote}); ` +
      `bill-bearing ${String(billBearing(incumbent.tokens))} -> ${String(billBearing(challenger.tokens))} ` +
      `(${billRatio.toFixed(2)}x, limit < ${bars.maxBillBearingRatio.toFixed(2)}x); ` +
      `cached share ${(leftShare * 100).toFixed(1)}% -> ${(rightShare * 100).toFixed(1)}% ` +
      `(drop ${cachedShareDropPp.toFixed(2)}pp, limit <= ${bars.maxCachedShareDropPp.toFixed(1)}pp)`,
  };

  const shapes: PairedShapeReading[] = PAIRED_SHAPES.map((shape) => {
    const leftCases = countShape(incumbent, ids, shape);
    const rightCases = countShape(challenger, ids, shape);
    const delta = ((rightCases - leftCases) / examined) * 100;
    return { shape, leftCases, rightCases, deltaPp: delta, regressed: delta > bars.maxShapeRegressionPp };
  });
  const regressed = shapes.filter((shape) => shape.regressed);
  const shapesBar: PairedBar = {
    bar: 'shapes',
    passed: regressed.length === 0,
    detail:
      `limit +${bars.maxShapeRegressionPp.toFixed(1)}pp each; ` +
      shapes.map((shape) => `${shape.shape} ${signedPp(shape.deltaPp)}`).join(', ') +
      (regressed.length === 0 ? '' : `; regressed: ${regressed.map((shape) => shape.shape).join(', ')}`),
  };

  const allBars = [accuracy, cost, shapesBar];
  const passed = allBars.every((bar) => bar.passed);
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
    bars: allBars,
    shapes,
    problems: [],
    ...freshnessFields,
  };
}
