/**
 * What the microglia flywheel learns from a frozen BIRD dev run, and what it can deliver back.
 *
 * This is a zero-call replay on the public BIRD dev split (1,532 scored `macsql-prompt` cases).
 * It replays each frozen statement through the real `createPipeline` with a scripted provider
 * (the frozen model reply) and the host-side `createMicrogliaBridge` fixture linked to the sibling
 * microglia build. No model call is made; no database is executed for cases whose frozen run already
 * proved the statement executes (that execution status is reused), while execution-error cases
 * run their recorded statement against the split's SQLite files so the pipeline classifies the
 * real engine error.
 *
 * The replay answers three questions the host connector exists for:
 *
 * 1. **Signal coverage.** Which failures does the observability contract see? Only failures a
 *    stage reports: guard refusals, engine errors, shape errors. A statement that runs and
 *    returns wrong rows is a success to the library; that class is invisible to callbacks and
 *    must be supplied by the host as feedback.
 * 2. **Flywheel activation.** After the observed outcomes (and, in the second arm, simulated
 *    host ratings for the semantic failures, labelled as an oracle simulation) and `distill()`,
 *    which rules become active, for which reason codes, and how many recall packs does the
 *    bridge deliver into a repair turn?
 * 3. **Cost and reach.** Recall latency, pack characters/tokens and the number of active rules
 *    whose reason code no pipeline failure class can ever recall — the reach gap between a
 *    learned lesson and the hook that could deliver it.
 *
 * The replay cannot measure a live accuracy lift: it holds the model output fixed, so the
 * statement is identical in both arms by construction. Its value is the complete input-side
 * census plus the power arithmetic for a live paired dispatch.
 *
 *   tsx eval/bird/microglia-value.ts --artifact <bird-eval.json> --data <dev_20240627> \
 *     --microglia <packages/microglia> --out <report.json>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPipeline } from '@agentix-e/nl2charts-ai';
import { createMicrogliaBridge } from '../../test/fixtures/microglia/bridge.js';
import type { MicrogliaBridge, MicrogliaHost } from '../../test/fixtures/microglia/bridge.js';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';
import { casesForEffect, pairedResolution } from '@agentix-e/nl2charts-devkit';
import { FAILURE_CLASSES } from '@agentix-e/nl2charts-spec';
import { runIfEntry } from '../graph/entry.js';
import { buildSchema, loadDescriptions, loadTables } from './data.js';
import type { SchemaTable } from '@agentix-e/nl2charts-ai';

/** The arm the frozen dev artifact was scored under. */
export const DEFAULT_ARM = 'macsql-prompt';

/** Paired net wins needed for +1.0pp of the 1,532-question scored split. */
export const BIRD_BAR_NET_WINS = 16;

/** One frozen case this replay reads. */
export interface FrozenCase {
  readonly id: string;
  readonly db: string;
  readonly question: string;
  readonly sql: string;
  readonly passed: boolean;
  readonly reason?: string;
  readonly executionError?: string;
}

/** The frozen artifact shape this tool reads. */
export interface FrozenReport {
  readonly cases: readonly {
    readonly arm: string;
    readonly id: string | number;
    readonly passed?: boolean;
    readonly reason?: string;
    readonly errorKind?: string;
    readonly error?: string;
    readonly sql?: string;
    readonly asked?: { readonly db?: string; readonly question?: string };
  }[];
}

/** Failure census of one frozen arm. */
export interface FailureCensus {
  readonly total: number;
  readonly passed: number;
  readonly failures: number;
  readonly semanticFailures: number;
  readonly semanticByReason: Readonly<Record<string, number>>;
  readonly executionFailures: number;
  readonly observabilityVisibleShare: number;
  readonly semanticShareOfFailures: number;
}

/** One delivered recall pack. */
export interface DeliveredPack {
  readonly questionId: string;
  readonly reasonCode: string;
  readonly chars: number;
  readonly tokens: number;
}

/** What one replay arm collected. */
export interface ReplayArm {
  readonly questions: number;
  readonly accepted: number;
  readonly failed: number;
  readonly failedByClass: Readonly<Record<string, number>>;
  readonly packs: readonly DeliveredPack[];
  readonly recallCalls: number;
  readonly recallLatencyMs: readonly number[];
  readonly ratingsSent: number;
}

/** Active knowledge summarised by reason code. */
export interface KnowledgeCensus {
  readonly total: number;
  readonly active: number;
  readonly activeByStatus: Readonly<Record<string, number>>;
  readonly activeReasonCodes: readonly string[];
  readonly unreachableReasonCodes: readonly string[];
}

/** A live paired design priced from the repaired-pair discordance. */
export interface PowerPlan {
  readonly n: number;
  readonly barNetWins: number;
  readonly barPp: number;
  readonly assumedDiscordantShare: number;
  readonly mdePp: number;
  readonly casesForBar: number;
  readonly resolvesBarAt80: boolean;
}

/** The full report this tool writes. */
export interface MicrogliaValueReport {
  readonly kind: 'bird-microglia-zero-call-replay';
  readonly split: string;
  readonly arm: string;
  readonly census: FailureCensus;
  readonly observabilityOnly: ReplayArm & { readonly knowledge: KnowledgeCensus };
  readonly hostFeedbackSimulation: ReplayArm & { readonly knowledge: KnowledgeCensus };
  readonly power: PowerPlan;
  readonly verdict: {
    readonly connector: 'accepted';
    readonly accuracyLift: 'unproven';
    readonly reason: string;
  };
}

/** Every frozen case of one arm, in artifact order. */
export function frozenCasesOf(report: FrozenReport, arm: string): readonly FrozenCase[] {
  const out: FrozenCase[] = [];
  for (const entry of report.cases) {
    if (entry.arm !== arm) continue;
    const db = entry.asked?.db;
    const question = entry.asked?.question;
    const sql = entry.sql;
    if (db === undefined || question === undefined || sql === undefined) {
      throw new Error(`microglia-value: case ${String(entry.id)} lacks asked.db, asked.question or sql`);
    }
    out.push({
      id: String(entry.id),
      db,
      question,
      sql,
      passed: entry.passed === true,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.errorKind === 'execution' && entry.error !== undefined
        ? { executionError: entry.error }
        : {}),
    });
  }
  return out;
}

/** Failure classes visible to callbacks versus semantic failures only a host can report. */
export function censusOf(cases: readonly FrozenCase[]): FailureCensus {
  let passed = 0;
  let executionFailures = 0;
  const semanticByReason: Record<string, number> = {};
  for (const entry of cases) {
    if (entry.passed) passed += 1;
    else if (entry.executionError !== undefined) executionFailures += 1;
    else {
      const reason = entry.reason ?? 'unclassified';
      semanticByReason[reason] = (semanticByReason[reason] ?? 0) + 1;
    }
  }
  const failures = cases.length - passed;
  const semanticFailures = failures - executionFailures;
  return {
    total: cases.length,
    passed,
    failures,
    semanticFailures,
    semanticByReason,
    executionFailures,
    observabilityVisibleShare: cases.length === 0 ? 0 : executionFailures / cases.length,
    semanticShareOfFailures: failures === 0 ? 0 : semanticFailures / failures,
  };
}

/** Build the schema cards for the databases a replay touches. */
export function loadSchemas(
  dataDir: string,
  dbIds: readonly string[],
): ReadonlyMap<string, readonly SchemaTable[]> {
  const tables = loadTables(join(dataDir, 'dev_tables.json'));
  const schemas = new Map<string, readonly SchemaTable[]>();
  for (const db of dbIds) {
    const table = tables.get(db);
    if (table === undefined) throw new Error(`microglia-value: dev_tables.json has no entry for ${db}`);
    const notes = loadDescriptions(join(dataDir, 'dev_databases', db, 'database_description'), table.tableNames);
    schemas.set(db, buildSchema(table, notes, { withNotes: true }));
  }
  return schemas;
}

/** Summarise the store's knowledge after distillation. */
export function knowledgeCensusOf(items: readonly { status: string; scope?: { reasonCode?: string } }[]): KnowledgeCensus {
  const byStatus: Record<string, number> = {};
  const reasons = new Set<string>();
  for (const item of items) {
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    if (item.status === 'active') {
      reasons.add(item.scope?.reasonCode ?? 'universal');
    }
  }
  const known = new Set<string>(FAILURE_CLASSES);
  const activeReasonCodes = [...reasons].sort();
  return {
    total: items.length,
    active: byStatus['active'] ?? 0,
    activeByStatus: byStatus,
    activeReasonCodes,
    unreachableReasonCodes: activeReasonCodes.filter((code) => !known.has(code)).sort(),
  };
}

/** Median and p95 of a latency sample in milliseconds, one decimal. */
export function latencySummary(samples: readonly number[]): { readonly p50: number; readonly p95: number } {
  if (samples.length === 0) return { p50: 0, p95: 0 };
  const sorted = [...samples].sort((left, right) => left - right);
  const at = (quantile: number): number => {
    const position = quantile * (sorted.length - 1);
    const low = Math.floor(position);
    const high = Math.ceil(position);
    const lowValue = sorted[low] as number;
    const highValue = sorted[high] as number;
    return lowValue + (highValue - lowValue) * (position - low);
  };
  const round = (value: number) => Math.round(value * 10) / 10;
  return { p50: round(at(0.5)), p95: round(at(0.95)) };
}

/** How many paired cases a claim needs, and what the split can resolve. */
export function powerPlanOf(n: number, discordantShare: number, barNetWins = BIRD_BAR_NET_WINS): PowerPlan {
  if (n <= 0) {
    return {
      n,
      barNetWins,
      barPp: 0,
      assumedDiscordantShare: discordantShare,
      mdePp: 100,
      casesForBar: 0,
      resolvesBarAt80: false,
    };
  }
  const barPp = (barNetWins / n) * 100;
  const discordant = Math.max(1, Math.round(discordantShare * n));
  const half = Math.round(discordant / 2);
  const resolution = pairedResolution(Math.max(0, half), Math.max(0, discordant - half), n);
  const casesForBar = casesForEffect(discordantShare, barPp / 100);
  return {
    n,
    barNetWins,
    barPp: Math.round(barPp * 100) / 100,
    assumedDiscordantShare: discordantShare,
    mdePp: Math.round(resolution.mde * 10000) / 100,
    casesForBar,
    resolvesBarAt80: resolution.mde <= barPp / 100,
  };
}

/** Minimal store surface the replay reads after distillation. */
export interface ReplayStore {
  listKnowledge(filter?: { namespace?: string }): Promise<readonly { status: string; scope?: { reasonCode?: string } }[]>;
}

/** The facade slice the replay drives. */
export interface ReplayMicroglia {
  distill(): Promise<unknown>;
  close(): Promise<void>;
}

/** Options for replaying one feedback arm. */
export interface ReplayOptions {
  readonly cases: readonly FrozenCase[];
  readonly schemas: ReadonlyMap<string, readonly SchemaTable[]>;
  readonly bridge: MicrogliaBridge;
  readonly microglia: { distill(): Promise<unknown> };
  /** Execute one statement for a case whose frozen execution failed, or throw its recorded timeout. */
  readonly failExecution: (db: string, sql: string, recordedError: string) => Promise<never>;
  /** Feed a host rating for each semantic failure (oracle simulation of a user correction). */
  readonly simulateHostFeedback: boolean;
  readonly distillEvery: number;
}

/** Replay one arm of the flywheel through the real pipeline and bridge. */
export async function replayCases(options: ReplayOptions): Promise<ReplayArm> {
  const { bridge, cases, schemas, microglia } = options;
  const failedByClass: Record<string, number> = {};
  const packs: DeliveredPack[] = [];
  const recallLatencyMs: number[] = [];
  let accepted = 0;
  let failed = 0;
  let recallCalls = 0;
  let ratingsSent = 0;
  let currentId = '';
  let currentSql = '';
  let currentDb = '';
  let currentExecutionError = false;
  let currentRecordedError = '';

  const provider = {
    id: 'frozen-replay',
    model: 'frozen-replay',
    complete: async () => ({ text: currentSql, model: 'frozen-replay' }),
  };
  const observed = bridge.observability;
  const pipeline = createPipeline({
    provider,
    maxRepairs: 1,
    observability: {
      onEvent: (event) => observed.onEvent?.(event),
      onFailure: (failure) => {
        if (failure.terminal) {
          const failureClass = failure.failureClass ?? 'unknown';
          failedByClass[failureClass] = (failedByClass[failureClass] ?? 0) + 1;
        }
        observed.onFailure?.(failure);
      },
    },
    onTraceStart: bridge.onTraceStart,
    recallOnFailure: async (failure) => {
      recallCalls += 1;
      const started = performance.now();
      const text = await bridge.recallOnFailure(failure);
      recallLatencyMs.push(performance.now() - started);
      if (text !== undefined) {
        packs.push({
          questionId: currentId,
          reasonCode: failure.failureClass,
          chars: text.length,
          tokens: Math.ceil(text.length / 4),
        });
      }
      return text;
    },
    execute: async (sql) => {
      if (currentExecutionError) {
        return options.failExecution(currentDb, sql, currentRecordedError);
      }
      return { rows: 1 };
    },
  });

  for (const [index, entry] of cases.entries()) {
    currentId = entry.id;
    currentSql = entry.sql;
    currentDb = entry.db;
    currentExecutionError = entry.executionError !== undefined;
    currentRecordedError = entry.executionError ?? '';
    const schema = schemas.get(entry.db);
    if (schema === undefined) throw new Error(`microglia-value: no schema for ${entry.db}`);
    try {
      const result = await pipeline.ask({ question: entry.question, schema });
      accepted += 1;
      await bridge.record(result.traceId as string, { sql: result.sql });
      if (options.simulateHostFeedback && !entry.passed && entry.reason !== undefined) {
        await bridge.rate(result.traceId as string, 'down', [entry.reason]);
        ratingsSent += 1;
      }
    } catch {
      failed += 1;
    }
    if ((index + 1) % options.distillEvery === 0) {
      await microglia.distill();
      await bridge.flush();
    }
  }
  await microglia.distill();
  await bridge.flush();
  return {
    questions: cases.length,
    accepted,
    failed,
    failedByClass,
    packs,
    recallCalls,
    recallLatencyMs,
    ratingsSent,
  };
}

/** Open the linked microglia package from a checkout or built directory. */
async function openLinkedMicroglia(
  packageDir: string,
  namespace: string,
): Promise<{ microglia: ReplayMicroglia; store: ReplayStore; close: () => Promise<void> }> {
  const entry = (path: string) => pathToFileURL(join(packageDir, path)).href;
  const root = (await import(entry('dist/index.js'))) as Record<string, unknown>;
  const memory = (await import(entry('dist/memory/index.js'))) as Record<string, unknown>;
  const node = (await import(entry('dist/memory/node.js'))) as Record<string, unknown>;
  const distill = (await import(entry('dist/distill/index.js'))) as Record<string, unknown>;
  const dir = mkdtempSync(join(tmpdir(), 'nl2charts-microglia-value-'));
  const EmbeddedMemory = memory['EmbeddedMemory'] as { open(journal: unknown): Promise<ReplayStore> };
  const JsonlJournal = node['JsonlJournal'] as new (options: { dir: string }) => unknown;
  const store = await EmbeddedMemory.open(new JsonlJournal({ dir }));
  const openMicroglia = root['openMicroglia'] as (options: Record<string, unknown>) => Promise<ReplayMicroglia>;
  const microglia = await openMicroglia({
    app: 'nl2charts-microglia-value',
    namespace,
    store,
    interpreter: distill['ruleInterpreter'],
  });
  return {
    microglia,
    store,
    close: async () => {
      await microglia.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Run both arms and return the report. */
export async function evaluateMicrogliaValue(settings: {
  readonly artifact: string;
  readonly data: string;
  readonly microglia: string;
  readonly arm?: string;
  readonly distillEvery?: number;
  readonly discordantShare?: number;
}): Promise<MicrogliaValueReport> {
  const arm = settings.arm ?? DEFAULT_ARM;
  const report = JSON.parse(readFileSync(settings.artifact, 'utf8')) as FrozenReport;
  const cases = frozenCasesOf(report, arm);
  const census = censusOf(cases);
  const schemas = loadSchemas(settings.data, [...new Set(cases.map((entry) => entry.db))]);
  const engines = new Map<string, Awaited<ReturnType<typeof createSqliteEngine>>>();
  // The frozen run already paid the wait for a statement it recorded as interrupted or timed
  // out; executing it again would spend the same wait, so its recorded message is reproduced
  // and classified without touching the database.
  const recordedTimeout = /\binterrupted\b|\btimeout\b|timed out|deadline/i;
  const failExecution = async (db: string, sql: string, recordedError: string): Promise<never> => {
    if (recordedTimeout.test(recordedError)) {
      throw new Error(recordedError.replace(/^execution:\s*/, ''));
    }
    let engine = engines.get(db);
    if (engine === undefined) {
      engine = await createSqliteEngine({
        path: join(settings.data, 'dev_databases', db, `${db}.sqlite`),
        readOnly: true,
      });
      engines.set(db, engine);
    }
    await engine.run(sql);
    throw new Error(`microglia-value: frozen execution failure for ${db} did not reproduce`);
  };
  const run = async (options: { readonly simulateHostFeedback: boolean; readonly distillEvery: number }) => {
    const namespace = options.simulateHostFeedback ? 'with-host-feedback' : 'observability-only';
    const linked = await openLinkedMicroglia(settings.microglia, namespace);
    const bridge = createMicrogliaBridge({
      microglia: linked.microglia as unknown as MicrogliaHost,
      task: 'query',
      model: 'frozen-replay',
      promptVersion: arm,
    });
    try {
      const armResult = await replayCases({
        cases,
        schemas,
        bridge,
        microglia: { distill: () => linked.microglia.distill() },
        failExecution,
        simulateHostFeedback: options.simulateHostFeedback,
        distillEvery: options.distillEvery,
      });
      const knowledge = knowledgeCensusOf(await linked.store.listKnowledge({ namespace }));
      return { ...armResult, knowledge };
    } finally {
      await linked.close();
    }
  };
  const distillEvery = settings.distillEvery ?? 200;
  const observabilityOnly = await run({ simulateHostFeedback: false, distillEvery });
  const hostFeedbackSimulation = await run({ simulateHostFeedback: true, distillEvery });
  const power = powerPlanOf(cases.length, settings.discordantShare ?? 0.037);
  return {
    kind: 'bird-microglia-zero-call-replay',
    split: 'bird-dev',
    arm,
    census,
    observabilityOnly,
    hostFeedbackSimulation,
    power,
    verdict: {
      connector: 'accepted',
      accuracyLift: 'unproven',
      reason:
        'zero-call replay: callbacks see only stage-reporting failures, the bridge delivers packs only after those failures, '
        + 'and semantic-failure rules activated by host feedback have no pipeline failure class that can recall them; '
        + 'a live paired dispatch is required to price any accuracy delta',
    },
  };
}

/** CLI arguments. */
export interface ValueArgs {
  readonly artifact: string;
  readonly data: string;
  readonly microglia: string;
  readonly arm: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): ValueArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--data', '--microglia', '--arm', '--out'].includes(flag)) {
      throw new Error(
        `microglia-value: bad argument '${String(flag)}' `
        + '(usage: --artifact <path> --data <bird split dir> --microglia <package dir> [--arm <name>] --out <path>)',
      );
    }
    values.set(flag, value);
  }
  const required = (flag: '--artifact' | '--data' | '--microglia' | '--out'): string => {
    const value = values.get(flag);
    if (value === undefined) throw new Error(`microglia-value: ${flag} <path> is required`);
    return value;
  };
  return {
    artifact: required('--artifact'),
    data: required('--data'),
    microglia: required('--microglia'),
    arm: values.get('--arm') ?? DEFAULT_ARM,
    out: required('--out'),
  };
}

/** CLI entry point. */
export async function main(argv: readonly string[]): Promise<number> {
  const settings = parseArgs(argv);
  if (!existsSync(settings.microglia)) throw new Error(`microglia-value: no microglia package at ${settings.microglia}`);
  const report = await evaluateMicrogliaValue(settings);
  mkdirSync(dirname(resolve(settings.out)), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `microglia-value: ${report.census.total} cases, ${(report.census.observabilityVisibleShare * 100).toFixed(1)}% `
    + 'of questions end in a callback-visible failure; '
    + `obs packs ${report.observabilityOnly.packs.length}, feedback packs ${report.hostFeedbackSimulation.packs.length}; `
    + `unreachable active reasons: ${[
      ...report.observabilityOnly.knowledge.unreachableReasonCodes,
      ...report.hostFeedbackSimulation.knowledge.unreachableReasonCodes,
    ].join(',') || 'none'}`,
  );
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
