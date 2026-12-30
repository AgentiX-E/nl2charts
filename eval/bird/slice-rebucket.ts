/**
 * Round 467: zero-call failure re-bucket on the frozen BIRD dev slice and one pre-registered
 * mechanism.
 *
 * Round 452 measured an authored semantic guide and its inline placement on a deterministic
 * 60-question slice of BIRD dev (three widest databases, twenty stratified questions each) and
 * found no lift. This tool asks what those failures are made of, with no model call and no
 * database execution: it re-buckets every failure of all six arms (chat and reasoner; schema,
 * guide, inline) with the repository's clause-level `bucketOf`, then prices one candidate
 * mechanism against the residual and checks that the committed registration agrees with the
 * measurement.
 *
 * The candidate is `evidence-predicate-recovery`: a deterministic, single-call preprocessor
 * that turns the question's BIRD evidence into a small block of database-grounded predicate
 * constraints. It targets the `predicate` bucket only; its reach is that bucket's share of the
 * frozen slice. Its name and aliases are checked against the closed-lever registry, and every
 * lever it is distinguished from is checked to exist and be closed. Cost is projected from the
 * measured round-452 `deepseek-chat` schema arm token counts and the block's hard character
 * cap, with the same 1.5x safety multiple used by the dispatch gate.
 *
 *   pnpm bench:bird:slice-rebucket
 *   pnpm bench:bird:slice-rebucket --artifact <path> --levers <path> --prearm <path> --out <path>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { assertNotClosed, normalizeName } from '../../tools/check-closed-levers.mjs';
import type { LeverRegistry } from '../../tools/check-closed-levers.mjs';
import { runIfEntry } from '../graph/entry.js';
import { billOf, formatYuan } from '../price.js';
import { ROOT } from '../run.js';
import { bucketOf, SQL_BUCKETS } from './mechanism-ceiling.js';
import type { SqlBucket } from './mechanism-ceiling.js';
import { loadRebucketArtifact } from './slice-freeze.js';
import type { ArmName, RebucketArtifact, RunName } from './slice-freeze.js';

export const DEFAULT_ARTIFACT = 'eval/baseline/bird-slice-60.json';
export const DEFAULT_LEVERS = 'eval/baseline/closed-levers.json';
export const DEFAULT_PREARM = 'eval/prearms/bird-evidence-predicate.json';
export const DEFAULT_OUT = 'eval/out/bird-slice-rebucket.json';

/** The registered slice bar: +5.0pp and exact McNemar p < 0.05. */
export const SLICE_BAR_PP = 5;
export const BAR_ALPHA = 0.05;
/** The full-dev bar the slice gate guards: +1.0pp (16 net wins of 1,532) and p < 0.05. */
export const FULL_DEV_N = 1532;
export const FULL_BAR_PP = 1;
export const FULL_NET_WINS = 16;

/** The candidate mechanism, fixed before any call. */
export const MECHANISM_ID = 'evidence-predicate-recovery';
export const MECHANISM_ALIASES = ['evidence-grounded-predicate-recovery', 'evidence-predicate-block'] as const;
export const TARGET_BUCKETS: readonly SqlBucket[] = ['predicate'];
/** The block cap in characters and the house 4-chars-per-token estimate. */
export const BLOCK_MAX_CHARS = 600;
export const BLOCK_TOKENS_PER_QUESTION = 150;
/**
 * Levers whose axes this mechanism is deliberately not: each is cited so the registration shows
 * the boundary rather than leaving a reader to assume the mechanism reopens one of them.
 */
export const RELATED_CLOSED_LEVERS = [
  'values-rewrite',
  'corpus-compound',
  'askdata-demonstrations',
  'macsql-mschema',
  'join-path-hint',
] as const;

/** Measured round-452 `deepseek-chat` schema arm tokens over the 60-question slice. */
export const COST_BASIS = {
  model: 'deepseek-chat',
  questions: 60,
  promptTokens: 149_723,
  cachedPromptTokens: 139_122,
  completionTokens: 2_615,
} as const;

export const SLICE_CAP_CNY = 1;
export const FULL_CAP_CNY = 10;
export const SAFETY_MULTIPLE = 1.5;

export const ARM_ORDER: readonly ArmName[] = ['schema', 'guide', 'inline'];
export const RUN_ORDER: readonly RunName[] = ['chat', 'reasoner'];

export interface ArmCensus {
  readonly run: RunName;
  readonly arm: ArmName;
  readonly model: string;
  readonly passed: number;
  readonly total: number;
  readonly failed: number;
  readonly accuracyPct: number;
  readonly buckets: Readonly<Record<SqlBucket, number>>;
}

export interface ClosedLeverAudit {
  readonly mechanism: string;
  readonly allowed: boolean;
  readonly unregistered: boolean;
  readonly reason: string;
  readonly aliases: readonly { readonly name: string; readonly allowed: boolean; readonly unregistered: boolean }[];
  readonly relatedClosedLevers: readonly string[];
}

export interface MechanismPricing {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly targetBuckets: readonly SqlBucket[];
  readonly blockMaxChars: number;
  readonly blockTokensPerQuestion: number;
  readonly callsPerQuestion: number;
  readonly reach: number;
  readonly reachPct: number;
  readonly barPp: number;
  readonly barNetWins: number;
  readonly minDiscordantNetWins: number;
  readonly clearsBar: boolean;
  readonly verdict: 'ceiling-clears-bar' | 'closed-in-writing';
  readonly audit: ClosedLeverAudit;
}

export interface CostProjection {
  readonly model: string;
  readonly basis: {
    readonly questions: number;
    readonly promptTokens: number;
    readonly cachedPromptTokens: number;
    readonly completionTokens: number;
    readonly blockTokensPerQuestion: number;
  };
  readonly baselineSliceCny: number;
  readonly treatmentSliceCny: number;
  readonly pairedSliceCny: number;
  readonly pairedSliceSafetyCny: number;
  readonly sliceCapCny: number;
  readonly sliceFits: boolean;
  readonly fullDevN: number;
  readonly pairedFullDevCny: number;
  readonly pairedFullDevSafetyCny: number;
  readonly fullCapCny: number;
  readonly fullFits: boolean;
  readonly safetyMultiple: number;
}

export interface RebucketDecision {
  readonly action: 'preregister' | 'no-new-arm';
  readonly mechanism: string | null;
  readonly reason: string;
}

export interface RebucketReport {
  readonly schemaVersion: 1;
  readonly kind: 'bird-slice-rebucket';
  readonly round: 467;
  readonly generatedAt: string;
  readonly slice: {
    readonly digest: string;
    readonly corpusDigest: string;
    readonly databases: readonly string[];
    readonly questions: number;
    readonly perDatabase: number;
  };
  readonly rows: readonly ArmCensus[];
  readonly mechanism: MechanismPricing;
  readonly cost: CostProjection;
  readonly decision: RebucketDecision;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** The smallest net discordant win count whose exact McNemar p is below `alpha` for n = 60. */
export function minDiscordantNetWins(n: number, alpha = BAR_ALPHA): number {
  for (let wins = 1; wins <= n; wins += 1) {
    if (mcnemarExact(wins, 0) < alpha) return wins;
  }
  return n + 1;
}

/** Bucket every failed case of every arm against the slice's gold statements. */
export function censusRows(artifact: RebucketArtifact): readonly ArmCensus[] {
  const gold = new Map(artifact.questions.map((item) => [item.id, item.gold]));
  const rows: ArmCensus[] = [];
  for (const runName of RUN_ORDER) {
    const run = artifact.runs[runName];
    for (const armName of ARM_ORDER) {
      const arm = run.arms[armName];
      const buckets = {} as Record<SqlBucket, number>;
      for (const bucket of SQL_BUCKETS) buckets[bucket] = 0;
      for (const failure of arm.failures) {
        const expected = gold.get(failure.id);
        if (expected === undefined) throw new Error(`${runName}.${armName} failure ${String(failure.id)} has no gold statement in the artifact`);
        const bucket = bucketOf(failure.sql, expected);
        buckets[bucket] += 1;
      }
      const failed = arm.failures.length;
      const sum = SQL_BUCKETS.reduce((total, bucket) => total + buckets[bucket], 0);
      if (sum !== failed) throw new Error(`${runName}.${armName} buckets sum to ${String(sum)}, not ${String(failed)} failures`);
      rows.push({
        run: runName,
        arm: armName,
        model: run.model,
        passed: arm.passed,
        total: arm.total,
        failed,
        accuracyPct: round2((arm.passed / arm.total) * 100),
        buckets,
      });
    }
  }
  return rows;
}

/** Validate the closed-lever registry shape and return it with an id/alias lookup. */
export function closedLeverIndex(raw: unknown): { readonly registry: LeverRegistry; readonly known: ReadonlyMap<string, string> } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('closed-lever registry must be an object');
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record['levers'])) throw new Error('closed-lever registry.levers must be an array');
  const known = new Map<string, string>();
  const levers: LeverRegistry['levers'] = [];
  for (let index = 0; index < record['levers'].length; index += 1) {
    const entry = record['levers'][index];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`closed-lever registry.levers[${String(index)}] must be an object`);
    }
    const lever = entry as Record<string, unknown>;
    const id = lever['id'];
    if (typeof id !== 'string' || id.length === 0) throw new Error(`closed-lever registry.levers[${String(index)}].id must be a non-empty string`);
    if (lever['verdict'] !== 'closed' && lever['verdict'] !== 'open') {
      throw new Error(`closed-lever registry.levers[${String(index)}].verdict must be closed or open`);
    }
    known.set(normalizeName(id), id);
    if (typeof lever['reason'] !== 'string') throw new Error(`closed-lever registry.levers[${String(index)}].reason must be a string`);
    const aliases = lever['aliases'];
    if (aliases !== undefined) {
      if (!Array.isArray(aliases) || !aliases.every((alias) => typeof alias === 'string')) {
        throw new Error(`closed-lever registry.levers[${String(index)}].aliases must be an array of strings`);
      }
      for (const alias of aliases as string[]) {
        if (!known.has(normalizeName(alias))) known.set(normalizeName(alias), id);
      }
    }
    levers.push({
      id,
      domain: lever['domain'] as LeverRegistry['levers'][number]['domain'],
      verdict: lever['verdict'],
      reason: lever['reason'],
      ...(typeof lever['evidence'] === 'string' ? { evidence: lever['evidence'] } : {}),
      ...(Array.isArray(aliases) ? { aliases: aliases as string[] } : {}),
    });
  }
  return { registry: { note: typeof record['note'] === 'string' ? record['note'] : '', levers }, known };
}

/** Refuse a mechanism whose name or aliases reopen a registered lever, and check its cited levers. */
export function auditMechanism(registry: LeverRegistry, known: ReadonlyMap<string, string>): ClosedLeverAudit {
  const main = assertNotClosed(MECHANISM_ID, registry);
  if (!main.allowed) throw new Error(`mechanism ${MECHANISM_ID} is closed: ${main.reason}`);
  if (!main.unregistered) throw new Error(`mechanism ${MECHANISM_ID} is already registered as an open lever; a new mechanism needs a new name`);
  const aliases = MECHANISM_ALIASES.map((name) => {
    const verdict = assertNotClosed(name, registry);
    if (!verdict.allowed) throw new Error(`mechanism alias ${name} is closed: ${verdict.reason}`);
    if (!verdict.unregistered) throw new Error(`mechanism alias ${name} is already registered; a new mechanism needs a new name`);
    return { name, allowed: verdict.allowed, unregistered: verdict.unregistered };
  });
  for (const lever of RELATED_CLOSED_LEVERS) {
    const id = known.get(normalizeName(lever));
    if (id === undefined) throw new Error(`related closed lever ${lever} is not in the registry`);
    const entry = registry.levers.find((candidate) => candidate.id === id);
    if (entry === undefined || entry.verdict !== 'closed') throw new Error(`related lever ${lever} (${id}) is not closed`);
  }
  return {
    mechanism: MECHANISM_ID,
    allowed: main.allowed,
    unregistered: main.unregistered,
    reason: main.reason,
    aliases,
    relatedClosedLevers: [...RELATED_CLOSED_LEVERS],
  };
}

/** Price the mechanism against the registered baseline (chat schema) census. */
export function priceMechanism(
  rows: readonly ArmCensus[],
  audit: ClosedLeverAudit,
  barPp: number = SLICE_BAR_PP,
): MechanismPricing {
  const baseline = rows.find((row) => row.run === 'chat' && row.arm === 'schema');
  if (baseline === undefined) throw new Error('the census has no chat schema baseline row');
  const reach = TARGET_BUCKETS.reduce((total, bucket) => total + baseline.buckets[bucket], 0);
  const reachPct = round2((reach / baseline.total) * 100);
  const barNetWins = Math.ceil((baseline.total * barPp) / 100);
  const clearsBar = reachPct >= barPp;
  return {
    id: MECHANISM_ID,
    aliases: [...MECHANISM_ALIASES],
    targetBuckets: [...TARGET_BUCKETS],
    blockMaxChars: BLOCK_MAX_CHARS,
    blockTokensPerQuestion: BLOCK_TOKENS_PER_QUESTION,
    callsPerQuestion: 1,
    reach,
    reachPct,
    barPp,
    barNetWins,
    minDiscordantNetWins: minDiscordantNetWins(baseline.total),
    clearsBar,
    verdict: clearsBar ? 'ceiling-clears-bar' : 'closed-in-writing',
    audit,
  };
}

/** Project the paired slice and full-dev bills from the measured round-452 token basis. */
export function priceCost(): CostProjection {
  const baselineSliceCny = billOf(COST_BASIS.model, {
    promptTokens: COST_BASIS.promptTokens,
    cachedPromptTokens: COST_BASIS.cachedPromptTokens,
    completionTokens: COST_BASIS.completionTokens,
  });
  const treatmentTokens = {
    promptTokens: COST_BASIS.promptTokens + BLOCK_TOKENS_PER_QUESTION * COST_BASIS.questions,
    cachedPromptTokens: COST_BASIS.cachedPromptTokens,
    completionTokens: COST_BASIS.completionTokens,
  };
  const treatmentSliceCny = billOf(COST_BASIS.model, treatmentTokens);
  if (baselineSliceCny === undefined || treatmentSliceCny === undefined) throw new Error(`no price on file for ${COST_BASIS.model}`);
  const pairedSliceCny = round4(baselineSliceCny + treatmentSliceCny);
  const pairedSliceSafetyCny = round4(pairedSliceCny * SAFETY_MULTIPLE);
  const pairedFullDevCny = round4((pairedSliceCny / COST_BASIS.questions) * FULL_DEV_N);
  const pairedFullDevSafetyCny = round4(pairedFullDevCny * SAFETY_MULTIPLE);
  return {
    model: COST_BASIS.model,
    basis: {
      questions: COST_BASIS.questions,
      promptTokens: COST_BASIS.promptTokens,
      cachedPromptTokens: COST_BASIS.cachedPromptTokens,
      completionTokens: COST_BASIS.completionTokens,
      blockTokensPerQuestion: BLOCK_TOKENS_PER_QUESTION,
    },
    baselineSliceCny: round4(baselineSliceCny),
    treatmentSliceCny: round4(treatmentSliceCny),
    pairedSliceCny,
    pairedSliceSafetyCny,
    sliceCapCny: SLICE_CAP_CNY,
    sliceFits: pairedSliceSafetyCny <= SLICE_CAP_CNY,
    fullDevN: FULL_DEV_N,
    pairedFullDevCny,
    pairedFullDevSafetyCny,
    fullCapCny: FULL_CAP_CNY,
    fullFits: pairedFullDevSafetyCny <= FULL_CAP_CNY,
    safetyMultiple: SAFETY_MULTIPLE,
  };
}

export function rebucketReport(
  artifact: RebucketArtifact,
  registry: LeverRegistry,
  now?: () => string,
  cost: CostProjection = priceCost(),
): RebucketReport {
  const known = new Map<string, string>();
  for (const lever of registry.levers) {
    known.set(normalizeName(lever.id), lever.id);
    for (const alias of lever.aliases ?? []) known.set(normalizeName(alias), lever.id);
  }
  const rows = censusRows(artifact);
  const audit = auditMechanism(registry, known);
  const mechanism = priceMechanism(rows, audit);
  let decision: RebucketDecision;
  if (!mechanism.clearsBar) {
    decision = {
      action: 'no-new-arm',
      mechanism: null,
      reason: `the ${MECHANISM_ID} reach ${String(mechanism.reachPct)}pp misses the +${String(mechanism.barPp)}pp slice bar`,
    };
  } else if (!cost.sliceFits || !cost.fullFits) {
    decision = {
      action: 'no-new-arm',
      mechanism: null,
      reason: 'the staged cost projection exceeds a cap',
    };
  } else {
    decision = {
      action: 'preregister',
      mechanism: MECHANISM_ID,
      reason: `the ${MECHANISM_ID} reach ${String(mechanism.reachPct)}pp clears the +${String(mechanism.barPp)}pp slice bar and both staged caps fit`,
    };
  }
  return {
    schemaVersion: 1,
    kind: 'bird-slice-rebucket',
    round: 467,
    generatedAt: (now ?? (() => new Date().toISOString()))(),
    slice: {
      digest: artifact.slice.digest,
      corpusDigest: artifact.slice.corpusDigest,
      databases: artifact.slice.databases,
      questions: artifact.slice.questionIds.length,
      perDatabase: artifact.slice.perDatabase,
    },
    rows,
    mechanism,
    cost,
    decision,
  };
}

/** The slice bar and the minimum net discordant wins a significant slice reading requires. */
export function sliceBarFacts(): { readonly n: number; readonly minDeltaPp: number; readonly minDiscordantNetWins: number; readonly alpha: number } {
  return {
    n: COST_BASIS.questions,
    minDeltaPp: SLICE_BAR_PP,
    minDiscordantNetWins: minDiscordantNetWins(COST_BASIS.questions),
    alpha: BAR_ALPHA,
  };
}

function sameNumber(left: unknown, right: number, label: string): void {
  if (typeof left !== 'number' || !Number.isFinite(left) || Math.abs(left - right) > 1e-6) {
    throw new Error(`preregistration ${label} is ${String(left)}, the measurement gives ${String(right)}`);
  }
}

/** Refuse a registration that disagrees with the recomputed census, ceiling, bar or cost. */
export function validatePreregistration(raw: unknown, report: RebucketReport): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('preregistration must be an object');
  const record = raw as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) throw new Error('preregistration schemaVersion must be 1');
  if (record['kind'] !== 'bird-mechanism-preregistration') throw new Error('preregistration kind must be bird-mechanism-preregistration');
  if (record['round'] !== 467) throw new Error('preregistration round must be 467');
  if (record['armRound'] !== 468) throw new Error('preregistration armRound must be 468');
  if (record['status'] !== 'registered-not-dispatched') throw new Error('preregistration status must be registered-not-dispatched');
  const arm = record['arm'];
  if (typeof arm !== 'object' || arm === null || Array.isArray(arm)) throw new Error('preregistration arm must be an object');
  const armRecord = arm as Record<string, unknown>;
  if (armRecord['id'] !== report.mechanism.id) {
    throw new Error(`preregistration arm.id is ${String(armRecord['id'])}, the tool prices ${report.mechanism.id}`);
  }
  if (armRecord['callsPerQuestion'] !== report.mechanism.callsPerQuestion) {
    throw new Error(`preregistration arm.callsPerQuestion is ${String(armRecord['callsPerQuestion'])}, expected ${String(report.mechanism.callsPerQuestion)}`);
  }
  if (armRecord['blockMaxChars'] !== report.mechanism.blockMaxChars) {
    throw new Error(`preregistration arm.blockMaxChars is ${String(armRecord['blockMaxChars'])}, expected ${String(report.mechanism.blockMaxChars)}`);
  }
  const ceiling = record['ceiling'];
  if (typeof ceiling !== 'object' || ceiling === null || Array.isArray(ceiling)) throw new Error('preregistration ceiling must be an object');
  const ceilingRecord = ceiling as Record<string, unknown>;
  if (ceilingRecord['artifact'] !== DEFAULT_ARTIFACT) throw new Error(`preregistration ceiling.artifact must be ${DEFAULT_ARTIFACT}`);
  if (ceilingRecord['sliceDigest'] !== report.slice.digest) {
    throw new Error(`preregistration ceiling.sliceDigest is ${String(ceilingRecord['sliceDigest'])}, expected ${report.slice.digest}`);
  }
  if (ceilingRecord['bucket'] !== report.mechanism.targetBuckets[0]) {
    throw new Error(`preregistration ceiling.bucket is ${String(ceilingRecord['bucket'])}, expected ${String(report.mechanism.targetBuckets[0])}`);
  }
  sameNumber(ceilingRecord['reach'], report.mechanism.reach, 'ceiling.reach');
  sameNumber(ceilingRecord['reachPct'], report.mechanism.reachPct, 'ceiling.reachPct');
  sameNumber(ceilingRecord['barPp'], report.mechanism.barPp, 'ceiling.barPp');
  if (ceilingRecord['verdict'] !== report.mechanism.verdict) {
    throw new Error(`preregistration ceiling.verdict is ${String(ceilingRecord['verdict'])}, expected ${report.mechanism.verdict}`);
  }
  const bar = record['bar'];
  if (typeof bar !== 'object' || bar === null || Array.isArray(bar)) throw new Error('preregistration bar must be an object');
  const barRecord = bar as Record<string, unknown>;
  sameNumber(barRecord['sliceN'], report.slice.questions, 'bar.sliceN');
  sameNumber(barRecord['minDeltaPp'], SLICE_BAR_PP, 'bar.minDeltaPp');
  sameNumber(barRecord['alpha'], BAR_ALPHA, 'bar.alpha');
  sameNumber(barRecord['minDiscordantNetWins'], report.mechanism.minDiscordantNetWins, 'bar.minDiscordantNetWins');
  const fullDev = barRecord['fullDev'];
  if (typeof fullDev !== 'object' || fullDev === null || Array.isArray(fullDev)) throw new Error('preregistration bar.fullDev must be an object');
  const fullRecord = fullDev as Record<string, unknown>;
  sameNumber(fullRecord['n'], FULL_DEV_N, 'bar.fullDev.n');
  sameNumber(fullRecord['minDeltaPp'], FULL_BAR_PP, 'bar.fullDev.minDeltaPp');
  sameNumber(fullRecord['netWins'], FULL_NET_WINS, 'bar.fullDev.netWins');
  sameNumber(fullRecord['alpha'], BAR_ALPHA, 'bar.fullDev.alpha');
  const cost = record['cost'];
  if (typeof cost !== 'object' || cost === null || Array.isArray(cost)) throw new Error('preregistration cost must be an object');
  const costRecord = cost as Record<string, unknown>;
  sameNumber(costRecord['pairedSliceCny'], report.cost.pairedSliceCny, 'cost.pairedSliceCny');
  sameNumber(costRecord['pairedSliceSafetyCny'], report.cost.pairedSliceSafetyCny, 'cost.pairedSliceSafetyCny');
  sameNumber(costRecord['sliceCapCny'], report.cost.sliceCapCny, 'cost.sliceCapCny');
  sameNumber(costRecord['pairedFullDevCny'], report.cost.pairedFullDevCny, 'cost.pairedFullDevCny');
  sameNumber(costRecord['pairedFullDevSafetyCny'], report.cost.pairedFullDevSafetyCny, 'cost.pairedFullDevSafetyCny');
  sameNumber(costRecord['fullCapCny'], report.cost.fullCapCny, 'cost.fullCapCny');
  sameNumber(costRecord['safetyMultiple'], report.cost.safetyMultiple, 'cost.safetyMultiple');
  const approval = record['approval'];
  if (typeof approval !== 'object' || approval === null || Array.isArray(approval)) throw new Error('preregistration approval must be an object');
  const approvalRecord = approval as Record<string, unknown>;
  for (const key of ['registered', 'ceilingApproved', 'dispatched'] as const) {
    if (approvalRecord[key] !== false) throw new Error(`preregistration approval.${key} must be false until the owner dispatches`);
  }
}

export interface RebucketArgs {
  readonly artifact: string;
  readonly levers: string;
  readonly prearm: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): RebucketArgs {
  let artifact = DEFAULT_ARTIFACT;
  let levers = DEFAULT_LEVERS;
  let prearm = DEFAULT_PREARM;
  let out = DEFAULT_OUT;
  const valueAfter = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--artifact':
        artifact = valueAfter(flag, index);
        index += 1;
        break;
      case '--levers':
        levers = valueAfter(flag, index);
        index += 1;
        break;
      case '--prearm':
        prearm = valueAfter(flag, index);
        index += 1;
        break;
      case '--out':
        out = valueAfter(flag, index);
        index += 1;
        break;
      default:
        throw new Error(`unrecognized argument: ${flag}`);
    }
  }
  return { artifact, levers, prearm, out };
}

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

function readJson(path: string, label: string): unknown {
  const resolved = resolvePath(path);
  if (!existsSync(resolved)) throw new Error(`missing ${label} ${resolved}`);
  return JSON.parse(readFileSync(resolved, 'utf8')) as unknown;
}

export interface RebucketDeps {
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

export function main(argv: readonly string[], deps: RebucketDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  const artifact = loadRebucketArtifact(resolvePath(args.artifact));
  const closedRaw = readJson(args.levers, 'closed-lever registry');
  const { registry, known } = closedLeverIndex(closedRaw);
  const report = rebucketReport(artifact, registry, deps.now);
  // Recompute the audit against the registry's own lookup so a lookup built by a caller cannot
  // mask a registry disagreement; the report's audit already carries the same verdict.
  auditMechanism(registry, known);
  validatePreregistration(readJson(args.prearm, 'preregistration'), report);
  const out = resolvePath(args.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  log(`bird slice re-bucket: ${String(report.slice.questions)} questions (${report.slice.databases.join(', ')}), slice ${report.slice.digest}`);
  for (const row of report.rows) {
    const buckets = SQL_BUCKETS.filter((bucket) => row.buckets[bucket] > 0)
      .map((bucket) => `${bucket} ${String(row.buckets[bucket])}`)
      .join(', ');
    log(
      `  ${row.run} ${row.arm}: ${String(row.passed)}/${String(row.total)} (${String(row.accuracyPct)}%), failed ${String(row.failed)}` +
        `${buckets === '' ? '' : ` — ${buckets}`}`,
    );
  }
  log(
    `  mechanism ${report.mechanism.id}: reach ${String(report.mechanism.reach)}/${String(report.slice.questions)} ` +
      `(${String(report.mechanism.reachPct)}pp), bar +${String(report.mechanism.barPp)}pp, ${report.mechanism.verdict}`,
  );
  log(
    `  cost: paired slice ${formatYuan(report.cost.pairedSliceCny)} (safety ${formatYuan(report.cost.pairedSliceSafetyCny)}, cap ${formatYuan(report.cost.sliceCapCny)}), ` +
      `full dev ${formatYuan(report.cost.pairedFullDevCny)} (safety ${formatYuan(report.cost.pairedFullDevSafetyCny)}, cap ${formatYuan(report.cost.fullCapCny)})`,
  );
  log(`  decision: ${report.decision.action} — ${report.decision.reason}`);
  log(`  wrote ${args.out}`);
  return 0;
}

export function runCli(deps: RebucketDeps = {}): number {
  try {
    return main(process.argv.slice(2), deps);
  } catch (error) {
    console.error(`bird slice re-bucket: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => runCli());
