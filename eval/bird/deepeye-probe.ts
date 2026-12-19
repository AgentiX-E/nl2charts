/**
 * Zero-LLM helpers for the DeepEye Gate 1 fast-fail probe.
 *
 * Round 423 pre-registered a 25-question probe on DeepEye-only BIRD dev questions
 * (questions the frozen one-call arm gets wrong and DeepEye's released predictions get right)
 * with a CNY 8.69 ceiling. This module is the part of the dispatch workflow that can be
 * unit-tested and never spends a call: it narrows the official dev split to the pre-registered
 * ids, renders the upstream config with the API key taken from the environment, adds up the
 * bill recorded in upstream dataset snapshots so the workflow can stop at the ceiling, and
 * scores the exported predictions with the same SQLite oracle the rest of the harness uses.
 *
 *   tsx eval/bird/deepeye-probe.ts subset --dev dev.json --out dev.25.json
 *   tsx eval/bird/deepeye-probe.ts render-config --template cfg.toml --out local.toml
 *   tsx eval/bird/deepeye-probe.ts guard --snapshot items.jsonl
 *   tsx eval/bird/deepeye-probe.ts score --predictions predictions.json --dev dev.json \
 *       --db-root dev_databases --out score.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { judgeSql } from './align-replay-run.js';
import { createOracle } from './oracle.js';
import type { Oracle } from './oracle.js';

/**
 * The 25 DeepEye-only question ids drawn in round 423 (`questionIds` in
 * readings/423/deepeye-fastfail-423.json): stratified by database, ordered by
 * sha256("r423-deepeye-fastfail:" + id). Frozen before any call.
 */
export const GATE1_IDS: readonly number[] = [
  4, 57, 98, 131, 214, 411, 451, 517, 610, 711, 736, 766, 860, 948, 957, 1017, 1042, 1235, 1276,
  1296, 1298, 1376, 1407, 1512, 1526,
];

/** Ceiling registered in round 423: 25 x CNY 0.2317 projected, x 1.5 safety = CNY 8.69. */
export const CEILING_YUAN = 8.69;

/** Gate 1 passes only at >= 14/25 captured; <= 13/25 stops the probe. */
export const PASS_AT_LEAST = 14;

/** `deepseek-chat` list price per million tokens, same table as eval/price.ts. */
export const PRICE_YUAN_PER_MILLION = { prompt: 2, completion: 8 } as const;

/** Placeholder in eval/bird/deepeye-upstream/config-bird-dev.toml. */
export const KEY_PLACEHOLDER = '__DEEPSEEK_API_KEY__';

/** Upstream DeepEye-SQL commit the workflow checks out and patches. */
export const UPSTREAM_COMMIT = '252ab45a7adf9f88fb93d1ff27ca019d20f0449a';

const ORACLE_SCRIPT = resolve(new URL('..', import.meta.url).pathname, 'bird/oracle.py');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Keep only the pre-registered questions from the official dev JSON.
 *
 * The upstream loader reads every row of `dev.json`; narrowing the data file instead of the
 * code keeps the pinned upstream source untouched by the subset decision. A missing id or a
 * duplicate row is an error — silently scoring 24 questions would move the denominator.
 */
export function filterDev(raw: unknown, ids: readonly number[] = GATE1_IDS): Record<string, unknown>[] {
  if (!Array.isArray(raw)) throw new Error('dev json must be an array');
  const wanted = new Set(ids);
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<number>();
  for (const row of raw) {
    if (!isRecord(row)) continue;
    const id = row.question_id;
    if (typeof id !== 'number' || !wanted.has(id)) continue;
    if (seen.has(id)) throw new Error(`dev json repeats question_id ${String(id)}`);
    seen.add(id);
    rows.push(row);
  }
  if (seen.size !== wanted.size) throw new Error(`dev subset has ${String(seen.size)} questions, expected ${String(wanted.size)}`);
  return rows;
}

/**
 * Put the API key into the committed config template.
 *
 * The template is data and committed; the key is not and never is. A template without the
 * placeholder is refused because writing a key into nobody's field would dispatch with an
 * empty credential, and a leftover placeholder is refused for the same reason in reverse.
 */
export function renderConfig(template: string, apiKey: string): string {
  const key = apiKey.trim();
  if (key === '') throw new Error('DEEPSEEK_API_KEY is empty');
  if (!template.includes(KEY_PLACEHOLDER)) throw new Error('config template has no API key placeholder');
  const rendered = template.split(KEY_PLACEHOLDER).join(key);
  if (rendered.includes(KEY_PLACEHOLDER)) throw new Error('config template still holds the API key placeholder');
  return rendered;
}

export interface TokenTotals {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly items: number;
  /** Tokens billed to preliminary SQL generation that upstream snapshots keep out of total_llm_cost. */
  readonly hiddenPreliminaryPrompt: number;
  readonly hiddenPreliminaryCompletion: number;
}

/**
 * Preliminary SQL token usage that upstream run_few_shot_preparation records only in
 * `input.few_shot_preparation_metadata.preliminary_sql.token_usage` and never adds to
 * `pipeline_artifacts.metrics.total_llm_cost`.
 *
 * The 2026-12-19 live run exposed this: the guard read 12,802/987 prompt/completion before
 * and after preparation while the metadata held 1,198,316/98,473 more, so the run crossed
 * the CNY 8.69 ceiling (list price CNY 10.6361) without the guard firing. The count is part
 * of the bill from the preparation stage onward and stays constant across later snapshots.
 *
 * Fail-closed: a snapshot before preparation has no metadata and contributes zero, but once
 * a usage block or a generated source is present, anything unreadable throws. Treating a
 * malformed usage as zero would silently reopen the same blind spot.
 */
export function hiddenPreliminaryTokens(record: unknown): { prompt: number; completion: number } {
  if (!isRecord(record)) return { prompt: 0, completion: 0 };
  const input = record.input;
  if (!isRecord(input)) return { prompt: 0, completion: 0 };
  const metadata = input.few_shot_preparation_metadata;
  if (!isRecord(metadata)) return { prompt: 0, completion: 0 };
  const preliminary = metadata.preliminary_sql;
  if (!isRecord(preliminary)) return { prompt: 0, completion: 0 };
  const usage = preliminary.token_usage;
  if (usage === undefined || usage === null) {
    if (preliminary.source === 'generated') throw new Error('generated preliminary_sql has no token_usage');
    return { prompt: 0, completion: 0 };
  }
  if (!isRecord(usage)) throw new Error('preliminary_sql.token_usage must be an object');
  const prompt = usage.prompt_tokens;
  const completion = usage.completion_tokens;
  if (
    typeof prompt !== 'number' ||
    typeof completion !== 'number' ||
    !Number.isFinite(prompt) ||
    !Number.isFinite(completion) ||
    prompt < 0 ||
    completion < 0
  ) {
    throw new Error('preliminary_sql.token_usage must carry non-negative numeric prompt_tokens and completion_tokens');
  }
  return { prompt, completion };
}

/** Read one item's cumulative bill out of an upstream snapshot record. */
export function itemTokens(record: unknown): { prompt: number; completion: number } {
  if (!isRecord(record)) throw new Error('snapshot record must be an object');
  const artifacts = record.pipeline_artifacts;
  if (!isRecord(artifacts)) throw new Error('snapshot record has no pipeline_artifacts');
  const metrics = artifacts.metrics;
  if (!isRecord(metrics)) throw new Error('snapshot record has no pipeline_artifacts.metrics');
  const cost = metrics.total_llm_cost;
  if (!isRecord(cost)) throw new Error('snapshot record has no total_llm_cost');
  const prompt = cost.prompt_tokens;
  const completion = cost.completion_tokens;
  if (typeof prompt !== 'number' || typeof completion !== 'number') {
    throw new Error('total_llm_cost must carry numeric prompt_tokens and completion_tokens');
  }
  const hidden = hiddenPreliminaryTokens(record);
  return { prompt: prompt + hidden.prompt, completion: completion + hidden.completion };
}

/** Sum the cumulative bill over every item in an upstream `items.jsonl`. */
export function sumSnapshotTokens(jsonl: string): TokenTotals {
  let promptTokens = 0;
  let completionTokens = 0;
  let hiddenPrompt = 0;
  let hiddenCompletion = 0;
  let items = 0;
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue;
    let record: unknown;
    try {
      record = JSON.parse(line) as unknown;
    } catch {
      throw new Error('snapshot line is not JSON');
    }
    const hidden = hiddenPreliminaryTokens(record);
    hiddenPrompt += hidden.prompt;
    hiddenCompletion += hidden.completion;
    const tokens = itemTokens(record);
    promptTokens += tokens.prompt;
    completionTokens += tokens.completion;
    items += 1;
  }
  if (items === 0) throw new Error('snapshot holds no item');
  return {
    promptTokens,
    completionTokens,
    items,
    hiddenPreliminaryPrompt: hiddenPrompt,
    hiddenPreliminaryCompletion: hiddenCompletion,
  };
}

/** Unrounded list-price cost of a token total; the ceiling test reads this one. */
export function rawCostYuan(tokens: { promptTokens: number; completionTokens: number }): number {
  return (
    (tokens.promptTokens / 1_000_000) * PRICE_YUAN_PER_MILLION.prompt +
    (tokens.completionTokens / 1_000_000) * PRICE_YUAN_PER_MILLION.completion
  );
}

/** List-price cost rounded to 0.0001 yuan so readings print cleanly. */
export function costYuan(tokens: { promptTokens: number; completionTokens: number }): number {
  return Math.round(rawCostYuan(tokens) * 10_000) / 10_000;
}

/** Whether a snapshot has reached the registered ceiling. Fail-closed: equality stops. */
export function crossedCeiling(tokens: { promptTokens: number; completionTokens: number }, ceiling = CEILING_YUAN): boolean {
  return rawCostYuan(tokens) >= ceiling;
}

export interface Gate1ScoreCase {
  readonly id: number;
  readonly db: string;
  readonly passed: boolean;
}

export interface Gate1Score {
  readonly slice: number;
  readonly captured: number;
  readonly passAtLeast: number;
  readonly passed: boolean;
  readonly cases: readonly Gate1ScoreCase[];
}

/**
 * Execute predictions on the pre-registered 25 questions and apply the Gate 1 rule.
 *
 * Every id stays in the denominator: a missing or unparsable prediction is a wrong answer,
 * not a dropped case. `judge` is injected so the arithmetic is testable without SQLite.
 */
export async function scoreGate1(
  predictions: ReadonlyMap<string, string>,
  dev: readonly Record<string, unknown>[],
  judge: (db: string, sql: string, gold: string) => Promise<boolean>,
  ids: readonly number[] = GATE1_IDS,
): Promise<Gate1Score> {
  const byId = new Map<number, { db: string; gold: string }>();
  for (const row of dev) {
    if (typeof row.question_id !== 'number') continue;
    const db = row.db_id;
    const gold = row.SQL;
    if (typeof db === 'string' && typeof gold === 'string') byId.set(row.question_id, { db, gold });
  }
  const cases: Gate1ScoreCase[] = [];
  let captured = 0;
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry === undefined) throw new Error(`dev json has no row for pre-registered id ${String(id)}`);
    const sql = predictions.get(String(id));
    const passed = sql === undefined ? false : await judge(entry.db, sql, entry.gold);
    if (passed) captured += 1;
    cases.push({ id, db: entry.db, passed });
  }
  return { slice: ids.length, captured, passAtLeast: PASS_AT_LEAST, passed: captured >= PASS_AT_LEAST, cases };
}

function flag(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

function required(args: readonly string[], name: string): string {
  const value = flag(args, name);
  if (value === undefined || value === '') throw new Error(`missing ${name}`);
  return value;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Optional `--expect N`: refuse a snapshot whose item count differs from the registered slice. */
function parseExpect(args: readonly string[]): number | undefined {
  const at = args.indexOf('--expect');
  if (at < 0) return undefined;
  const raw = args[at + 1];
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) throw new Error('--expect must be a positive integer');
  return Number(raw);
}

/** Optional `--ceiling N`: the approved ceiling for this dispatch; defaults to the round-423 figure. */
function parseCeiling(args: readonly string[]): number {
  const at = args.indexOf('--ceiling');
  if (at < 0) return CEILING_YUAN;
  const raw = args[at + 1];
  const value = raw === undefined ? Number.NaN : Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw ?? '') || !Number.isFinite(value) || value <= 0) {
    throw new Error('--ceiling must be a positive number');
  }
  return value;
}

export interface ProbeDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly oracle?: Oracle;
  readonly oracleFactory?: (dbRoot: string) => Oracle;
}

/**
 * Command dispatcher. Returns the exit code: 0 on success, 3 when the guard crosses the
 * ceiling, and throws on malformed input or a missing file so a workflow step stops loudly.
 */
export async function main(argv: readonly string[], deps: ProbeDeps = {}): Promise<number> {
  const [command, ...args] = argv;
  if (command === 'subset') {
    const out = required(args, '--out');
    const dev = JSON.parse(readFileSync(resolve(required(args, '--dev')), 'utf8')) as unknown;
    const rows = filterDev(dev);
    writeJson(out, rows);
    console.log(`subset: ${String(rows.length)} questions -> ${out}`);
    return 0;
  }
  if (command === 'render-config') {
    const template = readFileSync(resolve(required(args, '--template')), 'utf8');
    const env = deps.env ?? process.env;
    const out = required(args, '--out');
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), renderConfig(template, env.DEEPSEEK_API_KEY ?? ''), 'utf8');
    console.log(`render-config: wrote ${out}`);
    return 0;
  }
  if (command === 'guard') {
    const snapshot = readFileSync(resolve(required(args, '--snapshot')), 'utf8');
    const totals = sumSnapshotTokens(snapshot);
    const expected = parseExpect(args);
    if (expected !== undefined && totals.items !== expected) {
      throw new Error(`snapshot has ${String(totals.items)} items, expected ${String(expected)}`);
    }
    const ceiling = parseCeiling(args);
    const cost = costYuan(totals);
    const over = crossedCeiling(totals, ceiling);
    const report = JSON.stringify({ ...totals, costYuan: cost, ceilingYuan: ceiling, over });
    console.log(report);
    const out = flag(args, '--out');
    if (out !== undefined && out !== '') {
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), `${report}\n`, 'utf8');
    }
    return over ? 3 : 0;
  }
  if (command === 'score') {
    const predictionsRaw = JSON.parse(readFileSync(resolve(required(args, '--predictions')), 'utf8')) as unknown;
    if (!isRecord(predictionsRaw)) throw new Error('predictions must be an object mapping question id to SQL');
    const predictions = new Map<string, string>();
    for (const [id, sql] of Object.entries(predictionsRaw)) {
      if (typeof sql === 'string' && sql.trim() !== '') predictions.set(id, sql);
    }
    const dev = JSON.parse(readFileSync(resolve(required(args, '--dev')), 'utf8')) as unknown;
    if (!Array.isArray(dev)) throw new Error('dev json must be an array');
    const dbRoot = resolve(required(args, '--db-root'));
    const out = required(args, '--out');
    const owned = deps.oracle === undefined ? (deps.oracleFactory ?? ((root: string) => createOracle(ORACLE_SCRIPT, root)))(dbRoot) : undefined;
    const oracle = deps.oracle ?? (owned as Oracle);
    try {
      const score = await scoreGate1(predictions, dev as Record<string, unknown>[], (db, sql, gold) => judgeSql(oracle, db, sql, gold));
      writeJson(out, score);
      console.log(`score: captured ${String(score.captured)}/${String(score.slice)} (${score.passed ? 'pass' : 'stop'})`);
      return 0;
    } finally {
      if (owned !== undefined) await owned.close();
    }
  }
  throw new Error(
    'usage: deepeye-probe.ts <subset|render-config|guard|score> ... ' +
      '(see the header comment for the flags of each command)',
  );
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
