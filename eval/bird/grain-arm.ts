/**
 * Pre-registered BIRD semantic-grain arm (round 478).
 *
 * The semantic layer's first requirement of any model is the grain of each table: the column set
 * that uniquely identifies one row, plus which columns may be NULL. BIRD's schema card gives a
 * model typed columns, prose descriptions and value examples, and never states either fact. The
 * pre-registered mechanism `semantic-grain-card` appends one deterministic block, derived from
 * the stored SQLite database with zero model calls, that states per table the row count, the grain
 * (a unique single column, or the smallest unique column combination when none is unique) and the
 * nullable columns.
 *
 * This module implements only that mechanism. The 60-question frozen slice (`bird-slice-60.json`)
 * is asked twice per question with the same model at temperature zero, one call each: the baseline
 * is the round-452 schema prompt and the treatment is the identical prompt with the grain block
 * inserted after the schema and before the question. Answers execute through `eval/bird/oracle.py`
 * and are judged with `judgeOfficial`; the verdict is the registered delta bar plus the exact
 * two-sided McNemar test. The slice is capped at CNY 1.00 and the full dev split needs
 * `--slice-cleared` and fits spent + 1.5 x projected inside CNY 10.00; both gates refuse before
 * any call.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, LlmUsage } from '@agentix-e/nl2charts-ai';
import { judgeOfficial, mcnemarExact } from '@agentix-e/nl2charts-devkit';
import type { MatchReason } from '@agentix-e/nl2charts-devkit';
import type { SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { loadArtifact, loadBirdDev, verifyFrozenSlice } from './predicate-arm.js';
import type { BirdDevData, ExpectedDigests } from './predicate-arm.js';
import { FROZEN_CORPUS_DIGEST, FROZEN_SLICE_DIGEST } from './slice-freeze.js';
import { createOracle } from './oracle.js';
import type { Oracle, OracleResult } from './oracle.js';
import { birdGrainPrompt, birdSchemaPrompt, contextsFor, mapPool } from '../semantic-bird.js';
import type { BirdDatabaseContext, BirdExecution } from '../semantic-bird.js';
import type { BirdQuestion } from './data.js';
import { extractSql } from '../semantic-bench.js';
import { billOf, formatYuan } from '../price.js';
import { runIfEntry } from '../graph/entry.js';
import { ROOT } from '../run.js';

export const STAGES = ['slice', 'full-dev'] as const;
export type StageName = (typeof STAGES)[number];

export const MECHANISM_ID = 'semantic-grain-card';
export const DEFAULT_PREARM = 'eval/prearms/bird-semantic-grain.json';
export const DEFAULT_ARTIFACT = 'eval/baseline/bird-slice-60.json';
export const DEFAULT_OUT = 'eval/out/grain-arm.json';
export const DEFAULT_DATA_DIR = 'eval/.cache/bird/dev/dev_20240627';

/** How many nullable columns one rendered line lists before it adds a count. */
export const MAX_NULLABLE = 8;
/** How many composite-grain candidate columns one table may probe. */
export const MAX_GRAIN_CANDIDATES = 6;

export const GRAIN_HEADER =
  'Semantic grain (derived from the stored database: row count; the column set that uniquely identifies one row; columns that can be NULL):';

export type GrainQuery = (sql: string) => Promise<OracleResult>;

export interface GrainTable {
  readonly table: string;
  readonly rows: number;
  readonly grain: readonly string[];
  readonly nullable: readonly string[];
}

export interface GrainBlock {
  readonly db: string;
  readonly block: string;
  readonly chars: number;
  readonly tables: readonly GrainTable[];
}

export interface GrainRegistration {
  readonly mechanism: string;
  readonly arm: string;
  readonly baselineArm: string;
  readonly callsPerQuestion: number;
  readonly blockMaxChars: number;
  readonly blockTokensPerQuestion: number;
  readonly sliceDigest: string;
  readonly corpusDigest: string;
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

export interface GrainGate {
  readonly stage: StageName;
  readonly questions: number;
  readonly projectedCny: number;
  readonly safetyProjectedCny: number;
  readonly capCny: number;
  readonly spentCny: number;
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface GrainTokens {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
}

export interface GrainCaseOutcome {
  readonly sql: string | undefined;
  readonly ok: boolean;
  readonly reason: MatchReason | 'sql-error' | 'no-sql';
  readonly error?: string;
}

export interface GrainCase {
  readonly id: number;
  readonly db: string;
  readonly difficulty: string;
  readonly blockChars: number;
  readonly a: GrainCaseOutcome;
  readonly b: GrainCaseOutcome;
}

export interface GrainMetrics {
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
  readonly avgBlockChars: number;
}

export interface GrainReport {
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
  readonly gate: GrainGate;
  readonly grain: readonly GrainBlock[];
  readonly metrics: GrainMetrics;
  readonly verdict: 'supported' | 'not-supported';
  readonly reasons: readonly string[];
  readonly tokens: { readonly baseline: GrainTokens; readonly treatment: GrainTokens };
  readonly cost: {
    readonly baselineCny: number | null;
    readonly treatmentCny: number | null;
    readonly totalCny: number | null;
    readonly spentCny: number;
    readonly cumulativeCny: number | null;
  };
  readonly unjudgeable: readonly number[];
  readonly cases: readonly GrainCase[];
}

export interface GrainRunOptions {
  readonly stage: StageName;
  readonly provider: LlmProvider;
  readonly registration: GrainRegistration;
  readonly questions: readonly BirdQuestion[];
  readonly contexts: readonly BirdDatabaseContext[];
  readonly gate: GrainGate;
  readonly run: (db: string, sql: string) => Promise<OracleResult>;
  readonly execute: (db: string, sql: string) => Promise<BirdExecution>;
  readonly concurrency?: number;
  readonly now?: () => string;
}

export interface GrainArgs {
  readonly stage: StageName;
  readonly spentCny: number;
  readonly sliceCleared: boolean;
  readonly prearm: string;
  readonly artifact: string;
  readonly out: string;
  readonly dataDir?: string;
  readonly concurrency: number;
}

export interface GrainDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly provider?: LlmProvider;
  readonly fetch?: typeof fetch;
  readonly dataDir?: string;
  readonly prearm?: string;
  readonly artifact?: string;
  readonly out?: string;
  readonly oracleScript?: string;
  readonly run?: (db: string, sql: string) => Promise<OracleResult>;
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

function requirePositive(value: unknown, label: string): number {
  const parsed = requireNumber(value, label);
  if (parsed <= 0) throw new Error(`${label} must be a positive number`);
  return parsed;
}

function requirePositiveInteger(value: unknown, label: string): number {
  const parsed = requireNumber(value, label);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function requireUnitInterval(value: unknown, label: string): number {
  const parsed = requireNumber(value, label);
  if (!(parsed > 0 && parsed < 1)) throw new Error(`${label} must be between 0 and 1`);
  return parsed;
}

/** Read and validate the committed registration; a drifted field refuses before any call. */
export function loadGrainRegistration(
  path: string,
  expected: ExpectedDigests = { sliceDigest: FROZEN_SLICE_DIGEST, corpusDigest: FROZEN_CORPUS_DIGEST },
): GrainRegistration {
  if (!existsSync(path)) throw new Error(`missing semantic-grain registration at ${path}`);
  const raw = requireObject(JSON.parse(readFileSync(path, 'utf8')), 'semantic-grain registration');
  const mechanism = requireString(raw.mechanism, 'mechanism');
  if (mechanism !== MECHANISM_ID) throw new Error(`registration mechanism '${mechanism}' is not '${MECHANISM_ID}'`);
  const sliceDigest = requireString(raw.sliceDigest, 'sliceDigest');
  const corpusDigest = requireString(raw.corpusDigest, 'corpusDigest');
  if (sliceDigest !== expected.sliceDigest) throw new Error(`registration sliceDigest ${sliceDigest} disagrees with the frozen slice ${expected.sliceDigest}`);
  if (corpusDigest !== expected.corpusDigest) throw new Error(`registration corpusDigest ${corpusDigest} disagrees with the frozen corpus ${expected.corpusDigest}`);
  return {
    mechanism,
    arm: requireString(raw.arm, 'arm'),
    baselineArm: requireString(raw.baselineArm, 'baselineArm'),
    callsPerQuestion: requirePositiveInteger(raw.callsPerQuestion, 'callsPerQuestion'),
    blockMaxChars: requirePositiveInteger(raw.blockMaxChars, 'blockMaxChars'),
    blockTokensPerQuestion: requirePositiveInteger(raw.blockTokensPerQuestion, 'blockTokensPerQuestion'),
    sliceDigest,
    corpusDigest,
    sliceN: requirePositiveInteger(raw.sliceN, 'sliceN'),
    sliceMinDeltaPp: requirePositive(raw.sliceMinDeltaPp, 'sliceMinDeltaPp'),
    alpha: requireUnitInterval(raw.alpha, 'alpha'),
    minDiscordantNetWins: requirePositiveInteger(raw.minDiscordantNetWins, 'minDiscordantNetWins'),
    fullDevN: requirePositiveInteger(raw.fullDevN, 'fullDevN'),
    fullMinDeltaPp: requirePositive(raw.fullMinDeltaPp, 'fullMinDeltaPp'),
    fullAlpha: requireUnitInterval(raw.fullAlpha, 'fullAlpha'),
    fullNetWins: requirePositiveInteger(raw.fullNetWins, 'fullNetWins'),
    pairedSliceCny: requirePositive(raw.pairedSliceCny, 'pairedSliceCny'),
    pairedSliceSafetyCny: requirePositive(raw.pairedSliceSafetyCny, 'pairedSliceSafetyCny'),
    sliceCapCny: requirePositive(raw.sliceCapCny, 'sliceCapCny'),
    pairedFullDevCny: requirePositive(raw.pairedFullDevCny, 'pairedFullDevCny'),
    pairedFullDevSafetyCny: requirePositive(raw.pairedFullDevSafetyCny, 'pairedFullDevSafetyCny'),
    fullCapCny: requirePositive(raw.fullCapCny, 'fullCapCny'),
    safetyMultiple: requirePositive(raw.safetyMultiple, 'safetyMultiple'),
  };
}

/** The registered cost gate: spent + safety-projected stage cost must fit the stage cap. */
export function grainGate(registration: GrainRegistration, stage: StageName, spentCny = 0): GrainGate {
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

/** A column name quoted for SQLite. */
export function escapeIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** One scan that yields the row count, null count and distinct count of every column. */
export function statsSql(table: string, columns: readonly string[]): string {
  const parts = ['COUNT(*)'];
  for (const column of columns) {
    const id = escapeIdent(column);
    parts.push(`SUM(CASE WHEN ${id} IS NULL THEN 1 ELSE 0 END)`, `COUNT(DISTINCT ${id})`);
  }
  return `SELECT ${parts.join(', ')} FROM ${escapeIdent(table)}`;
}

/** Whether a column name reads as an identifier (`id`, `raceId`, `player_api_id`, `uuid`, `code`). */
export function idLike(column: string): boolean {
  return column === 'id' || column === 'uuid' || column === 'code' || /[a-z0-9]Id$/.test(column) || /_id$/i.test(column);
}

/** The columns a composite grain may be built from, in schema order, capped. */
export function compositeCandidates(columns: readonly string[], fkColumns: readonly string[]): readonly string[] {
  const suffix = /(^|[^a-z])(id|lap|stop|number|code|uuid|format|part|seq|sequence)$/;
  const out: string[] = [];
  for (const column of columns) {
    if (fkColumns.includes(column) || idLike(column) || suffix.test(column.toLowerCase())) {
      if (!out.includes(column)) out.push(column);
    }
  }
  return out.slice(0, MAX_GRAIN_CANDIDATES);
}

/** The single unique column that names the grain: an identifier-shaped one first, else the first. */
export function pickSingleGrain(columns: readonly string[], distinct: ReadonlyMap<string, number>, rows: number): string | undefined {
  if (rows <= 0) return undefined;
  const unique = columns.filter((column) => distinct.get(column) === rows);
  if (unique.length === 0) return undefined;
  return unique.find(idLike) ?? unique[0];
}

/** Every combination of `size` items, in schema order. */
function combinations(items: readonly string[], size: number): readonly (readonly string[])[] {
  const out: string[][] = [];
  const pick = (start: number, chosen: string[]): void => {
    if (chosen.length === size) {
      out.push([...chosen]);
      return;
    }
    for (let index = start; index <= items.length - (size - chosen.length); index += 1) {
      chosen.push(items[index] as string);
      pick(index + 1, chosen);
      chosen.pop();
    }
  };
  pick(0, []);
  return out;
}

/** The grain, row count and nullable columns of one table, read from the stored database. */
export async function grainForTable(
  table: string,
  columns: readonly string[],
  fkColumns: readonly string[],
  query: GrainQuery,
): Promise<GrainTable> {
  const stats = await query(statsSql(table, columns));
  if (!stats.ok) throw new Error(`grain query failed on ${table}: ${stats.error ?? 'unknown error'}`);
  const row = stats.rows[0] ?? [];
  const rows = Number(row[0] ?? 0);
  const nullable: string[] = [];
  const distinct = new Map<string, number>();
  columns.forEach((column, index) => {
    if (Number(row[1 + 2 * index] ?? 0) > 0) nullable.push(column);
    distinct.set(column, Number(row[2 + 2 * index] ?? 0));
  });
  let grain: readonly string[] = [];
  const single = pickSingleGrain(columns, distinct, rows);
  if (single !== undefined) {
    grain = [single];
  } else if (rows > 0) {
    const candidates = compositeCandidates(columns, fkColumns);
    outer: for (const size of [2, 3]) {
      for (const combo of combinations(candidates, size)) {
        const select = combo.map(escapeIdent).join(', ');
        const counted = await query(`SELECT COUNT(*) FROM (SELECT DISTINCT ${select} FROM ${escapeIdent(table)})`);
        if (!counted.ok) throw new Error(`grain query failed on ${table}: ${counted.error ?? 'unknown error'}`);
        if (Number(counted.rows[0]?.[0] ?? -1) === rows) {
          grain = combo;
          break outer;
        }
      }
    }
  }
  return { table, rows, grain, nullable };
}

/** One rendered line of the semantic-grain block. */
export function renderGrainTable(table: GrainTable): string {
  const grain = table.grain.length === 0 ? 'none' : table.grain.length === 1 ? (table.grain[0] as string) : `(${table.grain.join(', ')})`;
  const listed = table.nullable.slice(0, MAX_NULLABLE);
  const extra = table.nullable.length - listed.length;
  const nullable = listed.length === 0 ? 'none' : `${listed.join(', ')}${extra > 0 ? ` (+${String(extra)} more)` : ''}`;
  return `- ${table.table}: ${String(table.rows)} rows; grain: ${grain}; nullable: ${nullable}`;
}

/** The deterministic semantic-grain block of one database. */
export async function buildGrainBlock(db: string, model: SemanticModel, query: GrainQuery): Promise<GrainBlock> {
  const fkByTable = new Map<string, string[]>();
  const add = (table: string, column: string): void => {
    const list = fkByTable.get(table);
    if (list === undefined) fkByTable.set(table, [column]);
    else if (!list.includes(column)) list.push(column);
  };
  for (const relationship of model.relationships) {
    add(relationship.from, relationship.on.from);
    add(relationship.to, relationship.on.to);
  }
  const tables: GrainTable[] = [];
  for (const table of model.tables) {
    const columns = table.columns.map((column) => column.name);
    tables.push(await grainForTable(table.name, columns, fkByTable.get(table.name) ?? [], query));
  }
  const lines = [GRAIN_HEADER, ...tables.map(renderGrainTable)];
  const block = lines.join('\n');
  return { db, block, chars: block.length, tables };
}

function zeroTokens(): GrainTokens {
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

/** The metered provider wrapper: same calls, token usage accumulated into `target`. */
function metered(provider: LlmProvider, target: { promptTokens: number; completionTokens: number; cachedPromptTokens: number }): LlmProvider {
  return {
    id: provider.id,
    model: provider.model,
    complete: async (request, callOptions) => {
      const response = await provider.complete(request, callOptions);
      accumulate(target, response.usage);
      return response;
    },
  };
}

function outcomeOf(goldRows: readonly (readonly unknown[])[], sql: string, execution: BirdExecution | undefined): GrainCaseOutcome {
  if (sql === '') return { sql: undefined, ok: false, reason: 'no-sql' };
  const run = execution as BirdExecution;
  if (!run.ok) {
    return { sql, ok: false, reason: 'sql-error', ...(run.error === undefined ? {} : { error: run.error }) };
  }
  const reason = judgeOfficial(goldRows, run.rows ?? []);
  return { sql, ok: reason === 'match', reason };
}

function summarizeCases(cases: readonly GrainCase[], questions: number, unjudgeable: number): GrainMetrics {
  let baselinePassed = 0;
  let treatmentPassed = 0;
  let onlyBaseline = 0;
  let onlyTreatment = 0;
  let bothCorrect = 0;
  let bothWrong = 0;
  let blocks = 0;
  let blockChars = 0;
  for (const entry of cases) {
    if (entry.blockChars > 0) blocks += 1;
    blockChars += entry.blockChars;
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
    avgBlockChars: judged === 0 ? 0 : Math.round(blockChars / judged),
  };
}

/** The registered bar: stage delta threshold plus exact McNemar below alpha. */
export function decideGrainVerdict(
  stage: StageName,
  metrics: GrainMetrics,
  registration: GrainRegistration,
): { readonly verdict: 'supported' | 'not-supported'; readonly reasons: readonly string[] } {
  const minDelta = stage === 'slice' ? registration.sliceMinDeltaPp : registration.fullMinDeltaPp;
  const alpha = stage === 'slice' ? registration.alpha : registration.fullAlpha;
  const reasons: string[] = [];
  if (!(metrics.deltaPp >= minDelta)) reasons.push(`delta ${String(metrics.deltaPp)}pp is below +${String(minDelta)}pp`);
  if (!(metrics.p < alpha)) reasons.push(`exact McNemar p=${String(metrics.p)} is not below ${String(alpha)}`);
  return { verdict: reasons.length === 0 ? 'supported' : 'not-supported', reasons };
}

/** Run the paired schema / schema+grain arm and build the registered report. */
export async function runGrainArm(options: GrainRunOptions): Promise<GrainReport> {
  const contexts = new Map(options.contexts.map((context) => [context.db, context]));
  const databases = [...new Set(options.questions.map((question) => question.db_id))].sort();
  const grain: GrainBlock[] = [];
  const state = new Map<string, { context: BirdDatabaseContext; block: GrainBlock }>();
  for (const db of databases) {
    const context = contexts.get(db);
    if (context === undefined) throw new Error(`no schema context for database ${db}`);
    const block = await buildGrainBlock(db, context.model, (sql) => options.run(db, sql));
    grain.push(block);
    state.set(db, { context, block });
  }

  const goldRows = new Map<number, readonly (readonly unknown[])[]>();
  const unjudgeable: number[] = [];
  for (const question of options.questions) {
    const executed = await options.execute(question.db_id, question.SQL);
    if (executed.ok) goldRows.set(question.question_id, executed.rows ?? []);
    else unjudgeable.push(question.question_id);
  }

  const tokensA = zeroTokens();
  const tokensB = zeroTokens();
  const providerA = metered(options.provider, tokensA);
  const providerB = metered(options.provider, tokensB);
  const scored = options.questions.filter((question) => goldRows.has(question.question_id));

  const completed = await mapPool(scored, options.concurrency ?? 4, async (question) => {
    const entry = state.get(question.db_id) as { context: BirdDatabaseContext; block: GrainBlock };
    const { context, block } = entry;
    const replyA = await providerA.complete({ messages: birdSchemaPrompt(question, context), temperature: 0, purpose: 'generate' });
    const sqlA = extractSql(replyA.text);
    const executionA = sqlA === '' ? undefined : await options.execute(question.db_id, sqlA);
    const replyB = await providerB.complete({ messages: birdGrainPrompt(question, context, block.block), temperature: 0, purpose: 'generate' });
    const sqlB = extractSql(replyB.text);
    const executionB = sqlB === '' ? undefined : await options.execute(question.db_id, sqlB);
    const gold = goldRows.get(question.question_id) as readonly (readonly unknown[])[];
    return {
      id: question.question_id,
      db: question.db_id,
      difficulty: question.difficulty,
      blockChars: block.chars,
      a: outcomeOf(gold, sqlA, executionA),
      b: outcomeOf(gold, sqlB, executionB),
    } satisfies GrainCase;
  });
  const cases = completed.slice().sort((left, right) => left.id - right.id);
  const metrics = summarizeCases(cases, options.questions.length, unjudgeable.length);
  const decision = decideGrainVerdict(options.stage, metrics, options.registration);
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
      arms: 'baseline schema prompt vs identical prompt plus deterministic semantic-grain block; one call per arm, temperature 0, no repair',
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
    grain,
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

export function parseArgs(argv: readonly string[]): GrainArgs {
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

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

export function resolveDataDir(depsDataDir: string | undefined, argsDataDir: string | undefined, envDataDir: string | undefined): string {
  return resolvePath(depsDataDir ?? argsDataDir ?? envDataDir ?? join(ROOT, DEFAULT_DATA_DIR));
}

/** The HTTP provider this arm talks to, or a refusal naming the missing key. */
export function grainProviderFromEnv(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): LlmProvider {
  const apiKey = env.LLM_API_KEY ?? env.DEEPSEEK_API_KEY ?? '';
  if (apiKey === '') {
    throw new Error('grain arm: no key. Set LLM_API_KEY (preferred) or DEEPSEEK_API_KEY in the environment, never in the repository');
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

export async function main(argv: readonly string[], deps: GrainDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const env = deps.env ?? process.env;
  const args = parseArgs(argv);
  if (args.stage !== 'slice' && !args.sliceCleared) {
    log(`REFUSED: stage ${args.stage} requires --slice-cleared, which is recorded only after the slice cleared its registered bar`);
    return 4;
  }
  const expected = deps.expectedDigests ?? { sliceDigest: FROZEN_SLICE_DIGEST, corpusDigest: FROZEN_CORPUS_DIGEST };
  const registration = loadGrainRegistration(resolvePath(deps.prearm ?? args.prearm), expected);
  const artifact = loadArtifact(resolvePath(deps.artifact ?? args.artifact));
  if (artifact.slice.digest !== registration.sliceDigest || artifact.slice.corpusDigest !== registration.corpusDigest) {
    throw new Error(
      `frozen slice artifact digest ${artifact.slice.digest}/${artifact.slice.corpusDigest} disagrees with the pre-registration ${registration.sliceDigest}/${registration.corpusDigest}`,
    );
  }
  const gate = grainGate(registration, args.stage, args.spentCny);
  if (!gate.allowed) {
    log(`REFUSED: ${args.stage} stage ${gate.reason as string}`);
    return 4;
  }
  const dataDir = resolveDataDir(deps.dataDir, args.dataDir, env.BIRD_DATA_DIR);
  const dev: BirdDevData = loadBirdDev(dataDir);
  const slice = verifyFrozenSlice(artifact, dev.set, dev.tables);
  let questions: readonly BirdQuestion[];
  if (args.stage === 'slice') {
    if (slice.length !== registration.sliceN) {
      throw new Error(`slice holds ${String(slice.length)} questions, the registration pins ${String(registration.sliceN)}`);
    }
    questions = slice;
  } else {
    if (dev.set.questions.length !== registration.fullDevN) {
      throw new Error(`dev holds ${String(dev.set.questions.length)} questions, the registration pins ${String(registration.fullDevN)}`);
    }
    questions = dev.set.questions;
  }
  const databases = [...new Set(questions.map((question) => question.db_id))].sort();
  const contexts = contextsFor(databases, dev.tables, dev.databasesRoot);
  const provider = deps.provider ?? grainProviderFromEnv(env, deps.fetch);
  const oracle: Oracle | undefined =
    deps.run === undefined ? createOracle(deps.oracleScript ?? join(ROOT, 'eval/bird/oracle.py'), dev.databasesRoot) : undefined;
  const run = deps.run ?? ((db: string, sql: string): Promise<OracleResult> => (oracle as Oracle).run(db, sql));
  try {
    log(
      `grain arm: stage ${args.stage}, ${String(questions.length)} question(s), ${String(databases.length)} database(s), ${provider.model}; ` +
        `projection ${formatYuan(gate.projectedCny)} (safety ${formatYuan(gate.safetyProjectedCny)}, cap ${formatYuan(gate.capCny)}, spent ${formatYuan(gate.spentCny)})`,
    );
    const report = await runGrainArm({
      stage: args.stage,
      provider,
      registration,
      questions,
      contexts,
      gate,
      run,
      execute: async (db, sql): Promise<BirdExecution> => {
        const result = await run(db, sql);
        return result.ok ? { ok: true, rows: result.rows } : { ok: false, error: result.error as string };
      },
      concurrency: args.concurrency,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    const out = resolvePath(deps.out ?? args.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    log(
      `grain arm: baseline ${String(report.metrics.baselineExPct)}% (${String(report.metrics.baselinePassed)}/${String(report.metrics.judged)}), ` +
        `treatment ${String(report.metrics.treatmentExPct)}% (${String(report.metrics.treatmentPassed)}/${String(report.metrics.judged)}), ` +
        `delta ${String(report.metrics.deltaPp)}pp, p=${String(report.metrics.p)}, verdict ${report.verdict}`,
    );
    for (const reason of report.reasons) log(`  not supported: ${reason}`);
    log(`  bill ${report.cost.totalCny === null ? 'unpriced' : formatYuan(report.cost.totalCny)}`);
    log(`  wrote ${out}`);
    return 0;
  } finally {
    if (oracle !== undefined) await oracle.close();
  }
}

/** The message of a thrown value, whether it is an Error or not. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runCli(deps: GrainDeps = {}): Promise<number> {
  try {
    return await main(process.argv.slice(2), deps);
  } catch (error) {
    console.error(`grain arm: ${errorMessage(error)}`);
    return 1;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => runCli());
