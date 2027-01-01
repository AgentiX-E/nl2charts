/**
 * CLI assembly for the credentialed DPC/APEX producer.
 *
 * The model-driven core lives in `produce.ts` as injected pure logic. This file
 * is the thin shell that gives it real teeth: it reads the BIRD question and
 * table files, builds a provider and an execution oracle from deployment-owned
 * credentials, executes each gold statement to obtain the authority result that
 * anchors the DPC reference, and writes the two artifacts the readouts score.
 *
 * No credential is read or stored here — the provider factory receives the key
 * from the workflow's environment. No number is invented: every candidate row in
 * the artifact comes from a real `oracle.run` against the real SQLite database.
 *
 * Everything with I/O is behind `ProducerDeps`, so the whole assembly is tested
 * end to end with an in-process oracle and a scripted provider — no mock of our
 * own code, no network, no credential.
 */
import { llmTargetFromEnv } from '../providers.js';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import { loadQuestions, loadTables } from './data.js';
import type { BirdQuestion, BirdTable } from './data.js';
import { createOracle } from './oracle.js';
import { deriveSecondParadigmReference } from './secondParadigm.js';
import {
  produceApexArtifact,
  produceDpcArtifact,
  toProduceQuestions,
} from './produce.js';
import type { ProduceExecutor, ProduceQuestion, ProduceReference } from './produce.js';
import type { DpcArtifact, DpcReferenceSource } from './dpc.js';
import type { ApexArtifact } from './apex.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface ProducerConfig {
  readonly questionsFile: string;
  readonly tablesFile: string;
  readonly dpcOut: string;
  readonly apexOut: string;
  readonly limit: number;
  readonly candidates: number;
  readonly maxSteps: number;
  readonly recordedAt: string;
  readonly dataset: string;
  /** `gold` (calibration upper bound, default) or `derived` (product-reachable). */
  readonly referenceMode?: DpcReferenceSource;
  /** Opt-in APEX convergence lever; off by default so the shipped loop is unchanged. */
  readonly budgetHint?: boolean;
}

/** Parse the CLI flags. Returns a config or throws on a missing required flag. */
export function parseProducerArgs(argv: readonly string[]): ProducerConfig {
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const questionsFile = flag('--questions');
  const tablesFile = flag('--tables') ?? 'eval/.cache/bird/minidev/MINIDEV/dev_tables.json';
  const dpcOut = flag('--dpc-out');
  const apexOut = flag('--apex-out');
  if (questionsFile === undefined) throw new Error('--questions <file> is required');
  if (dpcOut === undefined) throw new Error('--dpc-out <file> is required');
  if (apexOut === undefined) throw new Error('--apex-out <file> is required');
  const integer = (name: string, fallback: number): number => {
    const raw = flag(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const mode = flag('--reference-mode');
  return {
    questionsFile,
    tablesFile,
    dpcOut,
    apexOut,
    limit: integer('--limit', 0),
    candidates: integer('--candidates', 3),
    maxSteps: integer('--max-steps', 6),
    recordedAt: flag('--recorded-at') ?? new Date().toISOString(),
    dataset: flag('--dataset') ?? 'bird-minidev',
    referenceMode: mode === 'derived' ? 'derived' : 'gold',
    budgetHint: argv.includes('--budget-hint'),
  };
}

/** Build the authority-result function by executing each question's gold SQL. */
export function referenceFromGold(execute: ProduceExecutor): ProduceReference {
  return async (question: ProduceQuestion): Promise<readonly (readonly unknown[])[]> => {
    const result = await execute(question.db, question.goldSql);
    return result.ok ? result.rows : [];
  };
}

/**
 * Build a product-reachable reference through independent recomputation.
 *
 * Unlike `referenceFromGold` this never reads the gold statement: it asks the
 * injected provider for a fresh statement from schema + evidence alone, runs it
 * on the real data, and uses the resulting rows. A product can reproduce the
 * same reference on its own data, which is what removes the experiment/product
 * split. Kept as an opt-in mode so the shipped calibration numbers stay stable.
 */
export function referenceFromDerivation(
  provider: LlmProvider,
  execute: ProduceExecutor,
  options: { maxAttempts?: number; temperature?: number | null } = {},
): ProduceReference {
  return async (question: ProduceQuestion): Promise<readonly (readonly unknown[])[]> =>
    deriveSecondParadigmReference({
      question: question.question,
      schema: question.schema,
      evidence: question.evidence,
      provider,
      execute,
      db: question.db,
      ...options,
    });
}

/** Everything with side effects, injected so the assembly can be tested in-process. */
export interface ProducerDeps {
  readonly provider: LlmProvider;
  readonly execute: ProduceExecutor;
  readonly loadQuestions: (file: string) => readonly BirdQuestion[];
  readonly loadTables: (file: string) => ReadonlyMap<string, BirdTable>;
  readonly write: (path: string, data: unknown) => void;
}

/** Run the whole assembly and write both artifacts. */
export async function buildProducer(
  config: ProducerConfig,
  deps: ProducerDeps,
): Promise<{ dpc: DpcArtifact; apex: ApexArtifact }> {
  const questions = deps.loadQuestions(config.questionsFile);
  const tables = deps.loadTables(config.tablesFile);
  // Gold rows are filled by referenceFromGold at production time; the mapper needs
  // a placeholder map only to decide eligibility by id. The real gold rows are
  // resolved by executing the statement, so an unexecutable gold is dropped later.
  const eligibility = new Map<number, readonly (readonly unknown[])[]>(
    questions.map((row) => [row.question_id, []]),
  );
  const prepared = toProduceQuestions(questions, tables, eligibility, config.limit);
  const derived = (config.referenceMode ?? 'gold') === 'derived';
  const reference = derived
    ? referenceFromDerivation(deps.provider, deps.execute)
    : referenceFromGold(deps.execute);

  const dpc = await produceDpcArtifact({
    questions: prepared,
    provider: deps.provider,
    execute: deps.execute,
    reference,
    candidatesPerQuestion: config.candidates,
    recordedAt: config.recordedAt,
    dataset: config.dataset,
    referenceSource: derived ? 'derived' : 'gold',
  });
  const apex = await produceApexArtifact({
    questions: prepared,
    provider: deps.provider,
    execute: deps.execute,
    maxSteps: config.maxSteps,
    recordedAt: config.recordedAt,
    dataset: config.dataset,
    budgetHint: config.budgetHint,
  });
  deps.write(config.dpcOut, dpc);
  deps.write(config.apexOut, apex);
  return { dpc, apex };
}

/** A minimal oracle surface, so a test can supply an in-process executor. */
export interface OracleLike {
  run(db: string, sql: string): Promise<{ ok: boolean; rows: readonly (readonly unknown[])[]; columns: readonly string[] }>;
  close(): Promise<void>;
}

/** Factories behind productionDeps, injected so the assembly itself can be tested. */
export interface ProductionFactories {
  readonly provider: (env: Readonly<Record<string, string | undefined>>) => LlmProvider;
  readonly oracle: (env: Readonly<Record<string, string | undefined>>) => OracleLike;
  readonly write: (path: string, data: unknown) => void;
}

const defaultFactories: ProductionFactories = {
  provider: (env) => {
    const target = llmTargetFromEnv(env, { keyOrder: 'vendorFirst' });
    return createHttpProvider({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      retries: 4,
      retryDelayMs: 1000,
      timeoutMs: 300000,
    });
  },
  oracle: (env) => createOracle(
    resolve('eval/bird/oracle.py'),
    env.BIRD_DATABASES ?? 'eval/.cache/bird/minidev/MINIDEV/dev_databases',
  ),
  write: (path, data) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  },
};

/** Construct the production dependencies from the deployment environment. */
export function productionDeps(
  env: Readonly<Record<string, string | undefined>>,
  factories: ProductionFactories = defaultFactories,
): { deps: ProducerDeps; close: () => Promise<void> } {
  const provider = factories.provider(env);
  const oracle = factories.oracle(env);
  const execute: ProduceExecutor = async (db, sql) => {
    const result = await oracle.run(db, sql);
    return { ok: result.ok, rows: result.rows, columns: result.columns };
  };
  return {
    deps: {
      provider,
      execute,
      loadQuestions,
      loadTables,
      write: factories.write,
    },
    close: () => oracle.close(),
  };
}

export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  return argv1 !== undefined && pathToFileURL(argv1).href === moduleUrl;
}

export interface MainOptions {
  readonly factories?: ProductionFactories;
  readonly log?: (line: string) => void;
}

/** CLI entry: returns an exit code rather than calling process.exit. */
export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  options: MainOptions = {},
): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const factories = options.factories ?? defaultFactories;
  try {
    const config = parseProducerArgs(argv);
    const { deps, close } = productionDeps(env, factories);
    try {
      const { dpc, apex } = await buildProducer(config, deps);
      log(`producer: ${String(dpc.cases.length)} DPC cases, ${String(apex.traces.length)} APEX traces`);
      log(`producer: wrote ${config.dpcOut} and ${config.apexOut}`);
      return 0;
    } finally {
      await close();
    }
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
