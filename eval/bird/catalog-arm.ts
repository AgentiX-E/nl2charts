/**
 * The product path's first reading: the schema a database reports, against the schema the corpus ships.
 *
 * Every number this repository has published on BIRD was taken on a harness that built its own
 * `SchemaTable[]` from `dev_tables.json` and `database_description/*.csv`: column comments,
 * humanised labels and join hints included. The product no longer receives a schema; it reads the
 * one the database reports (`readCatalog` in `packages/node`, wired by `askOptionsFor` in the CLI
 * host) which has names, types and foreign keys and nothing else. Until this instrument runs, the
 * gap between the two is a sentence rather than a reading.
 *
 * Two arms, paired question by question, on the same commit, model and `maxRows`:
 *
 * - `catalog` — the server holds the catalog read from the SQLite file, and the call omits `schema`.
 *   The payload names `schemaSource: 'server'`.
 * - `corpus` — the same server, the same call, with the corpus schema passed as the caller's own
 *   `schema`. The payload names `schemaSource: 'caller'`.
 *
 * Those two payload fields are the instrument's self-proof: the arms differ in which schema
 * answered, and the answer says which one it was. A run whose payloads name another source is
 * refused rather than reported.
 *
 * Pre-registered criterion: if the corpus arm's execution accuracy exceeds the catalog arm's
 * (`corpus - catalog > 0`) and the exact McNemar test over the two discordant counts has
 * `p < 0.05`, the verdict is `catalog-insufficient` and the difference is how much the evidence
 * file (the tool's `evidence` argument) is worth. Otherwise the verdict is
 * `catalog-sufficient-or-indistinguishable`.
 *
 *   pnpm bench:bird:catalog
 *   pnpm bench:bird:catalog --limit 20 --out eval/out/bird-catalog.json
 */
import { defaultLlmModel, llmKeyHint, llmTargetFromEnv } from '../providers.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttpProvider, withCallCounter } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, SchemaTable } from '@agentix-e/nl2charts-ai';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, EngineResult, Runner } from '@agentix-e/nl2charts-core';
import { askQuestion } from '@agentix-e/nl2charts-mcp';
import type { AskContext, AskOptions, ToolFailure } from '@agentix-e/nl2charts-mcp';
import {
  compareArms,
  judgeOfficial,
  judgeStrict,
  mcnemarExact,
  summarise,
  toTuples,
  wilsonInterval,
} from '@agentix-e/nl2charts-devkit';
import type { MatchReason } from '@agentix-e/nl2charts-devkit';
import { askOptionsFor } from '../../packages/cli/src/ask.js';
import { runIfEntry } from '../graph/entry.js';
import { buildSchema, loadDescriptions, loadQuestionSet, loadTables, stratifiedSample } from './data.js';
import type { BirdQuestion } from './data.js';
import { createOracle } from './oracle.js';
import type { Oracle } from './oracle.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

/** Corpus name as the artifact records it. */
export const CATALOG_CORPUS = 'bird-mini-dev';

/** The two arms, in reporting order. */
export const ARMS = ['catalog', 'corpus'] as const;
export type ArmName = (typeof ARMS)[number];

/**
 * The `schemaSource` each arm's payload must carry.
 *
 * `server` means the model read the tables the server read from the database; `caller` means it
 * read the tables the caller passed. The mapping is the self-proof, not a label chosen after the
 * fact, so it is a constant both the assertion and the report read.
 */
export const EXPECTED_SOURCE: Readonly<Record<ArmName, 'server' | 'caller'>> = {
  catalog: 'server',
  corpus: 'caller',
};

/** The sentence the criterion was registered as, carried in the artifact. */
export const PREREGISTRATION =
  'Paired per question on BIRD Mini-Dev, same commit, model and maxRows. If corpus EX - catalog EX > 0 and ' +
  'exact McNemar p < 0.05, the verdict is catalog-insufficient; otherwise catalog-sufficient-or-indistinguishable. ' +
  'Schema sources are proven by the payload: catalog arm schemaSource=server, corpus arm schemaSource=caller.';

export type Verdict = 'catalog-insufficient' | 'catalog-sufficient-or-indistinguishable';

/** Token and call counters one case spent. */
export interface CaseTokens {
  readonly prompt: number;
  readonly completion: number;
  readonly cached: number;
  readonly unbilled: number;
}

/** One arm's answer to one question. */
export interface CaseRecord {
  readonly id: string;
  readonly db: string;
  readonly arm: ArmName;
  readonly passed: boolean;
  readonly strict: boolean;
  readonly reason: MatchReason | 'error';
  readonly sql: string;
  readonly attempts: number;
  readonly calls: number;
  readonly tokens: CaseTokens;
  /** The schema the payload said answered. Absent when the tool returned a failure. */
  readonly schemaSource?: string;
  readonly schemaTables?: number;
  readonly error?: string;
}

/** One arm over the evaluated questions. */
export interface ArmSummary {
  readonly arm: ArmName;
  readonly expectedSource: 'server' | 'caller';
  readonly observedSources: Readonly<Record<string, number>>;
  readonly total: number;
  readonly passed: number;
  readonly strictPassed: number;
  readonly accuracy: number;
  readonly wilson: { readonly low: number; readonly high: number };
  readonly calls: number;
  readonly tokens: CaseTokens;
}

/** The paired reading: corpus minus catalog, with the exact test over discordant pairs. */
export interface PairedSummary {
  readonly onlyCatalog: number;
  readonly onlyCorpus: number;
  readonly both: number;
  readonly neither: number;
  readonly total: number;
  readonly discordant: number;
  readonly deltaPp: number;
  readonly p: number;
}

/** The artifact the workflow uploads and the docs quote. */
export interface CatalogReading {
  readonly corpus: typeof CATALOG_CORPUS;
  readonly split: 'minidev';
  readonly model: string;
  readonly maxRows: number;
  readonly rows: number;
  readonly repeats: number;
  readonly digest: string;
  readonly questions: number;
  readonly evaluated: number;
  readonly excluded: readonly { readonly id: number; readonly db: string; readonly error: string }[];
  readonly arms: readonly ArmSummary[];
  readonly paired: PairedSummary;
  readonly verdict: Verdict;
  readonly preregistration: string;
  readonly cases: readonly CaseRecord[];
}

/** What the command line asked for. */
export interface Options {
  readonly tables: string;
  readonly questions: string;
  readonly descriptions: string;
  readonly databases: string;
  readonly oracle: string;
  readonly out: string;
  readonly model: string;
  readonly maxRows: number;
  readonly concurrency: number;
  readonly limit?: number;
}

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--${name} must be a positive integer, got '${raw}'`);
  }
  return parsed;
}

export function parseArgs(argv: readonly string[]): Options {
  const read = (name: string, fallback: string): string => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 && argv[at + 1] !== undefined ? (argv[at + 1] as string) : fallback;
  };
  const data = join(ROOT, 'eval/.cache/bird/minidev/MINIDEV');
  const rawLimit = read('limit', '');
  return {
    tables: read('tables', join(data, 'dev_tables.json')),
    questions: read('questions', join(data, 'mini_dev_sqlite.json')),
    descriptions: read('descriptions', join(data, 'dev_databases')),
    databases: read('databases', join(data, 'dev_databases')),
    oracle: read('oracle', join(ROOT, 'eval/bird/oracle.py')),
    out: read('out', join(ROOT, 'eval/out/bird-catalog.json')),
    model: read('model', defaultLlmModel()),
    maxRows: positiveInt('max-rows', read('max-rows', ''), 10_000),
    concurrency: positiveInt('concurrency', read('concurrency', ''), 8),
    ...(rawLimit.trim() === '' ? {} : { limit: positiveInt('limit', rawLimit, 1) }),
  };
}

/** The tables the server reads out of the open database, through the CLI host's own helper. */
export async function catalogAskFor(runner: Runner, provider: LlmProvider): Promise<AskOptions> {
  const resolved = await askOptionsFor(
    runner,
    { baseUrl: 'http://catalog.instrument/v1', model: 'catalog', apiKey: 'unused' },
    () => provider,
  );
  if ('error' in resolved) throw new Error(`the catalog could not be read: ${resolved.error}`);
  return resolved.ask;
}

/**
 * An engine over the BIRD oracle rather than `node:sqlite`.
 *
 * The arm executes whatever statement the model wrote, and the runner's timeout is a race against
 * an abort signal: a synchronous `node:sqlite` call blocks the event loop inside `statement.all()`,
 * so that race never fires and one runaway join freezes the whole process until the job's wall
 * clock kills it (the first dispatch, run 49326182101, did exactly that). The oracle runs SQLite in
 * a separate process with a progress-handler deadline (`oracle.py`), so a pathological statement
 * returns as an engine error the repair loop can diagnose. It is also the driver the official judge
 * uses, so predicted and gold statements execute through the same engine.
 */
export function oracleEngine(oracle: Pick<Oracle, 'run'>, db: string): Engine {
  return {
    id: 'oracle',
    dialect: 'sqlite',
    streaming: false,
    async run(sql: string): Promise<EngineResult> {
      const result = await oracle.run(db, sql);
      if (!result.ok) throw new Error(result.error ?? 'statement failed');
      return {
        columns: result.columns,
        rows: result.rows.map((row) =>
          Object.fromEntries(result.columns.map((column, index) => [column, row[index]])),
        ),
      };
    },
    async close() {},
  };
}

/** A runner backed by the oracle, so every statement carries the judge's deadline. */
export function openOracleRunner(oracle: Pick<Oracle, 'run'>, db: string, maxRows: number): Runner {
  return createRunner({ engine: oracleEngine(oracle, db), maxRows });
}

function isFailure(value: Record<string, unknown> | ToolFailure): value is ToolFailure {
  return !('sql' in value);
}

function caseOf(
  question: BirdQuestion,
  arm: ArmName,
  payload: Record<string, unknown> | ToolFailure,
  expected: readonly (readonly unknown[])[],
  calls: number,
  tokens: CaseTokens,
): CaseRecord {
  const id = String(question.question_id);
  if (isFailure(payload)) {
    return {
      id,
      db: question.db_id,
      arm,
      passed: false,
      strict: false,
      reason: 'error',
      sql: '',
      attempts: 0,
      calls,
      tokens,
      error: payload.message,
    };
  }
  const predicted = toTuples({
    columns: payload.columns as readonly string[],
    rows: payload.rows as readonly Readonly<Record<string, unknown>>[],
  });
  const reason = judgeOfficial(expected, predicted);
  return {
    id,
    db: question.db_id,
    arm,
    passed: reason === 'match',
    strict: judgeStrict(expected, predicted) === 'match',
    reason,
    sql: payload.sql as string,
    attempts: payload.attempts as number,
    calls,
    tokens,
    schemaSource: String(payload.schemaSource),
    schemaTables: Number(payload.schemaTables),
  };
}

async function mapPool<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

export function summariseArm(arm: ArmName, records: readonly CaseRecord[]): ArmSummary {
  const base = summarise(arm, records);
  const observedSources: Record<string, number> = {};
  const tokens = { prompt: 0, completion: 0, cached: 0, unbilled: 0 };
  let calls = 0;
  let strictPassed = 0;
  for (const record of records) {
    if (record.strict) strictPassed += 1;
    calls += record.calls;
    tokens.prompt += record.tokens.prompt;
    tokens.completion += record.tokens.completion;
    tokens.cached += record.tokens.cached;
    tokens.unbilled += record.tokens.unbilled;
    if (record.schemaSource === undefined) continue;
    observedSources[record.schemaSource] = (observedSources[record.schemaSource] ?? 0) + 1;
  }
  return {
    arm,
    expectedSource: EXPECTED_SOURCE[arm],
    observedSources,
    total: base.total,
    passed: base.passed,
    strictPassed,
    accuracy: base.accuracy,
    wilson: wilsonInterval(base.passed, base.total),
    calls,
    tokens,
  };
}

export function assertSelfProof(arm: ArmName, records: readonly CaseRecord[]): void {
  const expected = EXPECTED_SOURCE[arm];
  const wrong = records.find((record) => record.schemaSource !== undefined && record.schemaSource !== expected);
  if (wrong !== undefined) {
    throw new Error(
      `${arm}: case ${wrong.id} reported schemaSource '${String(wrong.schemaSource)}', expected '${expected}'`,
    );
  }
  if (!records.some((record) => record.schemaSource === expected)) {
    throw new Error(`${arm}: no payload reported schemaSource '${expected}', so the arm's schema is not proven`);
  }
}

export function verdictOf(catalogOnly: number, corpusOnly: number, delta: number): Verdict {
  return delta > 0 && mcnemarExact(catalogOnly, corpusOnly) < 0.05
    ? 'catalog-insufficient'
    : 'catalog-sufficient-or-indistinguishable';
}

/** What the instrument needs from the outside world. Tests replace the model and the oracle. */
export interface ReadingDeps {
  readonly provider: LlmProvider;
  readonly oracle: Pick<Oracle, 'run'>;
  readonly openRunner?: (db: string, maxRows: number) => Promise<Runner>;
  readonly ask?: (context: AskContext, args: Record<string, unknown>) => Promise<Record<string, unknown> | ToolFailure>;
}

export async function readCatalogArm(options: Options, deps: ReadingDeps): Promise<CatalogReading> {
  const ask = deps.ask ?? askQuestion;
  const openRunner =
    deps.openRunner ?? ((db: string, maxRows: number) => Promise.resolve(openOracleRunner(deps.oracle, db, maxRows)));
  const set = loadQuestionSet(options.questions);
  const questions = options.limit === undefined ? set.questions : stratifiedSample(set.questions, options.limit);
  const tables = loadTables(options.tables);
  const corpusCache = new Map<string, readonly SchemaTable[]>();
  const corpusFor = (db: string): readonly SchemaTable[] => {
    const cached = corpusCache.get(db);
    if (cached !== undefined) return cached;
    const table = tables.get(db);
    if (table === undefined) throw new Error(`no table definition for database '${db}' in ${options.tables}`);
    const schema = buildSchema(
      table,
      loadDescriptions(join(options.descriptions, db, 'database_description'), table.tableNames),
      { withNotes: true },
    );
    corpusCache.set(db, schema);
    return schema;
  };
  const dbs = [...new Set(questions.map((question) => question.db_id))];
  const servers = new Map<string, { readonly runner: Runner; readonly ask: AskOptions }>();
  try {
    for (const db of dbs) {
      const runner = await openRunner(db, options.maxRows);
      servers.set(db, { runner, ask: await catalogAskFor(runner, deps.provider) });
    }
    const gold = new Map<number, readonly (readonly unknown[])[]>();
    const excluded: { id: number; db: string; error: string }[] = [];
    for (const question of questions) {
      const result = await deps.oracle.run(question.db_id, question.SQL);
      if (result.ok) gold.set(question.question_id, result.rows);
      else excluded.push({ id: question.question_id, db: question.db_id, error: result.error ?? 'unknown' });
    }
    const evaluated = questions.filter((question) => gold.has(question.question_id));
    if (evaluated.length === 0) throw new Error('no question was evaluated: every gold statement failed or the selection is empty');
    const perQuestion: CaseRecord[][] = evaluated.map(() => []);
    await mapPool(evaluated, options.concurrency, async (question, index) => {
      const server = servers.get(question.db_id) as { readonly runner: Runner; readonly ask: AskOptions };
      const corpusSchema = corpusFor(question.db_id);
      const baseArgs: Record<string, unknown> = {
        question: question.question,
        ...(question.evidence.trim().length === 0 ? {} : { evidence: question.evidence }),
      };
      const records: CaseRecord[] = [];
      for (const arm of ARMS) {
        const counter = withCallCounter(deps.provider);
        const context: AskContext = { runner: server.runner, ask: { ...server.ask, provider: counter.provider } };
        const args = arm === 'corpus' ? { ...baseArgs, schema: corpusSchema } : baseArgs;
        let payload: Record<string, unknown> | ToolFailure;
        try {
          payload = await ask(context, args);
        } catch (error) {
          payload = { code: -32000, message: error instanceof Error ? error.message : String(error) };
        }
        const usage = counter.usage();
        records.push(
          caseOf(
            question,
            arm,
            payload,
            gold.get(question.question_id) as readonly (readonly unknown[])[],
            counter.calls(),
            {
              prompt: usage.promptTokens,
              completion: usage.completionTokens,
              cached: usage.cachedTokens,
              unbilled: usage.unbilled,
            },
          ),
        );
      }
      perQuestion[index] = records;
    });
    const cases = perQuestion.flat();
    for (const arm of ARMS) assertSelfProof(arm, cases.filter((record) => record.arm === arm));
    const catalogRecords = cases.filter((record) => record.arm === 'catalog');
    const corpusRecords = cases.filter((record) => record.arm === 'corpus');
    const comparison = compareArms(summarise('catalog', catalogRecords), summarise('corpus', corpusRecords));
    const p = mcnemarExact(comparison.onlyFirst, comparison.onlySecond);
    return {
      corpus: CATALOG_CORPUS,
      split: 'minidev',
      model: options.model,
      maxRows: options.maxRows,
      rows: set.rows,
      repeats: set.repeats.length,
      digest: set.digest,
      questions: questions.length,
      evaluated: evaluated.length,
      excluded,
      arms: [summariseArm('catalog', catalogRecords), summariseArm('corpus', corpusRecords)],
      paired: {
        onlyCatalog: comparison.onlyFirst,
        onlyCorpus: comparison.onlySecond,
        both: comparison.both,
        neither: comparison.neither,
        total: comparison.total,
        discordant: comparison.discordant,
        deltaPp: comparison.delta * 100,
        p,
      },
      verdict: verdictOf(comparison.onlyFirst, comparison.onlySecond, comparison.delta),
      preregistration: PREREGISTRATION,
      cases,
    };
  } finally {
    for (const { runner } of servers.values()) await runner.close();
  }
}

export function describeReading(reading: CatalogReading): readonly string[] {
  const lines = [
    `${reading.corpus}: ${String(reading.questions)} selected, ${String(reading.evaluated)} evaluated, ` +
      `${String(reading.excluded.length)} excluded (gold did not run)`,
    `model ${reading.model}, maxRows ${String(reading.maxRows)}`,
  ];
  for (const arm of reading.arms) {
    lines.push(
      `${arm.arm.padEnd(8)} ${String(arm.passed)}/${String(arm.total)} ${(arm.accuracy * 100).toFixed(2)}% ` +
        `[${(arm.wilson.low * 100).toFixed(2)}, ${(arm.wilson.high * 100).toFixed(2)}] ` +
        `schemaSource=${JSON.stringify(arm.observedSources)} calls=${String(arm.calls)}`,
    );
  }
  const paired = reading.paired;
  lines.push(
    `paired: catalog-only ${String(paired.onlyCatalog)}, corpus-only ${String(paired.onlyCorpus)}, ` +
      `both ${String(paired.both)}, neither ${String(paired.neither)}; ` +
      `corpus-catalog ${paired.deltaPp >= 0 ? '+' : ''}${paired.deltaPp.toFixed(2)}pp, ` +
      `McNemar p=${paired.p.toFixed(4)}`,
  );
  lines.push(`verdict: ${reading.verdict}`);
  return lines;
}

/** What the CLI may be given in place of the network and the Python oracle. */
export interface MainDeps extends Partial<ReadingDeps> {
  readonly log?: (line: string) => void;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: MainDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const model = env.LLM_MODEL ?? options.model;
  const target = llmTargetFromEnv(env, { model });
  if (target.apiKey === '' && deps.provider === undefined) {
    console.error(`bench:bird:catalog needs ${llmKeyHint()}, or an injected provider`);
    return 2;
  }
  const provider = deps.provider ?? createHttpProvider({ baseUrl: target.baseUrl, model, apiKey: target.apiKey });
  let oracle = deps.oracle;
  let ownOracle: Oracle | undefined;
  if (oracle === undefined) {
    ownOracle = createOracle(options.oracle, options.databases);
    oracle = ownOracle;
  }
  try {
    const reading = await readCatalogArm(
      { ...options, model },
      {
        provider,
        oracle,
        ...(deps.openRunner === undefined ? {} : { openRunner: deps.openRunner }),
        ...(deps.ask === undefined ? {} : { ask: deps.ask }),
      },
    );
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(reading, null, 2)}\n`);
    for (const line of describeReading(reading)) log(line);
    return 0;
  } finally {
    if (ownOracle !== undefined) await ownOracle.close();
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
