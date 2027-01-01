/**
 * The in-context pool selector — Generate-Verify-Select's selection step answered by the model.
 *
 * The GVS pipeline builds a deterministic candidate pool on every question: the model's own charts
 * plus zero-call edits of them (replace, swap, add-channel, aggregate, coerce, axis). Replayed on
 * the frozen chat-dev arm that pool answers 67.5% of questions (an oracle F1@3 of 53.83% against
 * the champion's 31.96%), and every way this repository has tried to *select* from it has failed
 * the bar: the default five-feature prior reads 23.81%, the fitted linear policy reads +0.62pp as
 * its best roster, and each fitted refit on a single edit family closed with its family weighted
 * negative. The selection step, not the pool, is the bottleneck.
 *
 * Step-Text2Vis (the nvBench 2.0 SOTA) trains a preference model for that step (Step-DPO, 750
 * dev preferences, a GPU bill, and a training regime this repository does not enter). This arm is
 * the training-free analogue of the same decision: one chat call per question that *reads* the
 * question, the table's columns and the numbered candidate list, and returns the ordered indices
 * of the three charts that answer it. No weights are fitted, no gold is read, nothing is trained.
 *
 * ## What makes the reading an instrument rather than a prompt
 *
 * - **The pool is a pure function of the reply and the schema.** It is built by the same
 *   `enumeratePool` the replay uses, under the shipped chart constraints, with lexical grounding
 *   and no embedding, so the candidate list is byte-identical to the one the oracle was taken on.
 * - **The selector sees charts, not provenance.** Candidates are numbered in pool order without
 *   source labels or feature scores, so a preference for "the model's own chart" cannot be read
 *   off the ordering; only the chart content is evidence.
 * - **The baseline is the champion.** The constrained top-3 of the frozen arm (31.96% chat-dev)
 *   is compared with the selected top-3 question by question, with the paired bootstrap interval
 *   and exact McNemar the other arms report. Questions whose pool is no wider than `k` are left
 *   exactly as the model wrote them and counted as `trivial` — a set of at most `k` candidates is
 *   already the whole answer, so a call on it could only reorder.
 * - **A reply that does not parse is a failed instrument, not a silent fallback.** The registered
 *   gate counts malformed replies and refuses a pass when any exist; the question keeps its
 *   baseline top-3 in the meantime.
 *
 * ## Cost and where it is bounded
 *
 * One call per eligible question, cached content-addressed on the exact request, quoted against
 * the dearest measured arm for the model before the first call and hard-stopped by a running bill
 * when the ceiling is reached. The system half is byte-identical across the run, so the provider's
 * prefix cache is a discount rather than a hope. Zero calls until `main` is dispatched.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import {
  applyChartConstraints,
  SHIPPED_CHART_CONSTRAINTS,
  type DraftChart,
  type DraftFieldTypes,
} from '@agentix-e/nl2charts-chart';
import { billOf, type TokenCounts } from '../price.js';
import { cacheKey, openStore, type CacheIdentity, type ContentStore } from '../text2vis/content-store.js';
import { runIfEntry } from '../entry.js';
import { answerOf, PROMPT_VERSION, providerFromEnv, type StoredAnswer } from './arm.js';
import { DEFAULT_BUDGET_CNY, quoteLine, quoteOf, refusalOf, unitPriceOf, type Budget } from './budget.js';
import { cacheDir, parseSplit, resolveTypes, type SplitRow } from './check.js';
import { groundingOf } from './core/intent.js';
import { enumeratePool } from './core/pool.js';
import type { ChartDraft, FieldType, GroundingMap, SchemaView } from './core/types.js';
import { errorMessage, loadArtifact, type FeedbackSample } from './feedback-probe.js';
import {
  compareCharts,
  perQuestionOf,
  preprocess,
  readingOf,
  type Case,
  type Chart,
  type FieldTypes,
  type Reading,
} from './judge.js';
import { bootstrapCi, mcnemarExact } from './replay-gvs.js';

/** The registered bar: +2.0pp F1@3 and alpha 0.05 (`eval/prearms/designs.json`). */
export const SELECT_MIN_DELTA_PP = 2;
export const SELECT_ALPHA = 0.05;

/** The selector record's version in the shared answer store. */
const SELECT_RECORD_VERSION = PROMPT_VERSION;

/** The system half of the selector prompt; byte-identical across every question so it caches. */
export const SELECT_SYSTEM: readonly string[] = [
  'You choose which charts answer a question about one table.',
  '',
  'You are given the question, the table columns (name, kind, distinct count and example values) and a',
  'numbered list of candidate chart specifications. Each candidate is a Vega-Lite draft with "mark",',
  '"encoding" and, when the question restricts the rows, "transform".',
  '',
  'Return a JSON array of the indices of the candidates that best answer the question as a SET: the',
  'gold answers are the distinct plausible charts for the question, one chart per remaining choice,',
  'not one favourite repeated. Choose at most k charts and put the most likely one first.',
  '',
  'A candidate is better when the columns it names are the ones the question talks about, its',
  'aggregates answer what the question asks, its column kinds suit their channels (a category makes a',
  'color, a measure sits on y or theta, x carries no aggregate, a count names no field), and its',
  'filter states the restriction the question gives. Prefer candidates that differ on the dimension',
  'the question leaves open; do not choose the same chart twice.',
  '',
  'Answer with only a JSON array of integers, for example [1, 4, 7], and nothing else.',
];

/** One question's baseline, candidate pool and the two deterministic views the selector reads. */
export interface PooledQuestion {
  /** The constrained top-`k` predictions: the champion reading this arm is compared with. */
  readonly baseline: readonly ChartDraft[];
  /** The full candidate pool in deterministic order; the model's charts come first. */
  readonly pool: readonly ChartDraft[];
  readonly schema: SchemaView;
  readonly grounding: GroundingMap;
}

/**
 * Build one question's baseline and candidate pool exactly as `replay-gvs` does.
 *
 * The pool is the instrument's fixed half: same constraints, same lexical grounding, same
 * enumeration, same `POOL_MAX`. A dispatch that changed any of those would be measuring a
 * different pool than the oracle in the registration.
 */
export function poolOf(input: {
  readonly row: SplitRow;
  readonly types: FieldTypes;
  readonly predictions: readonly unknown[];
  readonly k: number;
}): PooledQuestion {
  const schema: SchemaView = {
    columns: input.row.columns ?? [],
    types: input.types as Readonly<Record<string, FieldType>>,
    examples: input.row.examples ?? {},
    counts: input.row.counts ?? {},
  };
  const grounding = groundingOf(input.row.question, schema);
  const constrained = input.predictions.map((chart) =>
    applyChartConstraints(
      chart as DraftChart,
      input.row.question,
      input.types as DraftFieldTypes,
      SHIPPED_CHART_CONSTRAINTS,
    ).chart);
  return {
    baseline: constrained.slice(0, input.k),
    pool: enumeratePool({ charts: constrained as readonly ChartDraft[], schema, grounding }).map((candidate) => candidate.chart),
    schema,
    grounding,
  };
}

/** The column list the selector reads: name, kind, distinct count and example values. */
export function columnsLine(
  columns: readonly string[],
  types: FieldTypes,
  examples: Readonly<Record<string, unknown>>,
  counts: Readonly<Record<string, unknown>>,
): string {
  return columns
    .map((name) => {
      const kind = types[name];
      const distinct = counts[name];
      const values = examples[name];
      let text = kind === undefined ? name : `${name} (${kind})`;
      if (typeof distinct === 'number' && Number.isInteger(distinct) && distinct >= 0) {
        text += ` [${String(distinct)} distinct]`;
      }
      if (Array.isArray(values) && values.length > 0) {
        text += `: ${values.slice(0, 5).map((value) => String(value)).join(', ')}`;
      }
      return text;
    })
    .join(', ');
}

/** The candidate list the selector reads: pool order, numbered from one, content only. */
export function candidatesBlock(pool: readonly ChartDraft[]): string {
  return pool.map((chart, index) => `${String(index + 1)}. ${JSON.stringify(chart)}`).join('\n');
}

/**
 * The selector prompt: a fixed system half and a question half carrying the table, the question
 * and the numbered candidates. Nothing from the golds is ever an input.
 */
export function selectPrompt(input: {
  readonly row: SplitRow;
  readonly types: FieldTypes;
  readonly pooled: PooledQuestion;
  readonly k: number;
}): readonly [string, string] {
  const system = [...SELECT_SYSTEM, `Choose at most ${String(input.k)} candidates for this question.`].join('\n');
  const user = [
    `Table columns: ${columnsLine(input.row.columns ?? [], input.types, input.row.examples ?? {}, input.row.counts ?? {})}`,
    `Question: ${input.row.question}`,
    'Candidates:',
    candidatesBlock(input.pooled.pool),
  ].join('\n');
  return [system, user];
}

/** The identity of one selector request, so a repeated dispatch replays from the store. */
function identityOf(system: string, user: string, model: string, maxTokens: number): CacheIdentity {
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    model,
    thinking: undefined,
    maxTokens,
    temperature: 0,
  };
}

/**
 * Parse a selector reply into zero-based candidate indices, or nothing.
 *
 * Strict by design: the first JSON array in the reply is read, and it must hold integers in
 * `1..count`, deduplicated in order. A reply that names no candidate, a non-integer, an index out
 * of range or unparseable JSON returns nothing, and the caller counts it as malformed.
 */
export function parseSelection(reply: string, count: number): readonly number[] | undefined {
  const trimmed = reply.trim();
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start < 0 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return undefined;
  }
  // The slice starts with `[`, so a successful parse is an array; the cast records that.
  const out: number[] = [];
  for (const entry of parsed as readonly unknown[]) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1 || entry > count) {
      return undefined;
    }
    if (!out.includes(entry - 1)) out.push(entry - 1);
  }
  return out.length === 0 ? undefined : out;
}

/**
 * The selected top-`k` set: the picked charts in the reply's order, padded from the baseline order
 * for unfilled slots, with duplicates dropped. Never longer than `k`, never wider than the pool.
 */
export function applySelection(
  baseline: readonly ChartDraft[],
  pool: readonly ChartDraft[],
  picked: readonly number[],
  k: number,
): readonly ChartDraft[] {
  const out: ChartDraft[] = [];
  const seen = new Set<string>();
  for (const index of picked.slice(0, k)) {
    const chart = pool[index] as ChartDraft;
    const signature = JSON.stringify(chart);
    if (seen.has(signature)) continue;
    seen.add(signature);
    out.push(chart);
  }
  for (const chart of baseline) {
    if (out.length >= k) break;
    const signature = JSON.stringify(chart);
    if (seen.has(signature)) continue;
    seen.add(signature);
    out.push(chart);
  }
  return out;
}

/** Refuse a sample list that is not the split it claims to be, before any pool is read. */
function assertAligned(rows: readonly SplitRow[], samples: readonly FeedbackSample[]): void {
  if (samples.length !== rows.length) {
    throw new Error(`llm select: ${String(samples.length)} samples for ${String(rows.length)} split rows`);
  }
  rows.forEach((row, index) => {
    const sample = samples[index] as FeedbackSample;
    if (sample.csv !== row.csv || sample.question !== row.question) {
      throw new Error(`llm select: sample ${String(index)} is not the split row at the same index`);
    }
  });
}

/** Round a fraction to percentage points at two decimals, so a log line and an artifact agree. */
function roundPp(fraction: number): number {
  return Math.round(fraction * 10_000) / 100;
}

function isChart(entry: Chart | null): entry is Chart {
  return entry !== null;
}

/** What one selector arm read; every number derives from the frozen predictions and the replies. */
export interface SelectReport {
  readonly arm: string;
  readonly split: string;
  readonly model: string;
  readonly k: number;
  /** Questions scored (an empty gold list is skipped by the judge and by this count). */
  readonly questions: number;
  /** Scored questions whose pool was wider than `k` and needed a choice. */
  readonly eligible: number;
  /** Scored questions whose pool was no wider than `k` and left as the model wrote them. */
  readonly trivial: number;
  /** Calls issued to the endpoint this run. */
  readonly calls: number;
  /** Eligible questions answered from the store instead of the endpoint. */
  readonly replayed: number;
  readonly failed: number;
  readonly truncated: number;
  readonly malformed: number;
  /** Eligible questions whose call was not issued because the ceiling was reached. */
  readonly skipped: number;
  readonly failureCodes?: Readonly<Record<string, number>>;
  /** Candidate charts the pool offered across the eligible questions. */
  readonly candidates: number;
  /** Of the scored questions, how many have a gold chart inside their pool (the oracle's width). */
  readonly oracle: { readonly hits: number; readonly rate: number };
  readonly baseline: Reading;
  readonly after: Reading;
  readonly delta: {
    readonly f1Pp: number;
    readonly ci95Pp: { readonly lower: number; readonly upper: number };
    readonly mcnemarP: number;
    readonly discordant: { readonly baselineOnly: number; readonly selectOnly: number };
  };
  /** What happened to the questions whose selection changed, by their baseline hit. */
  readonly touched: {
    readonly changed: number;
    readonly kept: number;
    readonly lost: number;
    readonly recovered: number;
  };
  readonly gate: {
    readonly deltaPp: number;
    readonly minDeltaPp: number;
    readonly ciLowerPp: number;
    readonly alpha: number;
    readonly mcnemarP: number;
    readonly malformed: number;
    /** The measurable half of the registered rule; the other arm is a separate dispatch. */
    readonly passed: boolean;
  };
  readonly cost: {
    readonly calls: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly yuan: number | undefined;
  };
  readonly budget: {
    readonly ceiling: Budget;
    readonly spent: number;
    readonly stoppedAtBudget: boolean;
  };
}

/** Everything one selector run needs. */
export interface SelectOptions {
  readonly arm: string;
  readonly split: string;
  readonly rows: readonly SplitRow[];
  readonly types: Readonly<Record<string, FieldTypes>>;
  readonly samples: readonly FeedbackSample[];
  readonly k: number;
  readonly maxTokens: number;
  readonly provider: LlmProvider;
  readonly budget?: Budget;
  readonly cache?: ContentStore<StoredAnswer>;
  readonly resamples?: number;
  readonly seed?: number;
}

/**
 * Run the selector arm over one frozen artifact.
 *
 * Answers are stored content-addressed on the exact selector request, so a second run with the
 * same store replays every call at zero. The ceiling is enforced twice: the quote refuses the
 * dispatch before the first call (`main`), and the running bill stops issuing calls once the
 * ceiling is reached; concurrency is one here, so the stop is exact.
 */
export async function runSelect(options: SelectOptions): Promise<SelectReport> {
  const { rows, samples, k } = options;
  assertAligned(rows, samples);
  const budget: Budget = options.budget ?? DEFAULT_BUDGET_CNY;
  const resamples = options.resamples ?? 10_000;
  const seed = options.seed ?? 20_270_101;

  const baseCases: Case[] = [];
  const afterCases: Case[] = [];
  const changedAt: boolean[] = [];
  let eligible = 0;
  let trivial = 0;
  let calls = 0;
  let replayed = 0;
  let failed = 0;
  let truncated = 0;
  let malformed = 0;
  let skipped = 0;
  let candidates = 0;
  let oracleHits = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let yuan: number | undefined = 0;
  let spent = 0;
  let stoppedAtBudget = false;
  const failureCodes: Record<string, number> = {};

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] as FeedbackSample;
    if (sample.golds.length === 0) continue;
    const row = rows[index] as SplitRow;
    const rowTypes = options.types[row.csv] ?? {};
    const pooled = poolOf({ row, types: rowTypes, predictions: sample.predictions, k });
    const base = pooled.baseline;
    let after: readonly ChartDraft[] = base;
    let changed = false;

    const goldPre = preprocess(sample.golds, rowTypes).filter(isChart);
    const inPool = pooled.pool.some((candidate) => {
      const pre = preprocess([candidate], rowTypes)[0];
      return pre !== null && pre !== undefined && goldPre.some((gold) => compareCharts(pre, gold));
    });
    if (inPool) oracleHits += 1;

    if (pooled.pool.length <= k) {
      trivial += 1;
    } else {
      eligible += 1;
      candidates += pooled.pool.length;
      const [system, user] = selectPrompt({ row, types: rowTypes, pooled, k });
      const model = options.provider.model;
      const key = cacheKey(identityOf(system, user, model, options.maxTokens), SELECT_RECORD_VERSION);
      let reply: string | undefined;
      let truncatedReply = false;
      const cached = options.cache?.get(key, { model });
      if (cached !== undefined) {
        replayed += 1;
        reply = cached.reply;
        truncatedReply = cached.truncated;
      } else if (budget !== 'none' && spent >= budget) {
        skipped += 1;
        stoppedAtBudget = true;
      } else {
        calls += 1;
        try {
          const response = await options.provider.complete({
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            maxTokens: options.maxTokens,
            temperature: 0,
          });
          reply = response.text;
          truncatedReply = response.finishReason === 'length';
          const usage: TokenCounts = {
            promptTokens: response.usage?.promptTokens ?? 0,
            completionTokens: response.usage?.completionTokens ?? 0,
            ...(response.usage?.cachedPromptTokens === undefined
              ? {}
              : { cachedPromptTokens: response.usage.cachedPromptTokens }),
          };
          promptTokens += usage.promptTokens;
          completionTokens += usage.completionTokens;
          const bill = billOf(model, usage);
          yuan = yuan === undefined || bill === undefined ? undefined : yuan + bill;
          spent += bill ?? 0;
          options.cache?.put(key, { version: SELECT_RECORD_VERSION, model, reply, truncated: truncatedReply, usage });
        } catch (error) {
          failed += 1;
          const code = isNl2ChartsError(error) ? error.code : 'unknown';
          failureCodes[code] = (failureCodes[code] ?? 0) + 1;
          reply = undefined;
        }
      }
      if (reply !== undefined) {
        if (truncatedReply) {
          truncated += 1;
        } else {
          const picked = parseSelection(reply, pooled.pool.length);
          if (picked === undefined) {
            malformed += 1;
          } else {
            after = applySelection(base, pooled.pool, picked, k);
            changed = JSON.stringify(after) !== JSON.stringify(base);
          }
        }
      }
    }

    baseCases.push({ predictions: base, golds: sample.golds, types: rowTypes });
    afterCases.push({ predictions: after, golds: sample.golds, types: rowTypes });
    changedAt.push(changed);
  }

  const basePer = perQuestionOf(baseCases, [k]);
  const afterPer = perQuestionOf(afterCases, [k]);
  const baseHit = basePer.hit[String(k)] as number[];
  const afterHit = afterPer.hit[String(k)] as number[];
  const baseF1 = basePer.f1[String(k)] as number[];
  const afterF1 = afterPer.f1[String(k)] as number[];

  let changedCount = 0;
  let kept = 0;
  let lost = 0;
  let recovered = 0;
  let baselineOnly = 0;
  let selectOnly = 0;
  let diffSum = 0;
  const diffs: number[] = [];
  for (let at = 0; at < baseHit.length; at += 1) {
    const before = baseHit[at] as number;
    const next = afterHit[at] as number;
    const changed = changedAt[at] === true;
    if (changed) changedCount += 1;
    if (before === 1 && next === 0) {
      baselineOnly += 1;
      if (changed) lost += 1;
    } else if (before === 0 && next === 1) {
      selectOnly += 1;
      if (changed) recovered += 1;
    } else if (before === 1 && next === 1 && changed) {
      kept += 1;
    }
    const diff = (afterF1[at] as number) - (baseF1[at] as number);
    diffs.push(diff);
    diffSum += diff;
  }
  const questions = basePer.questions;
  const deltaPp = questions === 0 ? 0 : roundPp(diffSum / questions);
  const ci = bootstrapCi(diffs, resamples, seed);
  const ciLowerPp = roundPp(ci.lower);
  const ciUpperPp = roundPp(ci.upper);
  const mcnemarP = mcnemarExact(baselineOnly, selectOnly);
  const passed = deltaPp >= SELECT_MIN_DELTA_PP && ciLowerPp > 0 && mcnemarP < SELECT_ALPHA && malformed === 0;

  return {
    arm: options.arm,
    split: options.split,
    model: options.provider.model,
    k,
    questions,
    eligible,
    trivial,
    calls,
    replayed,
    failed,
    truncated,
    malformed,
    skipped,
    ...(Object.keys(failureCodes).length === 0 ? {} : { failureCodes }),
    candidates,
    oracle: { hits: oracleHits, rate: questions === 0 ? 0 : oracleHits / questions },
    baseline: readingOf(baseCases, [k]),
    after: readingOf(afterCases, [k]),
    delta: {
      f1Pp: deltaPp,
      ci95Pp: { lower: ciLowerPp, upper: ciUpperPp },
      mcnemarP,
      discordant: { baselineOnly, selectOnly },
    },
    touched: { changed: changedCount, kept, lost, recovered },
    gate: {
      deltaPp,
      minDeltaPp: SELECT_MIN_DELTA_PP,
      ciLowerPp,
      alpha: SELECT_ALPHA,
      mcnemarP,
      malformed,
      passed,
    },
    cost: { calls, promptTokens, completionTokens, yuan },
    budget: { ceiling: budget, spent, stoppedAtBudget },
  };
}

/**
 * How many questions this dispatch would ask and how many are already paid for.
 *
 * Asked of a peek store so the quote cannot move the counters the real run reports.
 */
export function pendingOf(input: {
  readonly rows: readonly SplitRow[];
  readonly types: Readonly<Record<string, FieldTypes>>;
  readonly samples: readonly FeedbackSample[];
  readonly k: number;
  readonly model: string;
  readonly maxTokens: number;
  readonly store: ContentStore<StoredAnswer>;
}): { readonly eligible: number; readonly paid: number } {
  assertAligned(input.rows, input.samples);
  let eligible = 0;
  let paid = 0;
  input.samples.forEach((sample, index) => {
    if (sample.golds.length === 0) return;
    const row = input.rows[index] as SplitRow;
    const types = input.types[row.csv] ?? {};
    const pooled = poolOf({ row, types, predictions: sample.predictions, k: input.k });
    if (pooled.pool.length <= input.k) return;
    eligible += 1;
    const [system, user] = selectPrompt({ row, types, pooled, k: input.k });
    const key = cacheKey(identityOf(system, user, input.model, input.maxTokens), SELECT_RECORD_VERSION);
    if (input.store.get(key, { model: input.model }) !== undefined) paid += 1;
  });
  return { eligible, paid };
}

/** Arguments of the selector CLI. */
export interface SelectArgs {
  readonly artifact: string;
  readonly arm: string;
  readonly cache: string;
  readonly metrics: string;
  readonly k: number;
  readonly maxTokens: number;
  readonly budget: Budget;
  readonly resamples: number;
  readonly seed: number;
  readonly out?: string;
}

function integerOf(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`nvbench2-llm-select: ${flag} ${raw} is not a positive whole number`);
  }
  return value;
}

/** Parse the selector CLI, refusing any flag it does not know rather than ignoring it. */
export function parseArgs(argv: readonly string[]): SelectArgs {
  const known = ['--artifact', '--arm', '--cache', '--metrics', '--k', '--max-tokens', '--budget', '--resamples', '--seed', '--out'];
  const seen = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !known.includes(flag)) {
      throw new Error(`nvbench2-llm-select: bad argument '${String(flag)}' (usage: --artifact <frozen arm json[.gz]> [--arm label] [--cache dir] [--metrics file] [--k n] [--max-tokens n] [--budget yuan|none] [--resamples n] [--seed n] [--out path])`);
    }
    seen.set(flag, value);
  }
  const artifact = seen.get('--artifact');
  if (artifact === undefined) throw new Error('nvbench2-llm-select: --artifact <frozen arm json[.gz]> is required');
  const rawBudget = seen.get('--budget');
  const budget: Budget = rawBudget === undefined ? DEFAULT_BUDGET_CNY : rawBudget === 'none' ? 'none' : Number(rawBudget);
  if (budget !== 'none' && (!Number.isFinite(budget) || budget < 0)) {
    throw new Error(`nvbench2-llm-select: --budget ${String(rawBudget)} is not an amount of money or none`);
  }
  const out = seen.get('--out');
  return {
    artifact,
    arm: seen.get('--arm') ?? 'frozen-arm',
    cache: seen.get('--cache') ?? cacheDir(),
    metrics: seen.get('--metrics') ?? 'eval/nvbench2/metrics.json',
    k: integerOf('--k', seen.get('--k'), 3),
    maxTokens: integerOf('--max-tokens', seen.get('--max-tokens'), 160),
    budget,
    resamples: integerOf('--resamples', seen.get('--resamples'), 10_000),
    seed: integerOf('--seed', seen.get('--seed'), 20_270_101),
    ...(out === undefined ? {} : { out }),
  };
}

/** The one-line summary printed for a run. */
export function summaryLine(report: SelectReport): string {
  const f1 = (value: number): string => (value * 100).toFixed(2);
  const sign = report.delta.f1Pp >= 0 ? '+' : '';
  return `nvbench2 llm select [${report.arm}]: questions ${String(report.questions)} eligible ${String(report.eligible)} `
    + `trivial ${String(report.trivial)} calls ${String(report.calls)} replayed ${String(report.replayed)} `
    + `malformed ${String(report.malformed)} failed ${String(report.failed)} truncated ${String(report.truncated)} `
    + `skipped ${String(report.skipped)} | oracle ${(report.oracle.rate * 100).toFixed(2)} | `
    + `F1@${String(report.k)} ${f1(report.baseline.f1[report.k] as number)} -> ${f1(report.after.f1[report.k] as number)} `
    + `(${sign}${report.delta.f1Pp.toFixed(2)}pp, CI [${report.delta.ci95Pp.lower.toFixed(2)}, ${report.delta.ci95Pp.upper.toFixed(2)}], `
    + `p ${report.delta.mcnemarP.toPrecision(3)}) changed ${String(report.touched.changed)} kept ${String(report.touched.kept)} `
    + `lost ${String(report.touched.lost)} recovered ${String(report.touched.recovered)} | gate ${report.gate.passed ? 'pass' : 'fail'} | `
    + `cost ¥${(report.cost.yuan ?? 0).toFixed(4)}`;
}

/**
 * The selector arm on one frozen artifact. Exit codes: 0 measured, 2 unreadable input, a refused
 * budget or a failed call to the endpoint's configuration.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: { readonly provider?: LlmProvider; readonly log?: (line: string) => void } = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  try {
    const args = parseArgs(argv);
    const cache = args.cache;
    const typesPath = join(cache, 'metadata.json');
    if (!existsSync(typesPath)) throw new Error(`metadata is cold: ${typesPath} — run fetch and metadata.py first`);
    const types = resolveTypes(JSON.parse(readFileSync(typesPath, 'utf8')));
    const artifact = loadArtifact(args.artifact);
    const splitPath = join(cache, `${artifact.split}.json`);
    if (!existsSync(splitPath)) throw new Error(`split is cold: ${splitPath} — run \`node eval/nvbench2/fetch.mjs\``);
    const rows = parseSplit(readFileSync(splitPath, 'utf8'));
    const metrics: unknown = JSON.parse(readFileSync(args.metrics, 'utf8'));
    const provider = deps.provider ?? providerFromEnv(env);
    const peek = openStore<StoredAnswer>(`${cache}/answers`, SELECT_RECORD_VERSION, (parsed, expect) =>
      answerOf(parsed, expect?.model));
    const pending = pendingOf({
      rows,
      types,
      samples: artifact.samples,
      k: args.k,
      model: provider.model,
      maxTokens: args.maxTokens,
      store: peek,
    });
    const quote = quoteOf({
      model: provider.model,
      questions: pending.eligible,
      paid: pending.paid,
      unit: unitPriceOf(metrics, provider.model),
    });
    log(quoteLine(quote));
    const refusal = refusalOf(quote, args.budget);
    if (refusal !== undefined) throw new Error(refusal);
    const store = openStore<StoredAnswer>(`${cache}/answers`, SELECT_RECORD_VERSION, (parsed, expect) =>
      answerOf(parsed, expect?.model));
    const report = await runSelect({
      arm: args.arm,
      split: artifact.split,
      rows,
      types,
      samples: artifact.samples,
      k: args.k,
      maxTokens: args.maxTokens,
      provider,
      budget: args.budget,
      cache: store,
      resamples: args.resamples,
      seed: args.seed,
    });
    const payload = {
      ...report,
      cache: { hits: store.hits, misses: store.misses, corrupt: store.corrupt, entries: store.size() },
    };
    const text = JSON.stringify(payload, null, 1);
    if (args.out === undefined) {
      log(text);
    } else {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, `${text}\n`);
      log(summaryLine(report));
    }
    return 0;
  } catch (error) {
    log(`nvbench2 llm select: ${errorMessage(error)}`);
    return 2;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main());
