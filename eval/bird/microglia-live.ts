/**
 * Live paired dispatch of the host memory connector (P2/P3 of guide 78).
 *
 * Guide 78 registers a live pairing of `macsql-prompt` against the same arm with the host-side
 * microglia connector wired in. The zero-call replay (`microglia-value.ts`) fixes the failure
 * census and the power arithmetic but holds the statement fixed, so it cannot price an accuracy
 * change. This module is the live half: it asks the real model through the product pipeline, runs
 * every produced statement against the split's SQLite files with the same oracle the benchmark
 * uses, judges with the official tuple rule, and records one row per question for both arms.
 *
 * Two modes are registered in guide 78 and both run through `runLivePair`:
 *
 *  - `probe` (P2, diagnostic, no accuracy claim): the 24 frozen pipeline-visible failures
 *    (23 execution failures plus the one statement the guard refused). A synthetic binding-only
 *    warm-up activates the `binding` outcome rule so a repair turn can actually receive a pack;
 *    the report says whether packs were delivered and whether repairs changed the statement.
 *  - `pair` (P3, fresh store; P0 once a warmed store is supplied): every case of the slice, one
 *    arm without the connector and one with it. The report carries the paired counts, the exact
 *    McNemar p and the list price bill, with a ceiling that stops the run as soon as it is passed.
 *
 * The prompt is not rebuilt here: `promptFor` and `ARMS` are imported from `run.ts`, so the arm
 * under test is the frozen `macsql-prompt` configuration rather than a copy that can drift.
 *
 *   tsx eval/bird/microglia-live.ts --data eval/.cache/bird/dev/dev_20240627 \
 *     --slice probe --out probe.json --oracle eval/bird/oracle.py \
 *     --database-root eval/.cache/bird/dev/dev_20240627/dev_databases
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHttpProvider, createPipeline, withCallCounter } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, SchemaTable } from '@agentix-e/nl2charts-ai';
import { judgeOfficial, mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { runIfEntry } from '../graph/entry.js';
import { billOf } from '../price.js';
import { buildSchema, loadDescriptions, loadQuestions, loadTables } from './data.js';
import type { BirdQuestion } from './data.js';
import { createOracle } from './oracle.js';
import { ARMS, promptFor } from './run.js';
import type { Arm } from './run.js';
import { BIRD_BAR_NET_WINS } from './microglia-value.js';
import { createMicrogliaBridge } from '../../test/fixtures/microglia/bridge.js';
import type { MicrogliaBridge, MicrogliaHost } from '../../test/fixtures/microglia/bridge.js';

/** The arm every published dev reading used, and the one both live arms derive from. */
export const LIVE_ARM = 'macsql-prompt';

/**
 * The 24 dev questions whose failure the observability contract can see, frozen from the
 * round-431 replay of run 49462063252: 23 execution failures plus question 960, which the guard
 * refuses before execution. The slice is pinned so a probe cannot silently drift with a new run.
 */
export const VISIBLE_FAILURE_IDS: readonly number[] = [
  49, 80, 83, 371, 416, 635, 642, 662, 901, 960, 1094, 1127, 1199, 1213, 1267, 1269, 1270, 1271,
  1274, 1275, 1276, 1277, 1452, 1481,
];

/** One question the live harness asks, as the frozen artifact recorded it. */
export interface LiveCase {
  readonly id: string;
  readonly db: string;
  readonly question: string;
  readonly evidence: string;
  readonly goldSql: string;
}

/** One statement's execution result, in the shape the oracle returns rows. */
export interface LiveQueryResult {
  readonly ok: boolean;
  readonly rows: readonly (readonly unknown[])[];
  readonly error?: string;
  readonly errorName?: string;
}

/** The executor seam: the real oracle in a dispatch, a SQLite file in a test. */
export interface LiveExecutor {
  run(db: string, sql: string): Promise<LiveQueryResult>;
  close(): Promise<void>;
}

/** A microglia facade as the connector's structural contract sees it. */
export interface LiveMicrogliaHost extends MicrogliaHost {
  distill(): Promise<unknown>;
  close(): Promise<void>;
}

/** The opened linked package and the store directory it reads and writes. */
export interface LiveMemory {
  readonly host: LiveMicrogliaHost;
  readonly close: () => Promise<void>;
}

/** One question's outcome on both arms. */
export interface LiveCaseResult {
  readonly id: string;
  readonly controlPassed: boolean;
  readonly memoryPassed: boolean;
  readonly repairs: number;
  readonly packs: number;
}

/** One arm's totals. */
export interface LiveArmSummary {
  readonly name: 'control' | 'memory';
  readonly correct: number;
  readonly total: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly repairs: number;
  readonly packs: number;
}

/** Paired counts and the exact test over them. */
export interface LivePairedSummary {
  readonly onlyControl: number;
  readonly onlyMemory: number;
  readonly netWins: number;
  readonly deltaPp: number;
  readonly p: number;
}

/** What one dispatch writes. */
export interface LivePairReport {
  readonly kind: 'bird-microglia-live-pair';
  readonly mode: 'probe' | 'pair';
  readonly model: string;
  readonly total: number;
  readonly excluded: number;
  readonly arms: { readonly control: LiveArmSummary; readonly memory: LiveArmSummary };
  readonly paired: LivePairedSummary;
  readonly billYuan: number;
  readonly ceilingYuan: number;
  readonly bar: { readonly netWins: number; readonly reached: boolean; readonly alpha: number };
  readonly cases: readonly LiveCaseResult[];
  readonly warmup?: LiveWarmupSummary;
}

/** The settings one pairing run needs. */
export interface LivePairSettings {
  readonly cases: readonly LiveCase[];
  readonly schemas: ReadonlyMap<string, readonly SchemaTable[]>;
  readonly provider: LlmProvider;
  readonly arm: Arm;
  readonly executor: LiveExecutor;
  readonly bridge: MicrogliaBridge;
  readonly distill: () => Promise<unknown>;
  readonly model: string;
  readonly mode: 'probe' | 'pair';
  readonly ceilingYuan: number;
  readonly distillEvery: number;
  /** Cases in flight at once; default 1 keeps the per-case order and bill deterministic. */
  readonly concurrency?: number;
  /** Bill already spent by a preceding warm-up in the same dispatch, counted against the ceiling. */
  readonly initialBillYuan?: number;
}

/** Keep the requested questions as live cases in ascending id order; undefined keeps every question. */
export function casesOf(questions: readonly BirdQuestion[], ids: readonly number[] | undefined): LiveCase[] {
  const wanted = ids === undefined ? undefined : new Set(ids);
  return questions
    .filter((entry) => wanted === undefined || wanted.has(entry.question_id))
    .map((entry) => ({
      id: String(entry.question_id),
      db: entry.db_id,
      question: entry.question,
      evidence: entry.evidence,
      goldSql: entry.SQL,
    }))
    .sort((left, right) => Number(left.id) - Number(right.id));
}

/** Build the schema cards the arm sends, with BIRD's column descriptions. */
export function loadSchemasFor(dataDir: string, dbIds: readonly string[]): Map<string, readonly SchemaTable[]> {
  const tables = loadTables(join(dataDir, 'dev_tables.json'));
  const schemas = new Map<string, readonly SchemaTable[]>();
  for (const db of new Set(dbIds)) {
    const table = tables.get(db);
    if (table === undefined) throw new Error(`microglia-live: dev_tables.json has no entry for ${db}`);
    const notes = loadDescriptions(join(dataDir, 'dev_databases', db, 'database_description'), table.tableNames);
    schemas.set(db, buildSchema(table, notes, { withNotes: true }));
  }
  return schemas;
}

/** The real statement executor over BIRD's SQLite files. */
export function oracleExecutor(script: string, databaseRoot: string): LiveExecutor {
  const oracle = createOracle(script, databaseRoot);
  return {
    run: async (db, sql) => {
      const result = await oracle.run(db, sql);
      return {
        ok: result.ok,
        rows: result.rows,
        ...(result.error === undefined ? {} : { error: result.error }),
        ...(result.errorName === undefined ? {} : { errorName: result.errorName }),
      };
    },
    close: () => oracle.close(),
  };
}

/**
 * Open the linked pre-release package over a persistent JSONL journal directory.
 *
 * Unlike the temporary store the zero-call replay opens, a live run keeps its directory so the
 * synthetic or train warm-up can be reused across dispatches.
 */
export async function openLiveMemory(packageDir: string, namespace: string, dir: string): Promise<LiveMemory> {
  const entry = (path: string): string => pathToFileURL(join(packageDir, path)).href;
  const root = (await import(entry('dist/index.js'))) as Record<string, unknown>;
  const memory = (await import(entry('dist/memory/index.js'))) as Record<string, unknown>;
  const node = (await import(entry('dist/memory/node.js'))) as Record<string, unknown>;
  const distill = (await import(entry('dist/distill/index.js'))) as Record<string, unknown>;
  const EmbeddedMemory = memory['EmbeddedMemory'] as { open(journal: unknown): Promise<unknown> };
  const JsonlJournal = node['JsonlJournal'] as new (options: { dir: string }) => unknown;
  const store = await EmbeddedMemory.open(new JsonlJournal({ dir }));
  const openMicroglia = root['openMicroglia'] as (options: Record<string, unknown>) => Promise<LiveMicrogliaHost>;
  const microglia = await openMicroglia({
    app: 'nl2charts-microglia-live',
    namespace,
    store,
    interpreter: distill['ruleInterpreter'],
  });
  return {
    host: microglia,
    close: async () => {
      await microglia.close();
    },
  };
}

function birdQuestionOf(entry: LiveCase): BirdQuestion {
  return {
    question_id: Number(entry.id),
    db_id: entry.db,
    question: entry.question,
    evidence: entry.evidence,
    SQL: entry.goldSql,
    difficulty: 'simple',
  };
}

/** Execute one candidate statement and judge its rows with the official tuple rule. */
export async function judgeCase(
  executor: LiveExecutor,
  entry: LiveCase,
  gold: readonly (readonly unknown[])[],
  sql: string,
): Promise<boolean> {
  if (sql.trim().length === 0) return false;
  const result = await executor.run(entry.db, sql);
  return result.ok && judgeOfficial(gold, result.rows) === 'match';
}

/** One outcome of the memory-free arm: the frozen arm, no repair turn, no connector. */
export async function runControl(options: {
  readonly provider: LlmProvider;
  readonly executor: LiveExecutor;
  readonly arm: Arm;
  readonly case: LiveCase;
  readonly gold: readonly (readonly unknown[])[];
  readonly schema: readonly SchemaTable[];
}): Promise<{ readonly passed: boolean; readonly sql: string }> {
  const question = birdQuestionOf(options.case);
  const pipeline = createPipeline({
    provider: options.provider,
    maxRepairs: 0,
    linking: false,
    prompt: promptFor(options.arm, question, {}),
  });
  let sql = '';
  let passed = false;
  try {
    const result = await pipeline.ask({ question: question.question, schema: options.schema });
    sql = result.sql;
    passed = await judgeCase(options.executor, options.case, options.gold, sql);
  } catch {
    passed = false;
  }
  return { passed, sql };
}

/** One outcome of the memory arm: same prompt, one repair turn, the connector wired in. */
export async function runMemory(options: {
  readonly provider: LlmProvider;
  readonly executor: LiveExecutor;
  readonly arm: Arm;
  readonly case: LiveCase;
  readonly gold: readonly (readonly unknown[])[];
  readonly schema: readonly SchemaTable[];
  readonly bridge: MicrogliaBridge;
}): Promise<{ readonly passed: boolean; readonly sql: string; readonly repairs: number; readonly packs: number }> {
  const question = birdQuestionOf(options.case);
  const bridge = options.bridge;
  let repairs = 0;
  let packs = 0;
  const pipeline = createPipeline({
    provider: options.provider,
    maxRepairs: 1,
    linking: false,
    prompt: promptFor(options.arm, question, {}),
    observability: bridge.observability,
    onTraceStart: bridge.onTraceStart,
    recallOnFailure: async (failure) => {
      repairs += 1;
      const text = await bridge.recallOnFailure(failure);
      if (text !== undefined) packs += 1;
      return text;
    },
    execute: async (sql) => {
      const result = await options.executor.run(options.case.db, sql);
      if (result.ok) return { rows: result.rows.length };
      const message = result.error ?? 'execution failed';
      throw Object.assign(new Error(message), {
        details: {
          engineError: {
            message: message.replace(/^\w*Error:\s*/, ''),
            ...(result.errorName === undefined ? {} : { code: result.errorName }),
          },
        },
      });
    },
  });
  let sql = '';
  let passed = false;
  try {
    const result = await pipeline.ask({ question: question.question, schema: options.schema });
    sql = result.sql;
    await bridge.record(result.traceId as string, { sql });
    passed = await judgeCase(options.executor, options.case, options.gold, sql);
  } catch {
    passed = false;
  }
  await bridge.flush();
  return { passed, sql, repairs, packs };
}

/**
 * Activate the connector's `binding` outcome rule with eight synthetic repair traces.
 *
 * Each trace asks the real pipeline a question whose first statement fails with a missing
 * column; the repair turn answers a valid statement, so microglia receives eight independent
 * `outcome(false, 'binding')` observations and distils them into a pack. No model call is made:
 * the provider is scripted, and the point is only to hand the P2 probe a store that can deliver.
 */
export async function warmBindingStore(options: {
  readonly microglia: { distill(): Promise<unknown> };
  readonly bridge: MicrogliaBridge;
  readonly arm: Arm;
  readonly traces?: number;
}): Promise<void> {
  const traces = options.traces ?? 8;
  const schema: readonly SchemaTable[] = [{ table: 'items', columns: [{ name: 'id', type: 'INTEGER' }] }];
  const entry: LiveCase = {
    id: 'warmup',
    db: 'warmup',
    question: 'Return the ids in the items table.',
    evidence: '',
    goldSql: 'SELECT id FROM items',
  };
  const executor: LiveExecutor = {
    run: async (_db, sql) =>
      sql.includes('missing') ? { ok: false, rows: [], error: 'no such column: missing' } : { ok: true, rows: [[1]] },
    close: async () => undefined,
  };
  for (let index = 0; index < traces; index += 1) {
    let calls = 0;
    const provider: LlmProvider = {
      id: 'warmup',
      model: 'warmup',
      complete: async () => ({
        text: calls++ === 0 ? 'SELECT missing FROM items' : 'SELECT id FROM items',
        model: 'warmup',
      }),
    };
    await runMemory({
      provider,
      executor,
      arm: options.arm,
      case: entry,
      gold: [[1]],
      schema,
      bridge: options.bridge,
    });
  }
  await options.microglia.distill();
  await options.bridge.flush();
  await executor.close();
}

/** One train question a warm-up asks without scoring it. */
export interface LiveWarmupCase {
  readonly id: string;
  readonly db: string;
  readonly question: string;
  readonly evidence: string;
}

/** What a warm-up spent and how much feedback it produced. */
export interface LiveWarmupSummary {
  readonly cases: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly billYuan: number;
  readonly repairs: number;
  readonly packs: number;
}

/** Turn train questions into warm-up cases, keeping file order. */
export function trainCasesOf(questions: readonly BirdQuestion[]): LiveWarmupCase[] {
  return questions.map((entry, index) => ({
    id: String((entry as BirdQuestion & { question_id?: number }).question_id ?? index),
    db: entry.db_id,
    question: entry.question,
    evidence: entry.evidence ?? '',
  }));
}

/** Build schema cards from train_tables.json (the arm carries no column notes). */
export function loadTrainSchemas(tablesFile: string, dbIds: readonly string[]): Map<string, readonly SchemaTable[]> {
  const tables = loadTables(tablesFile);
  const schemas = new Map<string, readonly SchemaTable[]>();
  for (const db of new Set(dbIds)) {
    const table = tables.get(db);
    if (table === undefined) throw new Error(`microglia-live: train_tables.json has no entry for ${db}`);
    schemas.set(db, buildSchema(table, new Map(), { withNotes: false }));
  }
  return schemas;
}

/** An in-memory SQLite executor with the train tables' columns and no rows. */
export function trainExecutor(tablesFile: string, dbIds: readonly string[]): LiveExecutor {
  const tables = loadTables(tablesFile);
  const connections = new Map<string, DatabaseSync>();
  for (const db of new Set(dbIds)) {
    const table = tables.get(db);
    if (table === undefined) throw new Error(`microglia-live: train_tables.json has no entry for ${db}`);
    const database = new DatabaseSync(':memory:');
    table.tableNames.forEach((name, tableIndex) => {
      const seen = new Set<string>();
      const defs: string[] = [];
      table.columnNames.forEach((entry, columnIndex) => {
        const [owner, column] = entry;
        if (owner !== tableIndex || column === '*' || seen.has(column)) return;
        seen.add(column);
        const type = String(table.columnTypes[columnIndex] ?? 'text').toUpperCase();
        defs.push(`"${column.replace(/"/g, '""')}" ${type}`);
      });
      if (defs.length === 0) defs.push('"_empty" TEXT');
      database.exec(`CREATE TABLE "${name.replace(/"/g, '""')}" (${defs.join(', ')})`);
    });
    connections.set(db, database);
  }
  return {
    run: async (db, sql) => {
      const database = connections.get(db);
      if (database === undefined) {
        return { ok: false, rows: [], error: `no such database: ${db}`, errorName: 'UNKNOWN_DB' };
      }
      try {
        const statement = database.prepare(sql);
        const rows = (statement.all() as Record<string, unknown>[]).map((row) => Object.values(row));
        return { ok: true, rows };
      } catch (error) {
        return { ok: false, rows: [], error: (error as Error).message, errorName: 'SQLITE_ERROR' };
      }
    },
    close: async () => {
      for (const database of connections.values()) database.close();
      connections.clear();
    },
  };
}

/** Ask one warm-up question through the memory arm; failures are recorded by observability. */
export async function runWarmupCase(options: {
  readonly provider: LlmProvider;
  readonly executor: LiveExecutor;
  readonly arm: Arm;
  readonly case: LiveWarmupCase;
  readonly schema: readonly SchemaTable[];
  readonly bridge: MicrogliaBridge;
  readonly onRepair?: () => void;
  readonly onPack?: () => void;
}): Promise<void> {
  const entry = options.case;
  const question: BirdQuestion = {
    question_id: Number.isFinite(Number(entry.id)) ? Number(entry.id) : 0,
    db_id: entry.db,
    question: entry.question,
    evidence: entry.evidence,
    SQL: '',
    difficulty: 'simple',
  };
  const bridge = options.bridge;
  const pipeline = createPipeline({
    provider: options.provider,
    maxRepairs: 1,
    linking: false,
    prompt: promptFor(options.arm, question, {}),
    observability: bridge.observability,
    onTraceStart: bridge.onTraceStart,
    recallOnFailure: async (failure) => {
      options.onRepair?.();
      const text = await bridge.recallOnFailure(failure);
      if (text !== undefined) options.onPack?.();
      return text;
    },
    execute: async (sql) => {
      const result = await options.executor.run(entry.db, sql);
      if (result.ok) return { rows: result.rows.length };
      const message = result.error ?? 'execution failed';
      throw Object.assign(new Error(message), {
        details: {
          engineError: {
            message: message.replace(/^\w*Error:\s*/, ''),
            ...(result.errorName === undefined ? {} : { code: result.errorName }),
          },
        },
      });
    },
  });
  try {
    const result = await pipeline.ask({ question: question.question, schema: options.schema });
    if (result.traceId !== undefined && result.traceId !== '') {
      await bridge.record(result.traceId, { sql: result.sql });
    }
  } catch {
    // Terminal failures already close their microglia task through the observability callbacks.
  }
}

/** Settings for a one-arm train warm-up. */
export interface TrainWarmupSettings {
  readonly cases: readonly LiveWarmupCase[];
  readonly schemas: ReadonlyMap<string, readonly SchemaTable[]>;
  readonly provider: LlmProvider;
  readonly arm: Arm;
  readonly executor: LiveExecutor;
  readonly bridge: MicrogliaBridge;
  readonly distill: () => Promise<unknown>;
  readonly model: string;
  readonly ceilingYuan: number;
  readonly concurrency?: number;
  readonly distillEvery?: number;
}

/** Ask every warm-up case on one arm, recording outcomes and stopping at the ceiling. */
export async function runTrainWarmup(settings: TrainWarmupSettings): Promise<LiveWarmupSummary> {
  const priced = billOf(settings.model, { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
  if (priced === undefined) throw new Error(`microglia-live: no price row for model '${settings.model}'`);
  const workers = settings.concurrency ?? 1;
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error('microglia-live: concurrency must be a positive integer');
  }
  const distillEvery = settings.distillEvery ?? 200;
  const counter = withCallCounter(settings.provider);
  const bill = (): number =>
    billOf(settings.model, {
      promptTokens: counter.usage().promptTokens,
      completionTokens: counter.usage().completionTokens,
      cachedPromptTokens: counter.usage().cachedTokens,
    }) as number;
  let next = 0;
  let completed = 0;
  let repairs = 0;
  let packs = 0;
  let breach: Error | undefined;
  let maintenance = Promise.resolve();
  const worker = async (): Promise<void> => {
    for (;;) {
      if (breach !== undefined) return;
      const index = next;
      next += 1;
      const entry = settings.cases[index];
      if (entry === undefined) return;
      const schema = settings.schemas.get(entry.db);
      if (schema === undefined) throw new Error(`microglia-live: no schema for ${entry.db}`);
      await runWarmupCase({
        provider: counter.provider,
        executor: settings.executor,
        arm: settings.arm,
        case: entry,
        schema,
        bridge: settings.bridge,
        onRepair: () => {
          repairs += 1;
        },
        onPack: () => {
          packs += 1;
        },
      });
      completed += 1;
      const spent = bill();
      if (spent > settings.ceilingYuan && breach === undefined) {
        breach = new Error(
          `microglia-live: ceiling exceeded after warm-up case ${entry.id}: ¥${spent.toFixed(4)} > ¥${settings.ceilingYuan.toFixed(4)}`,
        );
      }
      if (completed % distillEvery === 0) {
        maintenance = maintenance.then(async () => {
          await settings.distill();
          await settings.bridge.flush();
        });
        await maintenance;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, Math.max(settings.cases.length, 1)) }, () => worker()));
  if (breach !== undefined) throw breach;
  await maintenance;
  await settings.distill();
  await settings.bridge.flush();
  const usage = counter.usage();
  return {
    cases: completed,
    calls: counter.calls(),
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedTokens: usage.cachedTokens,
    billYuan: bill(),
    repairs,
    packs,
  };
}

/** Tail of one pairing arm's summary. */
export interface PairedTally {
  readonly onlyControl: number;
  readonly onlyMemory: number;
  readonly netWins: number;
  readonly deltaPp: number;
  readonly p: number;
  readonly controlCorrect: number;
  readonly memoryCorrect: number;
}

/** Turn per-case outcomes into the paired counts, delta and exact McNemar p. */
export function pairedSummary(cases: readonly LiveCaseResult[]): PairedTally {
  let onlyControl = 0;
  let onlyMemory = 0;
  let controlCorrect = 0;
  let memoryCorrect = 0;
  for (const entry of cases) {
    if (entry.controlPassed) controlCorrect += 1;
    if (entry.memoryPassed) memoryCorrect += 1;
    if (entry.controlPassed && !entry.memoryPassed) onlyControl += 1;
    if (!entry.controlPassed && entry.memoryPassed) onlyMemory += 1;
  }
  const netWins = onlyMemory - onlyControl;
  return {
    onlyControl,
    onlyMemory,
    netWins,
    deltaPp: cases.length === 0 ? 0 : ((memoryCorrect - controlCorrect) / cases.length) * 100,
    p: mcnemarExact(onlyControl, onlyMemory),
    controlCorrect,
    memoryCorrect,
  };
}

/** Run both arms over the same cases and return the paired report. */
export async function runLivePair(settings: LivePairSettings): Promise<LivePairReport> {
  const priced = billOf(settings.model, { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
  if (priced === undefined) throw new Error(`microglia-live: no price row for model '${settings.model}'`);
  const controlCounter = withCallCounter(settings.provider);
  const memoryCounter = withCallCounter(settings.provider);
  const gold = new Map<string, readonly (readonly unknown[])[]>();
  for (const entry of settings.cases) {
    if (!settings.schemas.has(entry.db)) throw new Error(`microglia-live: no schema for ${entry.db}`);
    const result = await settings.executor.run(entry.db, entry.goldSql);
    if (result.ok) gold.set(entry.id, result.rows);
  }
  const runnable = settings.cases.filter((entry) => gold.has(entry.id));
  const initialBillYuan = settings.initialBillYuan ?? 0;
  const bill = (): number => {
    const control = controlCounter.usage();
    const memory = memoryCounter.usage();
    const controlYuan =
      billOf(settings.model, {
        promptTokens: control.promptTokens,
        completionTokens: control.completionTokens,
        cachedPromptTokens: control.cachedTokens,
      }) as number;
    const memoryYuan =
      billOf(settings.model, {
        promptTokens: memory.promptTokens,
        completionTokens: memory.completionTokens,
        cachedPromptTokens: memory.cachedTokens,
      }) as number;
    return initialBillYuan + controlYuan + memoryYuan;
  };
  const workers = settings.concurrency ?? 1;
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error('microglia-live: concurrency must be a positive integer');
  }
  const results: (LiveCaseResult | undefined)[] = new Array(runnable.length).fill(undefined);
  let next = 0;
  let completed = 0;
  let breach: Error | undefined;
  let maintenance = Promise.resolve();
  const runOne = async (index: number): Promise<void> => {
    const entry = runnable[index] as LiveCase;
    const schema = settings.schemas.get(entry.db) as readonly SchemaTable[];
    const goldRows = gold.get(entry.id) as readonly (readonly unknown[])[];
    const control = await runControl({
      provider: controlCounter.provider,
      executor: settings.executor,
      arm: settings.arm,
      case: entry,
      gold: goldRows,
      schema,
    });
    const memory = await runMemory({
      provider: memoryCounter.provider,
      executor: settings.executor,
      arm: settings.arm,
      case: entry,
      gold: goldRows,
      schema,
      bridge: settings.bridge,
    });
    results[index] = {
      id: entry.id,
      controlPassed: control.passed,
      memoryPassed: memory.passed,
      repairs: memory.repairs,
      packs: memory.packs,
    };
    completed += 1;
    const spent = bill();
    if (spent > settings.ceilingYuan && breach === undefined) {
      breach = new Error(
        `microglia-live: ceiling exceeded after ${entry.id}: ¥${spent.toFixed(4)} > ¥${settings.ceilingYuan.toFixed(4)}`,
      );
    }
    if (completed % settings.distillEvery === 0) {
      maintenance = maintenance.then(async () => {
        await settings.distill();
        await settings.bridge.flush();
      });
      await maintenance;
    }
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      if (breach !== undefined) return;
      const index = next;
      next += 1;
      if (index >= runnable.length) return;
      await runOne(index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, Math.max(runnable.length, 1)) }, () => worker()));
  if (breach !== undefined) throw breach;
  const cases = results.filter((entry): entry is LiveCaseResult => entry !== undefined);
  await maintenance;
  await settings.distill();
  await settings.bridge.flush();
  const tally = pairedSummary(cases);
  const summary = (name: 'control' | 'memory', counter: typeof controlCounter, correct: number): LiveArmSummary => ({
    name,
    correct,
    total: cases.length,
    calls: counter.calls(),
    promptTokens: counter.usage().promptTokens,
    completionTokens: counter.usage().completionTokens,
    cachedTokens: counter.usage().cachedTokens,
    // Repairs and packs belong to the memory arm: the control arm runs without the connector
    // and with zero repair turns, so reporting the memory totals under `control` would read as
    // a repair turn on an arm that has none.
    repairs: name === 'memory' ? cases.reduce((sum, entry) => sum + entry.repairs, 0) : 0,
    packs: name === 'memory' ? cases.reduce((sum, entry) => sum + entry.packs, 0) : 0,
  });
  const controlArm = summary('control', controlCounter, tally.controlCorrect);
  const memoryArm = summary('memory', memoryCounter, tally.memoryCorrect);
  const { onlyControl, onlyMemory, netWins, deltaPp, p } = tally;
  const billYuan = bill();
  return {
    kind: 'bird-microglia-live-pair',
    mode: settings.mode,
    model: settings.model,
    total: cases.length,
    excluded: settings.cases.length - cases.length,
    arms: { control: controlArm, memory: memoryArm },
    paired: {
      onlyControl,
      onlyMemory,
      netWins,
      deltaPp,
      p,
    },
    billYuan,
    ceilingYuan: settings.ceilingYuan,
    bar: { netWins: BIRD_BAR_NET_WINS, reached: netWins >= BIRD_BAR_NET_WINS && p < 0.05, alpha: 0.05 },
    cases,
  };
}

/** Command-line settings for one dispatch. */
export interface LiveArgs {
  readonly dataDir: string;
  readonly slice: 'probe' | 'all';
  readonly limit: number;
  readonly ceilingYuan: number;
  readonly out: string;
  readonly packageDir: string;
  readonly namespace: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly oracleScript: string;
  readonly databaseRoot: string;
  readonly storeDir?: string;
  readonly warmup: 'synthetic' | 'none' | 'train';
  readonly trainDir?: string;
  readonly trainLimit: number;
  readonly distillEvery: number;
  readonly concurrency: number;
  readonly keyEnv: string;
}

export function parseArgs(argv: readonly string[]): LiveArgs {
  const values = new Map<string, string>();
  if (argv.length % 2 !== 0) throw new Error('microglia-live: every flag needs a value');
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] as string;
    values.set(flag, argv[index + 1] as string);
  }
  const required = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined) throw new Error(`microglia-live: ${flag} <path> is required`);
    return value;
  };
  const slice = values.get('--slice') ?? 'probe';
  if (slice !== 'probe' && slice !== 'all') throw new Error(`microglia-live: unknown slice '${slice}'`);
  const warmup = values.get('--warmup') ?? 'synthetic';
  if (warmup !== 'synthetic' && warmup !== 'none' && warmup !== 'train') {
    throw new Error(`microglia-live: unknown warmup '${warmup}'`);
  }
  const trainDir = values.get('--train');
  const trainLimit = Number(values.get('--train-limit') ?? '0');
  if (!Number.isInteger(trainLimit) || trainLimit < 0) {
    throw new Error(`microglia-live: bad train-limit '${String(values.get('--train-limit'))}'`);
  }
  const limit = Number(values.get('--limit') ?? '0');
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`microglia-live: bad limit '${String(values.get('--limit'))}'`);
  const ceilingYuan = Number(values.get('--ceiling') ?? '0.25');
  if (!Number.isFinite(ceilingYuan) || ceilingYuan <= 0) throw new Error('microglia-live: ceiling must be a positive number');
  const distillEvery = Number(values.get('--distill-every') ?? '200');
  if (!Number.isInteger(distillEvery) || distillEvery < 1) throw new Error('microglia-live: distill-every must be a positive integer');
  const concurrency = Number(values.get('--concurrency') ?? '1');
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('microglia-live: concurrency must be a positive integer');
  const storeDir = values.get('--store');
  return {
    dataDir: required('--data'),
    slice,
    limit,
    ceilingYuan,
    out: required('--out'),
    packageDir: values.get('--package') ?? '../microglia/packages/microglia',
    namespace: values.get('--namespace') ?? 'nl2charts-bird',
    model: values.get('--model') ?? 'deepseek-chat',
    baseUrl: values.get('--base-url') ?? 'https://api.deepseek.com/v1',
    oracleScript: required('--oracle'),
    databaseRoot: required('--database-root'),
    ...(storeDir === undefined ? {} : { storeDir }),
    warmup,
    ...(trainDir === undefined ? {} : { trainDir }),
    trainLimit,
    distillEvery,
    concurrency,
    keyEnv: values.get('--key-env') ?? 'DEEPSEEK_API_KEY',
  };
}

/** The seams `main` opens so a test can drive the whole CLI with no network or spawned oracle. */
export interface LiveHooks {
  readonly createProvider: typeof createHttpProvider;
  readonly createExecutor: typeof oracleExecutor;
  readonly openMemory: typeof openLiveMemory;
}

/** The real hooks, as plain references so no wrapper function is left uncovered by tests. */
export function liveHooks(): LiveHooks {
  return { createProvider: createHttpProvider, createExecutor: oracleExecutor, openMemory: openLiveMemory };
}

/** The CLI body: parse, open, warm, run, write the report, close. */
export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  hooks: LiveHooks,
): Promise<number> {
  const args = parseArgs(argv);
  if (!existsSync(args.packageDir)) throw new Error(`microglia-live: no microglia package at ${args.packageDir}`);
  const questionsFile = join(args.dataDir, 'dev.json');
  if (!existsSync(questionsFile)) throw new Error(`microglia-live: no questions at ${questionsFile}`);
  const ids = args.slice === 'probe' ? VISIBLE_FAILURE_IDS : undefined;
  const all = casesOf(loadQuestions(questionsFile), ids);
  const cases = args.limit > 0 ? all.slice(0, args.limit) : all;
  const schemas = loadSchemasFor(args.dataDir, cases.map((entry) => entry.db));
  const arm = ARMS.find((candidate) => candidate.name === LIVE_ARM);
  if (arm === undefined) throw new Error(`microglia-live: arm '${LIVE_ARM}' is not defined`);
  const apiKey = env[args.keyEnv];
  if (apiKey === undefined || apiKey.length === 0) throw new Error(`microglia-live: ${args.keyEnv} is not set`);
  const provider = hooks.createProvider({
    baseUrl: args.baseUrl,
    apiKey,
    model: args.model,
    timeoutMs: 120_000,
  });
  const executor = hooks.createExecutor(args.oracleScript, args.databaseRoot);
  const storeDir = args.storeDir ?? mkdtempSync(join(tmpdir(), 'nl2charts-microglia-live-'));
  const memory = await hooks.openMemory(args.packageDir, args.namespace, storeDir);
  const distill = (): Promise<unknown> => memory.host.distill();
  try {
    if (args.warmup === 'synthetic') {
      const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: args.model });
      await warmBindingStore({ microglia: memory.host, bridge, arm });
    }
    let warmup: LiveWarmupSummary | undefined;
    if (args.warmup === 'train') {
      if (args.trainDir === undefined) throw new Error('microglia-live: --train <dir> is required for --warmup train');
      const trainQuestions = join(args.trainDir, 'train.json');
      const trainTables = join(args.trainDir, 'train_tables.json');
      if (!existsSync(trainQuestions)) throw new Error(`microglia-live: no train questions at ${trainQuestions}`);
      if (!existsSync(trainTables)) throw new Error(`microglia-live: no train tables at ${trainTables}`);
      const allTrain = trainCasesOf(loadQuestions(trainQuestions));
      const trainCases = args.trainLimit > 0 ? allTrain.slice(0, args.trainLimit) : allTrain;
      const trainSchemas = loadTrainSchemas(trainTables, trainCases.map((entry) => entry.db));
      const trainExec = trainExecutor(trainTables, trainCases.map((entry) => entry.db));
      const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: args.model });
      try {
        warmup = await runTrainWarmup({
          cases: trainCases,
          schemas: trainSchemas,
          provider,
          arm,
          executor: trainExec,
          bridge,
          distill,
          model: args.model,
          ceilingYuan: args.ceilingYuan,
          concurrency: args.concurrency,
        });
      } finally {
        await trainExec.close();
      }
    }
    const bridge = createMicrogliaBridge({ microglia: memory.host, task: 'bird-sql', model: args.model });
    const report = await runLivePair({
      cases,
      schemas,
      provider,
      arm,
      executor,
      bridge,
      distill,
      model: args.model,
      mode: args.slice === 'probe' ? 'probe' : 'pair',
      ceilingYuan: args.ceilingYuan,
      distillEvery: args.distillEvery,
      concurrency: args.concurrency,
      ...(warmup === undefined ? {} : { initialBillYuan: warmup.billYuan }),
    });
    const written: LivePairReport = warmup === undefined ? report : { ...report, warmup };
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(written, null, 2)}\n`);
    console.log(
      `microglia-live: ${String(written.total)} cases (${String(written.excluded)} excluded), `
        + `control ${String(written.arms.control.correct)}, memory ${String(written.arms.memory.correct)}, `
        + `net ${String(written.paired.netWins)}, packs ${String(written.arms.memory.packs)}, `
        + `repairs ${String(written.arms.memory.repairs)}, bill ¥${written.billYuan.toFixed(4)} `
        + `(ceiling ¥${written.ceilingYuan.toFixed(4)})`,
    );
    return 0;
  } finally {
    await executor.close();
    await memory.close();
    if (args.storeDir === undefined) rmSync(storeDir, { recursive: true, force: true });
  }
}

/** CLI entry point. */
export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  hooks: LiveHooks = liveHooks(),
): Promise<number> {
  return runCli(argv, env, hooks);
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
