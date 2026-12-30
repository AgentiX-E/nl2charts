/**
 * Pre-registered BIRD predicate arm (round 468).
 *
 * Round 467 re-bucketed every failure of the frozen 60-question BIRD dev slice and registered one
 * mechanism before any call: `evidence-predicate-recovery`, a deterministic, single-call
 * preprocessor that turns BIRD evidence into a bounded block of database-grounded predicate
 * constraints. `eval/prearms/bird-evidence-predicate.json` and
 * `docs/design/bird-predicate-preregistration.md` carry the registration; this file implements
 * only it.
 *
 * Every paired question is asked twice with the same model (`deepseek-chat` at temperature zero,
 * one call, no repair): the baseline is the round-452 schema prompt, and the treatment is the
 * identical prompt with the deterministic block inserted after the schema and before the
 * question. The block is the only prompt difference; a question whose evidence yields no
 * predicates is asked the baseline prompt byte-for-byte. Answers execute through
 * `eval/bird/oracle.py` and are judged with `judgeOfficial` (BIRD's set comparison); the verdict
 * is the registered bar on the exact two-sided McNemar test.
 *
 * Staging is enforced before the first call: the 60-question slice is capped at CNY 1.00 and the
 * full dev split (1,532 questions) requires `--slice-cleared` and fits spent + 1.5 x projected
 * inside CNY 10.00. The bill is measured from the provider's own token counts.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, LlmUsage } from '@agentix-e/nl2charts-ai';
import { judgeOfficial, mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { buildPredicateBlock, MAX_STORED_SPELLINGS } from './evidence-predicate.js';
import type { PredicateSchema, StoredLookup } from './evidence-predicate.js';
import { loadQuestionSet, loadTables } from './data.js';
import type { BirdQuestion, BirdTable, QuestionSet } from './data.js';
import { FROZEN_CORPUS_DIGEST, FROZEN_SLICE_DIGEST, loadRebucketArtifact } from './slice-freeze.js';
import type { RebucketArtifact } from './slice-freeze.js';
import { BLOCK_MAX_CHARS, MECHANISM_ID, SLICE_BAR_PP } from './slice-rebucket.js';
import { createOracle } from './oracle.js';
import type { Oracle, OracleResult } from './oracle.js';
import { birdPredicatePrompt, birdSchemaPrompt, contextsFor, mapPool, selectSlice, sliceDigest } from '../semantic-bird.js';
import type { BirdDatabaseContext, BirdExecution } from '../semantic-bird.js';
import { extractSql } from '../semantic-bench.js';
import { billOf, formatYuan } from '../price.js';
import { runIfEntry } from '../graph/entry.js';
import { ROOT } from '../run.js';

export const STAGES = ['slice', 'full-dev'] as const;
export type StageName = (typeof STAGES)[number];

export const DEFAULT_ARTIFACT = 'eval/baseline/bird-slice-60.json';
export const DEFAULT_PREARM = 'eval/prearms/bird-evidence-predicate.json';
export const DEFAULT_OUT = 'eval/out/predicate-arm.json';
export const DEFAULT_DATA_DIR = 'eval/.cache/bird/dev/dev_20240627';

export interface ExpectedDigests {
  readonly sliceDigest: string;
  readonly corpusDigest: string;
}

export const DEFAULT_EXPECTED_DIGESTS: ExpectedDigests = {
  sliceDigest: FROZEN_SLICE_DIGEST,
  corpusDigest: FROZEN_CORPUS_DIGEST,
};

export interface Registration {
  readonly mechanism: string;
  readonly callsPerQuestion: number;
  readonly blockMaxChars: number;
  readonly blockTokensPerQuestion: number;
  readonly sliceDigest: string;
  readonly corpusDigest: string;
  readonly baselineArm: string;
  readonly sliceN: number;
  readonly sliceMinDeltaPp: number;
  readonly alpha: number;
  readonly minDiscordantNetWins: number;
  readonly fullDevN: number;
  readonly fullMinDeltaPp: number;
  readonly fullAlpha: number;
  readonly fullNetWins: number;
  readonly pairedSliceCny: number;
  readonly pairedSliceSafetyCny: number;
  readonly sliceCapCny: number;
  readonly pairedFullDevCny: number;
  readonly pairedFullDevSafetyCny: number;
  readonly fullCapCny: number;
  readonly safetyMultiple: number;
}

export interface StageGate {
  readonly stage: StageName;
  readonly questions: number;
  readonly projectedCny: number;
  readonly safetyProjectedCny: number;
  readonly capCny: number;
  readonly spentCny: number;
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface TokenCounts {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
}

export interface PredicateCaseOutcome {
  readonly sql: string | undefined;
  readonly ok: boolean;
  readonly reason: 'match' | 'values' | 'column-count' | 'sql-error' | 'no-sql';
  readonly error?: string;
}

export interface PredicateCase {
  readonly id: number;
  readonly db: string;
  readonly difficulty: string;
  readonly block: string;
  readonly blockChars: number;
  readonly a: PredicateCaseOutcome;
  readonly b: PredicateCaseOutcome;
}

export interface PredicateMetrics {
  readonly questions: number;
  readonly judged: number;
  readonly unjudgeable: number;
  readonly baselinePassed: number;
  readonly treatmentPassed: number;
  readonly baselineExPct: number;
  readonly treatmentExPct: number;
  readonly deltaPp: number;
  readonly onlyBaseline: number;
  readonly onlyTreatment: number;
  readonly bothCorrect: number;
  readonly bothWrong: number;
  readonly netWins: number;
  readonly p: number;
  readonly blocks: number;
  readonly emptyBlocks: number;
}

export interface PredicateReport {
  readonly generatedAt: string;
  readonly mechanism: string;
  readonly stage: StageName;
  readonly model: string;
  readonly provider: string;
  readonly protocol: {
    readonly arms: string;
    readonly temperature: number;
    readonly callsPerQuestion: number;
    readonly blockMaxChars: number;
    readonly blockTokensPerQuestion: number;
    readonly sliceMinDeltaPp: number;
    readonly fullMinDeltaPp: number;
    readonly alpha: number;
    readonly minDiscordantNetWins: number;
  };
  readonly slice: {
    readonly digest: string;
    readonly corpusDigest: string;
    readonly sliceN: number;
    readonly fullDevN: number;
    readonly questionIds: readonly number[];
  };
  readonly gate: StageGate;
  readonly metrics: PredicateMetrics;
  readonly verdict: 'supported' | 'not-supported';
  readonly reasons: readonly string[];
  readonly tokens: { readonly baseline: TokenCounts; readonly treatment: TokenCounts };
  readonly cost: {
    readonly baselineCny: number | null;
    readonly treatmentCny: number | null;
    readonly totalCny: number | null;
    readonly spentCny: number;
    readonly cumulativeCny: number | null;
  };
  readonly unjudgeable: readonly number[];
  readonly cases: readonly PredicateCase[];
}

export interface PredicateRunOptions {
  readonly stage: StageName;
  readonly provider: LlmProvider;
  readonly registration: Registration;
  readonly questions: readonly BirdQuestion[];
  readonly contexts: readonly BirdDatabaseContext[];
  readonly execute: (db: string, sql: string) => Promise<BirdExecution>;
  readonly lookup: (db: string, table: string, column: string, literal: string) => Promise<readonly string[]> | readonly string[];
  readonly gate: StageGate;
  readonly concurrency?: number;
  readonly now?: () => string;
}

export interface PredicateArgs {
  readonly stage: StageName;
  readonly spentCny: number;
  readonly sliceCleared: boolean;
  readonly prearm: string;
  readonly artifact: string;
  readonly out: string;
  readonly dataDir?: string;
  readonly concurrency: number;
}

export interface PredicateDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly provider?: LlmProvider;
  readonly fetch?: typeof fetch;
  readonly dataDir?: string;
  readonly prearm?: string;
  readonly artifact?: string;
  readonly out?: string;
  readonly oracleScript?: string;
  readonly expectedDigests?: ExpectedDigests;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
  return value;
}

function requireInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${label} must be an integer`);
  return value;
}

function requirePositive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive number`);
  return value;
}

function requirePositiveInteger(value: unknown, label: string): number {
  const parsed = requireInteger(value, label);
  if (parsed <= 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function requireUnitInterval(value: unknown, label: string): number {
  const parsed = requireNumber(value, label);
  if (!(parsed > 0 && parsed < 1)) throw new Error(`${label} must be between 0 and 1`);
  return parsed;
}

/** Read and validate the committed registration; a drifted field refuses before any call. */
export function loadRegistration(path: string, expected: ExpectedDigests = DEFAULT_EXPECTED_DIGESTS): Registration {
  if (!existsSync(path)) throw new Error(`missing pre-registration at ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw new Error(`pre-registration at ${path} is not valid JSON`);
  }
  const root = requireObject(raw, 'pre-registration');
  const arm = requireObject(root['arm'], 'arm');
  const ceiling = requireObject(root['ceiling'], 'ceiling');
  const bar = requireObject(root['bar'], 'bar');
  const full = requireObject(bar['fullDev'], 'bar.fullDev');
  const cost = requireObject(root['cost'], 'cost');
  const mechanism = requireString(arm['id'], 'arm.id');
  if (mechanism !== MECHANISM_ID) throw new Error(`arm.id is ${mechanism}, expected ${MECHANISM_ID}`);
  const callsPerQuestion = requireInteger(arm['callsPerQuestion'], 'arm.callsPerQuestion');
  if (callsPerQuestion !== 1) throw new Error(`arm.callsPerQuestion must be 1, got ${String(callsPerQuestion)}`);
  const blockMaxChars = requireInteger(arm['blockMaxChars'], 'arm.blockMaxChars');
  if (blockMaxChars !== BLOCK_MAX_CHARS) throw new Error(`arm.blockMaxChars is ${String(blockMaxChars)}, expected ${BLOCK_MAX_CHARS}`);
  const blockTokensPerQuestion = requirePositive(arm['blockTokensPerQuestion'], 'arm.blockTokensPerQuestion');
  const sliceDigest = requireString(ceiling['sliceDigest'], 'ceiling.sliceDigest');
  if (sliceDigest !== expected.sliceDigest) throw new Error(`ceiling.sliceDigest is ${sliceDigest}, expected ${expected.sliceDigest}`);
  const corpusDigest = requireString(ceiling['corpusDigest'], 'ceiling.corpusDigest');
  if (corpusDigest !== expected.corpusDigest) throw new Error(`ceiling.corpusDigest is ${corpusDigest}, expected ${expected.corpusDigest}`);
  const baselineArm = requireString(ceiling['baselineArm'], 'ceiling.baselineArm');
  if (baselineArm !== 'chat schema') throw new Error(`ceiling.baselineArm is ${baselineArm}, expected chat schema`);
  const metric = requireString(bar['metric'], 'bar.metric');
  if (metric !== 'EX') throw new Error(`bar.metric is ${metric}, expected EX`);
  const sliceN = requirePositiveInteger(bar['sliceN'], 'bar.sliceN');
  const alpha = requireUnitInterval(bar['alpha'], 'bar.alpha');
  const sliceMinDeltaPp = requirePositive(bar['minDeltaPp'], 'bar.minDeltaPp');
  const minDiscordantNetWins = requirePositiveInteger(bar['minDiscordantNetWins'], 'bar.minDiscordantNetWins');
  const fullDevN = requirePositiveInteger(full['n'], 'bar.fullDev.n');
  const fullMinDeltaPp = requirePositive(full['minDeltaPp'], 'bar.fullDev.minDeltaPp');
  const fullAlpha = requireUnitInterval(full['alpha'], 'bar.fullDev.alpha');
  const fullNetWins = requirePositiveInteger(full['netWins'], 'bar.fullDev.netWins');
  const pairedSliceCny = requirePositive(cost['pairedSliceCny'], 'cost.pairedSliceCny');
  const pairedSliceSafetyCny = requirePositive(cost['pairedSliceSafetyCny'], 'cost.pairedSliceSafetyCny');
  const sliceCapCny = requirePositive(cost['sliceCapCny'], 'cost.sliceCapCny');
  const pairedFullDevCny = requirePositive(cost['pairedFullDevCny'], 'cost.pairedFullDevCny');
  const pairedFullDevSafetyCny = requirePositive(cost['pairedFullDevSafetyCny'], 'cost.pairedFullDevSafetyCny');
  const fullCapCny = requirePositive(cost['fullCapCny'], 'cost.fullCapCny');
  const safetyMultiple = requireNumber(cost['safetyMultiple'], 'cost.safetyMultiple');
  if (safetyMultiple < 1) throw new Error('cost.safetyMultiple must be at least 1');
  return {
    mechanism,
    callsPerQuestion,
    blockMaxChars,
    blockTokensPerQuestion,
    sliceDigest,
    corpusDigest,
    baselineArm,
    sliceN,
    sliceMinDeltaPp,
    alpha,
    minDiscordantNetWins,
    fullDevN,
    fullMinDeltaPp,
    fullAlpha,
    fullNetWins,
    pairedSliceCny,
    pairedSliceSafetyCny,
    sliceCapCny,
    pairedFullDevCny,
    pairedFullDevSafetyCny,
    fullCapCny,
    safetyMultiple,
  };
}

export function loadArtifact(path: string): RebucketArtifact {
  if (!existsSync(path)) throw new Error(`missing frozen slice artifact at ${path}; run pnpm bench:bird:slice-freeze first`);
  return loadRebucketArtifact(path);
}

export interface BirdDevData {
  readonly dataDir: string;
  readonly databasesRoot: string;
  readonly set: QuestionSet;
  readonly tables: ReadonlyMap<string, BirdTable>;
}

export function loadBirdDev(dataDir: string): BirdDevData {
  const questionsFile = join(dataDir, 'dev.json');
  const tablesFile = join(dataDir, 'dev_tables.json');
  if (!existsSync(questionsFile)) throw new Error(`missing ${questionsFile}; run BIRD_SPLIT=dev pnpm bench:bird:fetch first`);
  if (!existsSync(tablesFile)) throw new Error(`missing ${tablesFile}; run BIRD_SPLIT=dev pnpm bench:bird:fetch first`);
  return {
    dataDir,
    databasesRoot: join(dataDir, 'dev_databases'),
    set: loadQuestionSet(questionsFile),
    tables: loadTables(tablesFile),
  };
}

/** Refuse a dev corpus whose recomputed slice, digests or frozen question texts disagree. */
export function verifyFrozenSlice(
  artifact: RebucketArtifact,
  set: QuestionSet,
  tables: ReadonlyMap<string, BirdTable>,
): readonly BirdQuestion[] {
  if (set.digest !== artifact.slice.corpusDigest) {
    throw new Error(`dev corpus digest ${set.digest} does not match the frozen ${artifact.slice.corpusDigest}`);
  }
  const slice = selectSlice(set.questions, tables);
  const digest = sliceDigest(slice);
  if (digest !== artifact.slice.digest) {
    throw new Error(`dev selects slice digest ${digest}, the frozen artifact pins ${artifact.slice.digest}`);
  }
  if (slice.map((question) => question.question_id).join(',') !== artifact.slice.questionIds.join(',')) {
    throw new Error(`dev selects slice ids ${slice.map((question) => question.question_id).join(',')}, the frozen artifact pins ${artifact.slice.questionIds.join(',')}`);
  }
  const byId = new Map(slice.map((question) => [question.question_id, question]));
  for (const frozen of artifact.questions) {
    const question = byId.get(frozen.id) as BirdQuestion;
    const actual = [question.db_id, question.difficulty, question.question, question.evidence, question.SQL].join('\u0000');
    const pinned = [frozen.db, frozen.difficulty, frozen.question, frozen.evidence, frozen.gold].join('\u0000');
    if (actual !== pinned) {
      throw new Error(`frozen question ${String(frozen.id)} disagrees with BIRD dev; refusing to score a different question`);
    }
  }
  return slice;
}

export function questionsForStage(
  stage: StageName,
  set: QuestionSet,
  slice: readonly BirdQuestion[],
  registration: Registration,
): readonly BirdQuestion[] {
  if (stage === 'slice') {
    if (slice.length !== registration.sliceN) {
      throw new Error(`slice holds ${String(slice.length)} questions, the registration pins ${String(registration.sliceN)}`);
    }
    return slice;
  }
  if (set.questions.length !== registration.fullDevN) {
    throw new Error(`dev holds ${String(set.questions.length)} questions, the registration pins ${String(registration.fullDevN)}`);
  }
  return set.questions;
}

/** The registered cost gate: spent + safety-projected stage cost must fit the stage cap. */
export function stageGate(registration: Registration, stage: StageName, spentCny = 0): StageGate {
  const slice = stage === 'slice';
  const projectedCny = slice ? registration.pairedSliceCny : registration.pairedFullDevCny;
  const safetyProjectedCny = slice ? registration.pairedSliceSafetyCny : registration.pairedFullDevSafetyCny;
  const capCny = slice ? registration.sliceCapCny : registration.fullCapCny;
  const questions = slice ? registration.sliceN : registration.fullDevN;
  const allowed = Number.isFinite(spentCny) && spentCny >= 0 && spentCny + safetyProjectedCny <= capCny + 1e-9;
  return {
    stage,
    questions,
    projectedCny,
    safetyProjectedCny,
    capCny,
    spentCny,
    allowed,
    ...(allowed
      ? {}
      : {
          reason: `spent ${String(spentCny)} + safety projection ${formatYuan(safetyProjectedCny)} exceeds the ${formatYuan(capCny)} cap`,
        }),
  };
}

export function schemaOfContext(context: BirdDatabaseContext): PredicateSchema {
  return {
    tables: context.model.tables.map((table) => ({
      name: table.name,
      columns: table.columns.map((column) => ({ name: column.name, type: column.type })),
    })),
  };
}

function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const STOPWORDS = new Set(['of', 'the', 'and', 'or', 'in', 'on', 'to', 'a', 'an', 'is', 'are', 'at', 'by', 'for', 'from', 'with', 'that', 'this', 'it']);

/** Tokens used by the fallback substring lookup: whitespace-separated, wildcard-trimmed, deduped. */
export function groundingTokens(literal: string): readonly string[] {
  const tokens: string[] = [];
  for (const part of literal.split(/\s+/)) {
    const token = part.replace(/^[%_]+|[%_]+$/g, '');
    if (token.length < 2) continue;
    if (STOPWORDS.has(token.toLowerCase())) continue;
    if (tokens.some((seen) => seen.toLowerCase() === token.toLowerCase())) continue;
    tokens.push(token);
  }
  return tokens;
}

function stringsFromRows(rows: readonly (readonly unknown[])[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const value = row[0];
    if (typeof value !== 'string' || value.length === 0 || out.includes(value) || out.length >= MAX_STORED_SPELLINGS) continue;
    out.push(value);
  }
  return out;
}

/**
 * SQLite-backed stored-value lookup: exact lower-case match first, then token substring match.
 *
 * Both queries read distinct non-null text values through `CAST(... AS TEXT)` so the spellings
 * returned are the database's own. Results are memoised per database, table, column and literal
 * (case-insensitive) so repeated evidence values cost one pair of statements.
 */
export function oracleLookup(
  oracle: Pick<Oracle, 'run'>,
  db: string,
  cache: Map<string, readonly string[]> = new Map(),
): StoredLookup {
  return async (table, column, literal) => {
    const key = `${db}\u0000${table}\u0000${column}\u0000${literal.toLowerCase()}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    if (!/[A-Za-z0-9]/.test(literal)) {
      // Wildcards, punctuation-only markers and blank literals cannot name a stored value.
      const none: readonly string[] = [];
      cache.set(key, none);
      return none;
    }
    const text = `CAST(${quoteSqlIdentifier(column)} AS TEXT)`;
    const select = `SELECT DISTINCT ${text} AS value FROM ${quoteSqlIdentifier(table)} WHERE ${quoteSqlIdentifier(column)} IS NOT NULL`;
    const exact = await oracle.run(db, `${select} AND lower(${text}) = lower(${quoteSqlString(literal)}) ORDER BY value LIMIT ${MAX_STORED_SPELLINGS}`);
    let spellings = exact.ok ? stringsFromRows(exact.rows) : [];
    if (spellings.length === 0) {
      const tokens = groundingTokens(literal);
      if (tokens.length > 0) {
        const match = tokens.map((token) => `instr(lower(${text}), lower(${quoteSqlString(token)})) > 0`).join(' OR ');
        const fuzzy = await oracle.run(db, `${select} AND (${match}) ORDER BY LENGTH(${text}), value LIMIT ${MAX_STORED_SPELLINGS}`);
        spellings = fuzzy.ok ? stringsFromRows(fuzzy.rows) : [];
      }
    }
    cache.set(key, spellings);
    return spellings;
  };
}

function zeroTokens(): { promptTokens: number; completionTokens: number; cachedPromptTokens: number } {
  return { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 };
}

function accumulate(target: { promptTokens: number; completionTokens: number; cachedPromptTokens: number }, usage: LlmUsage | undefined): void {
  if (usage === undefined) return;
  target.promptTokens += usage.promptTokens;
  target.completionTokens += usage.completionTokens;
  target.cachedPromptTokens += usage.cachedPromptTokens ?? 0;
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function outcomeOf(
  goldRows: readonly (readonly unknown[])[],
  sql: string,
  execution: BirdExecution | undefined,
): PredicateCaseOutcome {
  if (sql === '') return { sql: undefined, ok: false, reason: 'no-sql' };
  const run = execution as BirdExecution;
  if (!run.ok) {
    return { sql, ok: false, reason: 'sql-error', ...(run.error === undefined ? {} : { error: run.error }) };
  }
  const reason = judgeOfficial(goldRows, run.rows ?? []);
  return { sql, ok: reason === 'match', reason };
}

function summarizeCases(cases: readonly PredicateCase[], questions: number, unjudgeable: number): PredicateMetrics {
  let baselinePassed = 0;
  let treatmentPassed = 0;
  let onlyBaseline = 0;
  let onlyTreatment = 0;
  let bothCorrect = 0;
  let bothWrong = 0;
  let blocks = 0;
  for (const entry of cases) {
    if (entry.block.length > 0) blocks += 1;
    if (entry.a.ok) baselinePassed += 1;
    if (entry.b.ok) treatmentPassed += 1;
    if (entry.a.ok && entry.b.ok) bothCorrect += 1;
    else if (entry.a.ok) onlyBaseline += 1;
    else if (entry.b.ok) onlyTreatment += 1;
    else bothWrong += 1;
  }
  const judged = cases.length;
  return {
    questions,
    judged,
    unjudgeable,
    baselinePassed,
    treatmentPassed,
    baselineExPct: judged === 0 ? 0 : roundTwo((baselinePassed / judged) * 100),
    treatmentExPct: judged === 0 ? 0 : roundTwo((treatmentPassed / judged) * 100),
    deltaPp: judged === 0 ? 0 : roundTwo(((treatmentPassed - baselinePassed) / judged) * 100),
    onlyBaseline,
    onlyTreatment,
    bothCorrect,
    bothWrong,
    netWins: onlyTreatment - onlyBaseline,
    p: mcnemarExact(onlyTreatment, onlyBaseline),
    blocks,
    emptyBlocks: judged - blocks,
  };
}

/** The registered bar: stage delta threshold plus exact McNemar below alpha. */
export function decidePredicateVerdict(
  stage: StageName,
  metrics: PredicateMetrics,
  registration: Registration,
): { readonly verdict: 'supported' | 'not-supported'; readonly reasons: readonly string[] } {
  const minDelta = stage === 'slice' ? registration.sliceMinDeltaPp : registration.fullMinDeltaPp;
  const alpha = stage === 'slice' ? registration.alpha : registration.fullAlpha;
  const reasons: string[] = [];
  if (!(metrics.deltaPp >= minDelta)) reasons.push(`delta ${String(metrics.deltaPp)}pp is below +${String(minDelta)}pp`);
  if (!(metrics.p < alpha)) reasons.push(`exact McNemar p=${String(metrics.p)} is not below ${String(alpha)}`);
  return { verdict: reasons.length === 0 ? 'supported' : 'not-supported', reasons };
}

/** Run the paired baseline/treatment arm and build the registered report. */
export async function runPredicateArm(options: PredicateRunOptions): Promise<PredicateReport> {
  const contexts = new Map(options.contexts.map((context) => [context.db, context]));
  const schemas = new Map<string, PredicateSchema>();
  for (const context of options.contexts) schemas.set(context.db, schemaOfContext(context));

  const goldRows = new Map<number, readonly (readonly unknown[])[]>();
  const unjudgeable: number[] = [];
  for (const question of options.questions) {
    const executed = await options.execute(question.db_id, question.SQL);
    if (executed.ok) goldRows.set(question.question_id, executed.rows ?? []);
    else unjudgeable.push(question.question_id);
  }

  const tokensA = zeroTokens();
  const tokensB = zeroTokens();
  const metered = (target: { promptTokens: number; completionTokens: number; cachedPromptTokens: number }): LlmProvider => ({
    id: options.provider.id,
    model: options.provider.model,
    complete: async (request, callOptions) => {
      const response = await options.provider.complete(request, callOptions);
      accumulate(target, response.usage);
      return response;
    },
  });
  const providerA = metered(tokensA);
  const providerB = metered(tokensB);
  const scored = options.questions.filter((question) => goldRows.has(question.question_id));

  const completed = await mapPool(scored, options.concurrency ?? 4, async (question) => {
    const context = contexts.get(question.db_id);
    const schema = schemas.get(question.db_id);
    if (context === undefined || schema === undefined) throw new Error(`no schema context for database ${question.db_id}`);
    const block = await buildPredicateBlock({
      evidence: question.evidence,
      schema,
      lookup: (table, column, literal) => options.lookup(question.db_id, table, column, literal),
    });
    const replyA = await providerA.complete({ messages: birdSchemaPrompt(question, context), temperature: 0, purpose: 'generate' });
    const sqlA = extractSql(replyA.text);
    const executionA = sqlA === '' ? undefined : await options.execute(question.db_id, sqlA);
    const replyB = await providerB.complete({ messages: birdPredicatePrompt(question, context, block), temperature: 0, purpose: 'generate' });
    const sqlB = extractSql(replyB.text);
    const executionB = sqlB === '' ? undefined : await options.execute(question.db_id, sqlB);
    const gold = goldRows.get(question.question_id) as readonly (readonly unknown[])[];
    return {
      id: question.question_id,
      db: question.db_id,
      difficulty: question.difficulty,
      block,
      blockChars: block.length,
      a: outcomeOf(gold, sqlA, executionA),
      b: outcomeOf(gold, sqlB, executionB),
    } satisfies PredicateCase;
  });
  const cases = completed.slice().sort((left, right) => left.id - right.id);
  const metrics = summarizeCases(cases, options.questions.length, unjudgeable.length);
  const decision = decidePredicateVerdict(options.stage, metrics, options.registration);
  const baselineCny = billOf(options.provider.model, tokensA);
  const treatmentCny = billOf(options.provider.model, tokensB);
  const totalCny = baselineCny === undefined || treatmentCny === undefined ? null : roundFour(baselineCny + treatmentCny);
  return {
    generatedAt: (options.now ?? (() => new Date().toISOString()))(),
    mechanism: MECHANISM_ID,
    stage: options.stage,
    model: options.provider.model,
    provider: options.provider.id,
    protocol: {
      arms: 'baseline schema prompt vs identical prompt plus deterministic evidence-grounded predicate block; one call per arm, temperature 0, no repair',
      temperature: 0,
      callsPerQuestion: options.registration.callsPerQuestion,
      blockMaxChars: options.registration.blockMaxChars,
      blockTokensPerQuestion: options.registration.blockTokensPerQuestion,
      sliceMinDeltaPp: options.registration.sliceMinDeltaPp,
      fullMinDeltaPp: options.registration.fullMinDeltaPp,
      alpha: options.registration.alpha,
      minDiscordantNetWins: options.registration.minDiscordantNetWins,
    },
    slice: {
      digest: options.registration.sliceDigest,
      corpusDigest: options.registration.corpusDigest,
      sliceN: options.registration.sliceN,
      fullDevN: options.registration.fullDevN,
      questionIds: options.questions.map((question) => question.question_id),
    },
    gate: options.gate,
    metrics,
    verdict: decision.verdict,
    reasons: decision.reasons,
    tokens: { baseline: tokensA, treatment: tokensB },
    cost: {
      baselineCny: baselineCny === undefined ? null : roundFour(baselineCny),
      treatmentCny: treatmentCny === undefined ? null : roundFour(treatmentCny),
      totalCny,
      spentCny: options.gate.spentCny,
      cumulativeCny: totalCny === null ? null : roundFour(options.gate.spentCny + totalCny),
    },
    unjudgeable,
    cases,
  };
}

export function parseArgs(argv: readonly string[]): PredicateArgs {
  let stage: string | undefined;
  let spentCny = 0;
  let sliceCleared = false;
  let prearm = DEFAULT_PREARM;
  let artifact = DEFAULT_ARTIFACT;
  let out = DEFAULT_OUT;
  let dataDir: string | undefined;
  let concurrency = 4;
  const valueAfter = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--stage':
        stage = valueAfter(flag, index);
        index += 1;
        break;
      case '--spent': {
        const raw = valueAfter(flag, index);
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) throw new Error(`--spent must be a non-negative number of yuan, got ${raw}`);
        spentCny = value;
        index += 1;
        break;
      }
      case '--slice-cleared':
        sliceCleared = true;
        break;
      case '--prearm':
        prearm = valueAfter(flag, index);
        index += 1;
        break;
      case '--artifact':
        artifact = valueAfter(flag, index);
        index += 1;
        break;
      case '--out':
        out = valueAfter(flag, index);
        index += 1;
        break;
      case '--data-dir':
        dataDir = valueAfter(flag, index);
        index += 1;
        break;
      case '--concurrency': {
        const raw = valueAfter(flag, index);
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) throw new Error(`--concurrency must be a positive integer, got ${raw}`);
        concurrency = value;
        index += 1;
        break;
      }
      default:
        throw new Error(`unrecognized argument: ${flag}`);
    }
  }
  if (stage === undefined) throw new Error(`--stage is required: one of ${STAGES.join(', ')}`);
  if (!(STAGES as readonly string[]).includes(stage)) throw new Error(`--stage must be one of ${STAGES.join(', ')}, got ${stage}`);
  return {
    stage: stage as StageName,
    spentCny,
    sliceCleared,
    prearm,
    artifact,
    out,
    ...(dataDir === undefined ? {} : { dataDir }),
    concurrency,
  };
}

/** The provider this file talks to, or a refusal naming the missing environment variable. */
export function providerFromEnv(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): LlmProvider {
  const apiKey = env.LLM_API_KEY ?? env.DEEPSEEK_API_KEY ?? '';
  if (apiKey === '') {
    throw new Error('predicate arm: no key. Set LLM_API_KEY (preferred) or DEEPSEEK_API_KEY in the environment, never in the repository');
  }
  return createHttpProvider({
    baseUrl: env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey,
    model: env.LLM_MODEL ?? 'deepseek-chat',
    retries: 3,
    timeoutMs: 120_000,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
}

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

/** Data-directory precedence for the CLI: explicit dependency, flag, environment, default cache. */
export function resolveDataDir(
  depsDataDir: string | undefined,
  argsDataDir: string | undefined,
  envDataDir: string | undefined,
): string {
  return resolvePath(depsDataDir ?? argsDataDir ?? envDataDir ?? join(ROOT, DEFAULT_DATA_DIR));
}

export async function main(argv: readonly string[], deps: PredicateDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const env = deps.env ?? process.env;
  const args = parseArgs(argv);
  if (args.stage !== 'slice' && !args.sliceCleared) {
    log(`REFUSED: stage ${args.stage} requires --slice-cleared, which is recorded only after the slice cleared the +${String(SLICE_BAR_PP)}pp bar`);
    return 4;
  }
  const expected = deps.expectedDigests ?? DEFAULT_EXPECTED_DIGESTS;
  const registration = loadRegistration(resolvePath(deps.prearm ?? args.prearm), expected);
  const artifact = loadArtifact(resolvePath(deps.artifact ?? args.artifact));
  if (artifact.slice.digest !== registration.sliceDigest || artifact.slice.corpusDigest !== registration.corpusDigest) {
    throw new Error(
      `frozen slice artifact digest ${artifact.slice.digest}/${artifact.slice.corpusDigest} disagrees with the pre-registration ${registration.sliceDigest}/${registration.corpusDigest}`,
    );
  }
  const gate = stageGate(registration, args.stage, args.spentCny);
  if (!gate.allowed) {
    log(`REFUSED: ${args.stage} stage ${gate.reason as string}`);
    return 4;
  }
  const dataDir = resolveDataDir(deps.dataDir, args.dataDir, env.BIRD_DATA_DIR);
  const dev = loadBirdDev(dataDir);
  const slice = verifyFrozenSlice(artifact, dev.set, dev.tables);
  const questions = questionsForStage(args.stage, dev.set, slice, registration);
  const databases = [...new Set(questions.map((question) => question.db_id))].sort();
  const contexts = contextsFor(databases, dev.tables, dev.databasesRoot);
  const provider = deps.provider ?? providerFromEnv(env, deps.fetch);
  const oracle = createOracle(deps.oracleScript ?? join(ROOT, 'eval/bird/oracle.py'), dev.databasesRoot);
  try {
    const cache = new Map<string, readonly string[]>();
    const lookups = new Map<string, StoredLookup>(databases.map((db) => [db, oracleLookup(oracle, db, cache)]));
    log(
      `predicate arm: stage ${args.stage}, ${String(questions.length)} question(s), ${String(databases.length)} database(s), ${provider.model}; ` +
        `projection ${formatYuan(gate.projectedCny)} (safety ${formatYuan(gate.safetyProjectedCny)}, cap ${formatYuan(gate.capCny)}, spent ${formatYuan(gate.spentCny)})`,
    );
    const report = await runPredicateArm({
      stage: args.stage,
      provider,
      registration,
      questions,
      contexts,
      gate,
      lookup: (db, table, column, literal) => (lookups.get(db) as StoredLookup)(table, column, literal),
      execute: async (db, sql): Promise<BirdExecution> => {
        const result: OracleResult = await oracle.run(db, sql);
        return result.ok ? { ok: true, rows: result.rows } : { ok: false, error: result.error as string };
      },
      concurrency: args.concurrency,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    const out = resolvePath(deps.out ?? args.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    log(
      `predicate arm: baseline ${String(report.metrics.baselineExPct)}% (${String(report.metrics.baselinePassed)}/${String(report.metrics.judged)}), ` +
        `treatment ${String(report.metrics.treatmentExPct)}% (${String(report.metrics.treatmentPassed)}/${String(report.metrics.judged)}), ` +
        `delta ${String(report.metrics.deltaPp)}pp, p=${String(report.metrics.p)}, verdict ${report.verdict}`,
    );
    for (const reason of report.reasons) log(`  not supported: ${reason}`);
    log(`  bill ${report.cost.totalCny === null ? 'unpriced' : formatYuan(report.cost.totalCny)}`);
    log(`  wrote ${out}`);
    return 0;
  } finally {
    await oracle.close();
  }
}

export async function runCli(deps: PredicateDeps = {}): Promise<number> {
  try {
    return await main(process.argv.slice(2), deps);
  } catch (error) {
    console.error(`predicate arm: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => runCli());
