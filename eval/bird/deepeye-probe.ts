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

/**
 * The 150-question extension pre-registered in readings/426/gate1-150-extension-preregistration.json:
 * the first 150 of the 172 DeepEye-only questions not in GATE1_IDS, drawn by the same frozen
 * 11-database largest-remainder stratification and within-database
 * sha256("r423-deepeye-fastfail:" + id) order. Sorted ascending here; the draw itself is pinned
 * by sha256 of the comma-joined list in the test file.
 */
export const GATE1_EXTENSION_IDS: readonly number[] = [
  15, 18, 19, 22, 30, 50, 54, 63, 66, 73, 76, 77, 80, 86, 93, 95, 99, 101, 111, 114, 124, 135, 159,
  163, 173, 189, 201, 245, 273, 287, 298, 308, 332, 354, 371, 383, 384, 405, 412, 416, 434, 435,
  440, 453, 476, 498, 515, 520, 525, 580, 605, 617, 652, 653, 671, 672, 689, 698, 700, 744, 758,
  765, 769, 794, 802, 803, 810, 829, 832, 851, 852, 873, 879, 891, 901, 913, 924, 927, 944, 949,
  951, 954, 959, 962, 967, 975, 976, 987, 992, 996, 1007, 1013, 1015, 1016, 1034, 1061, 1108, 1126,
  1137, 1142, 1146, 1149, 1152, 1160, 1166, 1178, 1182, 1186, 1203, 1216, 1222, 1249, 1250, 1256,
  1264, 1267, 1277, 1278, 1280, 1283, 1286, 1287, 1291, 1295, 1297, 1302, 1304, 1314, 1339, 1350,
  1365, 1405, 1425, 1434, 1442, 1452, 1458, 1464, 1470, 1473, 1484, 1486, 1490, 1501, 1505, 1510,
  1523, 1524, 1525, 1533,
];

/** Captured count recorded by the round-426 clean-on-spend Gate 1 revalidation (14/25). */
export const GATE1_REVALIDATION_CAPTURED = 14;
export const GATE1_REVALIDATION_SLICE = 25;

export type SliceName = 'gate1-25' | 'extension150';

/** The two pre-registered slices a dispatch may name with `--slice`. */
export const SLICE_IDS: Record<SliceName, readonly number[]> = {
  'gate1-25': GATE1_IDS,
  extension150: GATE1_EXTENSION_IDS,
};

/** Ceiling registered in round 423: 25 x CNY 0.2317 projected, x 1.5 safety = CNY 8.69. */
export const CEILING_YUAN = 8.69;

/** Gate 1 passes only at >= 14/25 captured; <= 13/25 stops the probe. */
export const PASS_AT_LEAST = 14;

/** `deepseek-chat` list price per million tokens, same table as eval/price.ts. */
export const PRICE_YUAN_PER_MILLION = { prompt: 2, completion: 8 } as const;

/** Placeholder in eval/bird/deepeye-upstream/config-bird-dev.toml. */
export const KEY_PLACEHOLDER = '__DEEPSEEK_API_KEY__';

/** Placeholder in the round-428 real-embedding template for the Zhipu embedding-3 key. */
export const ZHIPU_KEY_PLACEHOLDER = '__ZHIPU_API_KEY__';

/** `embedding-3` list price per million tokens, same table as eval/price.ts. */
export const EMBEDDING3_PRICE_YUAN_PER_MILLION = 0.5;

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
 * Put the API keys into the committed config template.
 *
 * The template is data and committed; the keys are not and never are. A template without the
 * DeepSeek placeholder is refused because writing a key into nobody's field would dispatch with
 * an empty credential, and a leftover placeholder is refused for the same reason in reverse.
 * The round-428 real-embedding template also carries the Zhipu placeholder; it is required
 * only when the template mentions it, so the closed lexical template keeps rendering as before.
 */
export function renderConfig(template: string, apiKey: string, zhipuKey = ''): string {
  const key = apiKey.trim();
  if (key === '') throw new Error('DEEPSEEK_API_KEY is empty');
  if (!template.includes(KEY_PLACEHOLDER)) throw new Error('config template has no API key placeholder');
  let rendered = template.split(KEY_PLACEHOLDER).join(key);
  if (rendered.includes(ZHIPU_KEY_PLACEHOLDER)) {
    const zhipu = zhipuKey.trim();
    if (zhipu === '') throw new Error('ZHIPU_API_KEY is empty');
    rendered = rendered.split(ZHIPU_KEY_PLACEHOLDER).join(zhipu);
    if (rendered.includes(ZHIPU_KEY_PLACEHOLDER)) throw new Error('config template still holds the Zhipu API key placeholder');
  }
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

/** Judge every pre-registered id; a missing or unparsable prediction is a wrong answer. */
async function runCases(
  predictions: ReadonlyMap<string, string>,
  dev: readonly Record<string, unknown>[],
  judge: (db: string, sql: string, gold: string) => Promise<boolean>,
  ids: readonly number[],
): Promise<{ cases: Gate1ScoreCase[]; captured: number }> {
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
  return { cases, captured };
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
  const { cases, captured } = await runCases(predictions, dev, judge, ids);
  return { slice: ids.length, captured, passAtLeast: PASS_AT_LEAST, passed: captured >= PASS_AT_LEAST, cases };
}

/**
 * Wilson 95% score interval in percent, rounded to 0.1 and clamped to [0, 100].
 *
 * z = 1.96 reproduces the recorded 14/25 interval of 37.1-73.3; the extension's decision use
 * is this interval rather than a pass/fail mark, and the registered slice stays the denominator.
 */
export function wilson95Percent(captured: number, n: number): [number, number] {
  if (!Number.isInteger(captured) || !Number.isInteger(n) || n <= 0 || captured < 0 || captured > n) {
    throw new Error('wilson95Percent needs 0 <= captured <= n and n > 0');
  }
  const z = 1.96;
  const p = captured / n;
  const denominator = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
  const round = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 10;
  return [round(center - half), round(center + half)];
}

export interface ExtensionScore {
  readonly slice: number;
  readonly captured: number;
  readonly ratePercent: number;
  readonly wilson95Percent: readonly [number, number];
  /** The 14/25 revalidation pooled with this slice: 175 questions of the 197-question population. */
  readonly pooledWithGate1: {
    readonly slice: number;
    readonly captured: number;
    readonly ratePercent: number;
    readonly wilson95Percent: readonly [number, number];
  };
  readonly cases: readonly Gate1ScoreCase[];
}

/**
 * Score the pre-registered 150-question extension: captured/150 with its Wilson interval and
 * the pooled estimate with the round-426 14/25 revalidation. No pass mark exists for this slice
 * (readings/426/gate1-150-extension-preregistration.json); the verdict is the reported rate.
 */
export async function scoreExtension(
  predictions: ReadonlyMap<string, string>,
  dev: readonly Record<string, unknown>[],
  judge: (db: string, sql: string, gold: string) => Promise<boolean>,
): Promise<ExtensionScore> {
  const { cases, captured } = await runCases(predictions, dev, judge, GATE1_EXTENSION_IDS);
  const slice = GATE1_EXTENSION_IDS.length;
  const pooledSlice = slice + GATE1_REVALIDATION_SLICE;
  const pooledCaptured = captured + GATE1_REVALIDATION_CAPTURED;
  return {
    slice,
    captured,
    ratePercent: Math.round((captured / slice) * 1000) / 10,
    wilson95Percent: wilson95Percent(captured, slice),
    pooledWithGate1: {
      slice: pooledSlice,
      captured: pooledCaptured,
      ratePercent: Math.round((pooledCaptured / pooledSlice) * 1000) / 10,
      wilson95Percent: wilson95Percent(pooledCaptured, pooledSlice),
    },
    cases,
  };
}

export interface EmbeddingUsageTotals {
  readonly requests: number;
  readonly texts: number;
  readonly promptTokens: number;
  readonly totalTokens: number;
  /** Lines whose vendor response carried no usage block; never priced, always reported. */
  readonly linesWithoutUsage: number;
  readonly costYuan: number;
}

/**
 * Sum the embedding-3 usage lines the upstream embedding backend appends to `$ZHIPU_USAGE_LOG`.
 *
 * Fail-closed: an empty or malformed log throws rather than pricing a paid run at zero, and a
 * line that carries only one of prompt/total tokens is refused because the two cannot be
 * reconciled into a bill. A line with neither is counted in `linesWithoutUsage` instead of
 * being dropped silently.
 */
export function sumEmbeddingUsage(jsonl: string): EmbeddingUsageTotals {
  let requests = 0;
  let texts = 0;
  let promptTokens = 0;
  let totalTokens = 0;
  let linesWithoutUsage = 0;
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue;
    let record: unknown;
    try {
      record = JSON.parse(line) as unknown;
    } catch {
      throw new Error('embedding usage line is not JSON');
    }
    if (!isRecord(record)) throw new Error('embedding usage line must be an object');
    const batchTexts = record.texts;
    if (typeof batchTexts !== 'number' || !Number.isInteger(batchTexts) || batchTexts < 0) {
      throw new Error('embedding usage line needs a non-negative integer texts count');
    }
    const prompt = record.prompt_tokens;
    const total = record.total_tokens;
    const promptAbsent = prompt === undefined || prompt === null;
    const totalAbsent = total === undefined || total === null;
    if (promptAbsent && totalAbsent) {
      requests += 1;
      texts += batchTexts;
      linesWithoutUsage += 1;
      continue;
    }
    if (
      promptAbsent ||
      totalAbsent ||
      typeof prompt !== 'number' ||
      typeof total !== 'number' ||
      !Number.isFinite(prompt) ||
      !Number.isFinite(total) ||
      prompt < 0 ||
      total < 0
    ) {
      throw new Error('embedding usage line must carry both prompt_tokens and total_tokens as non-negative numbers');
    }
    requests += 1;
    texts += batchTexts;
    promptTokens += prompt;
    totalTokens += total;
  }
  if (requests === 0) throw new Error('embedding usage log holds no request');
  const costYuan = Math.round((totalTokens / 1_000_000) * EMBEDDING3_PRICE_YUAN_PER_MILLION * 10_000) / 10_000;
  return { requests, texts, promptTokens, totalTokens, linesWithoutUsage, costYuan };
}

/** Optional `--slice`: which registered slice a subset or score call targets. */
function parseSlice(args: readonly string[]): SliceName {
  const at = args.indexOf('--slice');
  if (at < 0) return 'gate1-25';
  const raw = args[at + 1] ?? '';
  if (raw === 'gate1-25' || raw === 'extension150') return raw;
  throw new Error(`unknown --slice ${raw} (expected gate1-25 or extension150)`);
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

/** Optional `--ceiling-tokens N`: stop before LLM stages when embedding-3 tokens reach N. */
function parseCeilingTokens(args: readonly string[]): number | undefined {
  const at = args.indexOf('--ceiling-tokens');
  if (at < 0) return undefined;
  const raw = args[at + 1];
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) throw new Error('--ceiling-tokens must be a positive integer');
  return Number(raw);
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
    const slice = parseSlice(args);
    const dev = JSON.parse(readFileSync(resolve(required(args, '--dev')), 'utf8')) as unknown;
    const rows = filterDev(dev, SLICE_IDS[slice]);
    writeJson(out, rows);
    console.log(`subset (${slice}): ${String(rows.length)} questions -> ${out}`);
    return 0;
  }
  if (command === 'render-config') {
    const template = readFileSync(resolve(required(args, '--template')), 'utf8');
    const env = deps.env ?? process.env;
    const out = required(args, '--out');
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), renderConfig(template, env.DEEPSEEK_API_KEY ?? '', env.ZHIPU_API_KEY ?? ''), 'utf8');
    console.log(`render-config: wrote ${out}`);
    return 0;
  }
  if (command === 'embedding-usage') {
    const raw = readFileSync(resolve(required(args, '--usage')), 'utf8');
    const totals = sumEmbeddingUsage(raw);
    const ceilingTokens = parseCeilingTokens(args);
    const over = ceilingTokens !== undefined && totals.totalTokens >= ceilingTokens;
    const report = JSON.stringify({
      ...totals,
      ...(ceilingTokens === undefined ? {} : { ceilingTokens, over }),
    });
    console.log(report);
    const out = flag(args, '--out');
    if (out !== undefined && out !== '') {
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), `${report}\n`, 'utf8');
    }
    return over ? 3 : 0;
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
    const slice = parseSlice(args);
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
      const judge = (db: string, sql: string, gold: string): Promise<boolean> => judgeSql(oracle, db, sql, gold);
      if (slice === 'extension150') {
        const score = await scoreExtension(predictions, dev as Record<string, unknown>[], judge);
        writeJson(out, score);
        console.log(
          `score (extension150): captured ${String(score.captured)}/${String(score.slice)} = ${String(score.ratePercent)}% ` +
            `(pooled ${String(score.pooledWithGate1.captured)}/${String(score.pooledWithGate1.slice)} = ${String(score.pooledWithGate1.ratePercent)}%)`,
        );
        return 0;
      }
      const score = await scoreGate1(predictions, dev as Record<string, unknown>[], judge);
      writeJson(out, score);
      console.log(`score: captured ${String(score.captured)}/${String(score.slice)} (${score.passed ? 'pass' : 'stop'})`);
      return 0;
    } finally {
      if (owned !== undefined) await owned.close();
    }
  }
  throw new Error(
    'usage: deepeye-probe.ts <subset|render-config|guard|score|embedding-usage> ... ' +
      '(see the header comment for the flags of each command)',
  );
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
