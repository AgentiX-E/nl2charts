/**
 * The freshness audit: same-arm dispatches, their displacement, and the price they actually bear.
 *
 * `bench:bird:drift` compares two artifacts case by case. This instrument compares the arm with
 * itself across runs without a model call, and it exists because three records disagreed about one
 * dispatch:
 *
 * 1. The shipment ledger recorded `tokensPerCase` 134 for `macsql-prompt` and 587 for its
 *    predecessor. Both numbers are the **first case's** cache-miss tokens of run `44991167518`
 *    (case id 0: 4,609 - 4,475 = 134 and 4,683 - 4,096 = 587), while the arm means are 183 and 589
 *    cache-miss tokens, or 317 and 736 with the reply counted. The ledger was one question, not
 *    1,532.
 * 2. The benchmark table printed the same first-case row and concluded the single source cost 40%
 *    of the pool. On the artifact's own arm means the list-price bill is CNY 0.001578 against
 *    CNY 0.002456, 64% of the bill, and the gate's bill-bearing token ratio is 317/736 = 0.43x.
 * 3. The spend ledger still projected from run `45866761911`, whose completion was 138 tokens a
 *    case, while the current endpoint answers 228 at byte-identical prompt tokens. The guard
 *    projected CNY 7.46 for a 3,068-call dispatch that the fresh basis prices at CNY 10.72.
 *
 * None of the three moves the shipped recipe. Each is a record of what the shipped reading cost
 * and which prompt it was taken on, and each is checked here against the artifact summaries so a
 * fourth hand-typed copy cannot drift out of agreement unnoticed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { billOf, formatYuan } from '../price.js';
import type { ShipmentRecord } from '@agentix-e/nl2charts-ai';

export const FRESHNESS_LEDGER_PATH = 'eval/baseline/bird-freshness.json';
const BASELINE_PATH = 'eval/baseline/bird.json';
const SHIPMENT_PATH = 'eval/bird/shipment.json';
const SPEND_LEDGER_PATH = 'eval/spend/per-case.json';

/** Calls a two-arm dev dispatch spends: 1,534 rows a side as the workflow counts them. */
export const DISPATCH_CALLS = 3068;

export interface TokenSummary {
  readonly prompt: number;
  readonly cached: number;
  readonly completion: number;
}

export interface FreshnessReading {
  readonly run: string;
  readonly date: string;
  readonly correct: number;
  readonly total: number;
  readonly tokens: TokenSummary;
}

export interface FreshnessPredecessor {
  readonly arm: string;
  readonly correct: number;
  readonly total: number;
  readonly tokens: TokenSummary;
}

export interface FreshnessLedger {
  readonly note?: string;
  readonly split: string;
  readonly arm: string;
  readonly model: string;
  readonly served: readonly string[];
  readonly canonicalRun: string;
  readonly predecessor?: FreshnessPredecessor;
  readonly readings: readonly FreshnessReading[];
}

/** The part of the BIRD baseline this audit reads: the shipped arm's floor and its tolerance. */
export interface FreshnessBaseline {
  readonly floors?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly scoredBySplit?: Readonly<Record<string, number>>;
  readonly tolerancePp?: number;
  readonly toleranceAtN?: number;
}

/** One row of the spend ledger, as much of it as the audit compares. */
export interface SpendBasisRow {
  readonly prompt: number;
  readonly completion: number;
  readonly cached: number;
  readonly run?: string;
  readonly arm?: string;
  readonly served?: readonly string[];
}

export interface FreshnessRow {
  readonly run: string;
  readonly date: string;
  readonly correct: number;
  readonly total: number;
  readonly accuracyPct: number;
  /** Reading minus canonical, in percentage points. */
  readonly deltaPp: number;
  /** The gate's failure threshold for a reading of this size: floor - scaled tolerance. */
  readonly thresholdPp: number;
  /** Reading minus threshold; negative is a failure. */
  readonly headroomPp: number;
  readonly withinGate: boolean;
  /** Cache-miss prompt tokens plus completion tokens, the quantity the shipment ledger prices. */
  readonly billTokens: number;
  readonly billYuan: number;
}

export interface FreshnessAudit {
  readonly rows: readonly FreshnessRow[];
  readonly canonical: FreshnessReading | undefined;
  readonly latest: FreshnessReading | undefined;
  readonly tolerancePp: number;
  readonly floorPp: number;
  readonly promptTokensStable: boolean;
  readonly spend?: {
    readonly basisRun: string;
    readonly perCaseYuan: number;
    readonly dispatchYuan: number;
  };
  readonly problems: readonly string[];
}

export interface FreshnessInputs {
  readonly baseline: FreshnessBaseline;
  readonly shipment: readonly ShipmentRecord[];
  readonly spendRows?: Readonly<Record<string, SpendBasisRow>>;
}

/** Cache-miss prompt tokens plus the reply: the quantity `ArmEvidence.tokensPerCase` carries. */
export function billTokens(tokens: TokenSummary): number {
  if (tokens.cached > tokens.prompt) {
    throw new Error(`cached ${String(tokens.cached)} exceeds prompt ${String(tokens.prompt)}`);
  }
  return tokens.prompt - tokens.cached + tokens.completion;
}

/** Cache-miss prompt tokens alone, the column the baseline tables print as the miss side. */
export function missTokens(tokens: TokenSummary): number {
  if (tokens.cached > tokens.prompt) {
    throw new Error(`cached ${String(tokens.cached)} exceeds prompt ${String(tokens.prompt)}`);
  }
  return tokens.prompt - tokens.cached;
}

/**
 * The gate's tolerance at a sample size: the 4pp measured at n=239 re-expressed for the
 * comparison between a floor taken on `floorN` questions and a run on `n`, with the harmonic mean.
 */
export function toleranceAt(baseline: FreshnessBaseline, floorN: number, n: number): number {
  const tolerancePp = baseline.tolerancePp ?? 4;
  const toleranceAtN = baseline.toleranceAtN ?? 239;
  if (!(floorN > 0) || !(n > 0)) return Number.NaN;
  const harmonic = 2 / (1 / floorN + 1 / n);
  return tolerancePp * Math.sqrt(toleranceAtN / harmonic);
}

/**
 * Read the ledger, the baseline, the shipment record and the spend row into one verdict.
 *
 * Every failure is a named problem rather than a silent zero: a reading outside the gate's
 * tolerance, a ledger token count that is not the canonical arm's, a prompt that changed between
 * runs, and a spend basis older than the latest reading.
 */
export function auditFreshness(ledger: FreshnessLedger, inputs: FreshnessInputs): FreshnessAudit {
  const { baseline, shipment, spendRows } = inputs;
  const problems: string[] = [];
  const floorSample = baseline.scoredBySplit?.[ledger.split];
  const floor = baseline.floors?.[ledger.split]?.[ledger.arm];
  if (floor === undefined) {
    problems.push(`the baseline has no floor for '${ledger.arm}' on '${ledger.split}'`);
  }
  if (floorSample === undefined || !(floorSample > 0)) {
    problems.push(`the baseline names no scored sample for '${ledger.split}'`);
  }
  const readings = ledger.readings;
  if (readings.length === 0) problems.push('the freshness ledger carries no readings');
  const seenRuns = new Set<string>();
  for (const reading of readings) {
    if (seenRuns.has(reading.run)) problems.push(`the freshness ledger names run ${reading.run} more than once`);
    seenRuns.add(reading.run);
  }
  const canonical = readings.find((reading) => reading.run === ledger.canonicalRun);
  if (canonical === undefined && readings.length > 0) {
    problems.push(`the freshness ledger names canonical run ${ledger.canonicalRun}, which it does not carry`);
  }
  if (canonical === undefined) {
    return {
      rows: [],
      canonical: undefined,
      latest: undefined,
      tolerancePp: Number.NaN,
      floorPp: floor ?? Number.NaN,
      promptTokensStable: false,
      problems,
    };
  }

  const canonicalAccuracy = canonical.total > 0 ? (canonical.correct / canonical.total) * 100 : Number.NaN;
  let changed: FreshnessReading | undefined;
  for (const reading of readings) {
    const differs =
      reading.tokens.prompt !== canonical.tokens.prompt || reading.tokens.cached !== canonical.tokens.cached;
    if (differs && changed === undefined) changed = reading;
  }
  const promptTokensStable = changed === undefined;
  if (changed !== undefined) {
    problems.push(
      `run ${changed.run} sent ${String(changed.tokens.prompt)} prompt tokens against the canonical ` +
        `${String(canonical.tokens.prompt)}; the same-arm comparison is no longer byte-identical`,
    );
  }

  const tolerancePp = floorSample === undefined ? Number.NaN : toleranceAt(baseline, floorSample, canonical.total);
  const rows: FreshnessRow[] = [];
  for (const reading of readings) {
    if (!(reading.total > 0)) {
      problems.push(`run ${reading.run} scored no questions (total ${String(reading.total)})`);
      continue;
    }
    const accuracyPct = (reading.correct / reading.total) * 100;
    const readingTolerance =
      floorSample === undefined ? Number.NaN : toleranceAt(baseline, floorSample, reading.total);
    const thresholdPp = floor === undefined ? Number.NaN : floor - readingTolerance;
    const headroomPp = accuracyPct - thresholdPp;
    const withinGate = Number.isFinite(headroomPp) && headroomPp >= 0;
    let tokens = Number.NaN;
    let yuan = Number.NaN;
    try {
      tokens = billTokens(reading.tokens);
      const priced = billOf(ledger.model, {
        promptTokens: reading.tokens.prompt,
        completionTokens: reading.tokens.completion,
        cachedPromptTokens: reading.tokens.cached,
      });
      yuan = priced ?? Number.NaN;
    } catch (error) {
      problems.push(`run ${reading.run}: ${(error as Error).message}`);
    }
    if (floor !== undefined && !withinGate) {
      problems.push(
        `run ${reading.run} reads ${accuracyPct.toFixed(2)}%, ${(-headroomPp).toFixed(2)}pp below the ` +
          `${thresholdPp.toFixed(2)}% gate threshold (floor ${floor}% minus ${readingTolerance.toFixed(2)}pp)`,
      );
    }
    rows.push({
      run: reading.run,
      date: reading.date,
      correct: reading.correct,
      total: reading.total,
      accuracyPct,
      deltaPp: accuracyPct - canonicalAccuracy,
      thresholdPp,
      headroomPp,
      withinGate,
      billTokens: tokens,
      billYuan: yuan,
    });
  }

  // The shipment ledger carries one decision per promotion. The canonical run's row has to state
  // the arm means this artifact actually reports, not one case of it.
  const challengerTokens = ((): number | undefined => {
    try {
      return billTokens(canonical.tokens);
    } catch {
      return undefined;
    }
  })();
  for (const decision of shipment) {
    if (decision.run !== canonical.run) continue;
    if (decision.challenger.arm !== ledger.arm) continue;
    if (challengerTokens !== undefined && decision.challenger.tokensPerCase !== challengerTokens) {
      problems.push(
        `shipment.json records challenger '${ledger.arm}' at ${String(decision.challenger.tokensPerCase)} ` +
          `tokens a case, but run ${canonical.run}'s bill-bearing tokens a case are ${String(challengerTokens)} ` +
          `(miss ${String(missTokens(canonical.tokens))} + reply ${String(canonical.tokens.completion)})`,
      );
    }
    const predecessor = ledger.predecessor;
    if (predecessor !== undefined) {
      const expected = billTokens(predecessor.tokens);
      if (decision.incumbent.tokensPerCase !== expected) {
        problems.push(
          `shipment.json records incumbent '${decision.incumbent.arm}' at ` +
            `${String(decision.incumbent.tokensPerCase)} tokens a case, but run ${canonical.run}'s ` +
            `'${predecessor.arm}' arm carries ${String(expected)}`,
        );
      }
    }
  }

  // Newest by date, undated rows older than dated ones, file order breaks ties. The verdict's
  // freshness gate orders the same ledger the same way, so the spend basis and the gate can never
  // name two different "latest" readings just because a row was appended out of order.
  let latest = canonical;
  let latestIndex = readings.indexOf(canonical);
  for (const [index, reading] of readings.entries()) {
    const at = Date.parse(reading.date);
    const latestAt = Date.parse(latest.date);
    const candidateScore = Number.isFinite(at) ? at : -Infinity;
    const latestScore = Number.isFinite(latestAt) ? latestAt : -Infinity;
    if (candidateScore > latestScore || (candidateScore === latestScore && index >= latestIndex)) {
      latest = reading;
      latestIndex = index;
    }
  }
  const spendRow = spendRows?.[ledger.model];
  let spend: FreshnessAudit['spend'];
  if (spendRow !== undefined) {
    if (
      spendRow.run !== latest.run ||
      spendRow.prompt !== latest.tokens.prompt ||
      spendRow.completion !== latest.tokens.completion ||
      spendRow.cached !== latest.tokens.cached
    ) {
      problems.push(
        `the spend ledger's basis for ${ledger.model} is run ${String(spendRow.run)} ` +
          `(${String(spendRow.prompt)}/${String(spendRow.cached)}/${String(spendRow.completion)}), not the ` +
          `latest same-arm reading run ${latest.run} ` +
          `(${String(latest.tokens.prompt)}/${String(latest.tokens.cached)}/${String(latest.tokens.completion)})`,
      );
    }
    if (spendRow.arm !== undefined && spendRow.arm !== ledger.arm) {
      problems.push(
        `the spend ledger's arm for ${ledger.model} is '${spendRow.arm}', not '${ledger.arm}'`,
      );
    }
    if (spendRow.served !== undefined && spendRow.served.length > 0) {
      const spendServed = [...spendRow.served].sort().join(',');
      const ledgerServed = [...ledger.served].sort().join(',');
      if (spendServed !== ledgerServed) {
        problems.push(
          `the spend ledger's served models for ${ledger.model} are [${spendServed}], not [${ledgerServed}]`,
        );
      }
    }
    const perCase = billOf(ledger.model, {
      promptTokens: spendRow.prompt,
      completionTokens: spendRow.completion,
      cachedPromptTokens: spendRow.cached,
    });
    if (perCase !== undefined) {
      spend = {
        basisRun: spendRow.run ?? '?',
        perCaseYuan: perCase,
        dispatchYuan: perCase * DISPATCH_CALLS * 1.5,
      };
    }
  }

  return {
    rows,
    canonical,
    latest,
    tolerancePp,
    floorPp: floor ?? Number.NaN,
    promptTokensStable,
    ...(spend === undefined ? {} : { spend }),
    problems,
  };
}

/** The verdict as lines a report or a workflow log carries. */
export function freshnessLines(audit: FreshnessAudit): string[] {
  const lines: string[] = [
    `freshness: ${audit.problems.length === 0 ? 'ok' : `${String(audit.problems.length)} problem(s)`}`,
  ];
  for (const row of audit.rows) {
    const bill = Number.isFinite(row.billTokens)
      ? `${String(row.billTokens)} tokens/case (${formatYuan(row.billYuan)})`
      : 'no price row';
    lines.push(
      `  ${row.run}  ${String(row.correct)}/${String(row.total)} = ${row.accuracyPct.toFixed(2)}%  ` +
        `delta ${row.deltaPp >= 0 ? '+' : ''}${row.deltaPp.toFixed(2)}pp  ` +
        `threshold ${row.thresholdPp.toFixed(2)}%  headroom ${row.headroomPp.toFixed(2)}pp  ${bill}`,
    );
  }
  lines.push(
    `  prompt tokens ${audit.promptTokensStable ? 'identical' : 'changed'} across readings; ` +
      `floor ${audit.floorPp}% with tolerance ${audit.tolerancePp.toFixed(2)}pp`,
  );
  if (audit.spend !== undefined) {
    lines.push(
      `  spend basis run ${audit.spend.basisRun}: ${formatYuan(audit.spend.perCaseYuan)} a case; ` +
        `${String(DISPATCH_CALLS)} calls x1.5 = ${formatYuan(audit.spend.dispatchYuan)}`,
    );
  }
  for (const problem of audit.problems) lines.push(`  problem: ${problem}`);
  return lines;
}

export function resolveFreshnessSettings(argv: readonly string[]): {
  readonly ledger: string;
  readonly json: boolean;
  readonly selfTest: boolean;
} {
  const at = argv.indexOf('--ledger');
  return {
    ledger: at >= 0 ? (argv[at + 1] ?? FRESHNESS_LEDGER_PATH) : FRESHNESS_LEDGER_PATH,
    json: argv.includes('--json'),
    selfTest: argv.includes('--self-test'),
  };
}

const loadJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

/**
 * The audit's own fixture check: a clean ledger passes, a mis-copied token fails, and an unpriced
 * model is reported rather than costed at zero.
 */
export function selfTest(audit: typeof auditFreshness = auditFreshness): {
  readonly assertions: number;
  readonly problems: readonly string[];
} {
  const tokens = { prompt: 3_694, cached: 3_511, completion: 134 };
  const ledger: FreshnessLedger = {
    split: 'dev',
    arm: 'macsql-prompt',
    model: 'deepseek-chat',
    served: ['deepseek-flash'],
    canonicalRun: '44991167518',
    predecessor: { arm: 'select-mixed-rule', correct: 980, total: 1532, tokens: { prompt: 3_137, cached: 2_548, completion: 147 } },
    readings: [{ run: '44991167518', date: '2026-11-22', correct: 1010, total: 1532, tokens }],
  };
  const baseline: FreshnessBaseline = {
    floors: { dev: { 'macsql-prompt': 65.9 } },
    scoredBySplit: { dev: 1532 },
    tolerancePp: 4,
    toleranceAtN: 239,
  };
  const shipment: ShipmentRecord[] = [
    {
      run: '44991167518',
      dataset: 'bird-dev',
      incumbent: { arm: 'assembled', correct: 980, total: 1532, tokensPerCase: 736 },
      challenger: { arm: 'macsql-prompt', correct: 1010, total: 1532, tokensPerCase: 317 },
      paired: { onlyChallenger: 119, onlyIncumbent: 89 },
      note: 'self-test',
    },
  ];
  const clean = audit(ledger, { baseline, shipment });
  const first = shipment[0] as ShipmentRecord;
  const tampered = audit(ledger, {
    baseline,
    shipment: [{ ...first, challenger: { ...first.challenger, tokensPerCase: 134 } }],
  });
  const unpriced = audit({ ...ledger, model: 'no-such-model' }, { baseline, shipment });
  const checks: readonly (readonly [boolean, string])[] = [
    [clean.problems.length === 0, `a clean ledger must pass: ${clean.problems.join('; ')}`],
    [tampered.problems.length === 1, 'a first-case token count must be refused'],
    [unpriced.rows.some((row) => Number.isNaN(row.billYuan)), 'an unpriced model must not be costed'],
  ];
  const problems = checks.filter(([ok]) => !ok).map(([, message]) => message);
  return { assertions: checks.length, problems };
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  root = resolve(import.meta.dirname, '..', '..'),
  log: (line: string) => void = console.log,
  selfTestImpl: () => { readonly assertions: number; readonly problems: readonly string[] } = selfTest,
): number {
  const settings = resolveFreshnessSettings(argv);
  if (settings.selfTest) {
    const result = selfTestImpl();
    for (const problem of result.problems) log(`problem: ${problem}`);
    log(`freshness self-test: ${String(result.assertions)} assertions, ${String(result.problems.length)} problems`);
    return result.problems.length === 0 ? 0 : 1;
  }
  let ledger: FreshnessLedger;
  try {
    ledger = loadJson<FreshnessLedger>(resolve(root, settings.ledger));
  } catch (error) {
    log(`freshness: ${(error as Error).message}`);
    return 1;
  }
  const baseline = loadJson<FreshnessBaseline>(resolve(root, BASELINE_PATH));
  const ledgerFile = loadJson<{ decisions?: readonly ShipmentRecord[] }>(resolve(root, SHIPMENT_PATH));
  const spend = loadJson<{ rows?: Record<string, SpendBasisRow> }>(resolve(root, SPEND_LEDGER_PATH));
  const audit = auditFreshness(ledger, {
    baseline,
    shipment: ledgerFile.decisions ?? [],
    spendRows: spend.rows ?? {},
  });
  if (settings.json) log(JSON.stringify(audit, null, 2));
  else for (const line of freshnessLines(audit)) log(line);
  return audit.problems.length === 0 ? 0 : 1;
}

/** Whether this module is running as the CLI entry point rather than imported by a test. */
export function isEntrypoint(argv1: string | undefined, moduleUrl: string): boolean {
  return argv1 !== undefined && moduleUrl === new URL(`file://${resolve(argv1)}`).href;
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}
