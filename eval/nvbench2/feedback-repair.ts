/**
 * The validator-feedback repair arm — nvAgent's `Validator` loop, priced and scored on one frozen arm.
 *
 * nvAgent (arXiv:2502.05036, `geliang0114/nvAgent`) runs a Validator that reads the chart the
 * composer wrote, checks it, and on an error feeds the error back to a refiner for another round.
 * `eval/nvbench2/feedback-probe.ts` priced that mechanism at zero calls: on the frozen chat-dev arm
 * the `anyHard` trigger fires on 214 of 750 questions, 108 misses and 106 hits, and the warning
 * codes are already priced into the GVS selector. What the probe could not say is whether one
 * repair call on those questions moves the reading.
 *
 * This arm buys that answer once, under the registered `nvagent-validator-feedback` candidate:
 *
 * - the trigger is `anyHard` over the top-`k` predictions: the first prediction whose chart object
 *   fails `verifyChart` (schema, channel type, aggregate, duplicate field) is a trigger;
 * - one repair call per triggered question, carrying the chart and its verifier codes back to the
 *   model under the same instruction the frozen arm answered (byte-identical system prompt, so the
 *   provider's prefix cache is the only discount and the prompt is not a second variable);
 * - the repaired chart replaces the rejected chart at the same slot, the other two slots are left
 *   alone, and both readings are taken by the ported judge over the same questions;
 * - the gate is the registered one: F1@3 >= +2.0pp, paired 95% bootstrap interval excluding zero,
 *   exact McNemar p < 0.05, no malformed reply, and the hits the trigger touched kept.
 *
 * ## Cost and where it is bounded
 *
 * Every call sits in the repository's content-addressed answer store under its own record version,
 * so a second dispatch of an unchanged prompt replays from disk at zero. Before the first call the
 * dispatch is quoted against the dearest measured arm for the model (`budget.ts`) and refused when
 * the quote is over its ceiling; beside that, the run keeps a running bill and stops issuing calls
 * once the ceiling is reached, so the ceiling is a hard stop rather than a forecast.
 *
 * Zero calls until `main` is dispatched: the module reads frozen artifacts and the corpus cache.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { billOf, type TokenCounts } from '../price.js';
import { cacheKey, openStore, type CacheIdentity, type ContentStore } from '../text2vis/content-store.js';
import { runIfEntry } from '../entry.js';
import {
  answerOf,
  buildSpecPrompt,
  DEFAULT_RULES,
  parseSpecs,
  PROMPT_VERSION,
  providerFromEnv,
  RULES,
  type Rule,
  type StoredAnswer,
} from './arm.js';
import {
  DEFAULT_BUDGET_CNY,
  quoteLine,
  quoteOf,
  refusalOf,
  unitPriceOf,
  type Budget,
  type Quote,
} from './budget.js';
import { cacheDir, parseSplit, resolveTypes, type SplitRow } from './check.js';
import { groundingOf } from './core/intent.js';
import type { ChartDraft, FieldType, GroundingMap, SchemaView, VerifyCode } from './core/types.js';
import { verifyChart } from './core/verify.js';
import { errorMessage, loadArtifact, type FeedbackSample } from './feedback-probe.js';
import { perQuestionOf, readingOf, type Case, type FieldTypes, type Reading } from './judge.js';
import { bootstrapCi, mcnemarExact } from './replay-gvs.js';

/** The registered bar: +2.0pp F1@3 and alpha 0.05 (`eval/prearms/designs.json`). */
export const REPAIR_MIN_DELTA_PP = 2;
export const REPAIR_ALPHA = 0.05;

/**
 * The answer store's record version.
 *
 * Shared with the answer arm rather than owned here: the key already hashes the full request, so a
 * repair entry cannot collide with an answer entry, and one bump to the store's format covers both
 * record types.
 */
const REPAIR_RECORD_VERSION = PROMPT_VERSION;

/** One sentence per verifier code, so the model is told what the code it is shown means. */
export const REPAIR_NOTES: Readonly<Record<VerifyCode, string>> = {
  E_MARK_UNSUPPORTED: 'the mark is not one of the corpus marks',
  E_NO_ENCODING: 'the chart has no recognised channel',
  E_UNKNOWN_FIELD: 'a channel or filter names a column the table does not have',
  E_TYPE_CHANNEL: 'a column sits on a channel its type cannot take',
  E_AGG_ILLEGAL: 'the aggregate is not one of count/sum/mean/min/max, or it sits on x or color',
  E_DUPLICATE_FIELD: 'the same column appears on two channels',
  W_UNGROUNDED: 'the question does not mention this column',
  W_AGG_UNGROUNDED: 'the question does not ask for this aggregate',
  W_FILTER_UNGROUNDED: 'the question does not mention this filter column',
};

/** The prediction slot a verifier rejected, and why. */
export interface RepairTrigger {
  /** Index in the scored top-`k` slice. */
  readonly slot: number;
  readonly chart: ChartDraft;
  readonly codes: readonly VerifyCode[];
}

/**
 * The first hard-errored prediction in the top-`k` slice, or nothing.
 *
 * A prediction that is not a chart object is skipped rather than triggered on: there is no chart to
 * hand back to the model, and the frozen arms carry none. A prediction that passes `verifyChart`
 * with warnings only is not a trigger either — those codes are ranked, not rejected.
 */
export function triggerOf(input: {
  readonly predictions: readonly unknown[];
  readonly k: number;
  readonly row: SplitRow;
  readonly types: FieldTypes;
}): RepairTrigger | undefined {
  const schema: SchemaView = {
    columns: input.row.columns,
    types: input.types as Readonly<Record<string, FieldType>>,
    examples: input.row.examples,
    counts: input.row.counts,
  };
  const grounding: GroundingMap = groundingOf(input.row.question, schema);
  const top = input.predictions.slice(0, input.k);
  for (let slot = 0; slot < top.length; slot += 1) {
    const entry = top[slot];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const chart = entry as ChartDraft;
    const verdict = verifyChart({ chart, schema, grounding });
    if (!verdict.ok) return { slot, chart, codes: verdict.codes };
  }
  return undefined;
}

/**
 * The repair instruction: the frozen arm's own prompt plus the rejected chart and its codes.
 *
 * The system half is `buildSpecPrompt` with `k = 1` under the rules the frozen arm ran, so the
 * model reads the same instruction that produced the chart it is now repairing; the user half
 * carries the rejected chart, the validator's codes and one line per code. Nothing about the gold
 * is ever in it, and nothing about the question is paraphrased.
 */
export function repairPrompt(input: {
  readonly row: SplitRow;
  readonly types: FieldTypes;
  readonly trigger: RepairTrigger;
  readonly rules: readonly Rule[];
}): readonly [string, string] {
  const [system, base] = buildSpecPrompt(input.row, input.types, 1, input.rules);
  const user = [
    base,
    '',
    'Your previous answer included this chart:',
    JSON.stringify(input.trigger.chart),
    `A deterministic validator rejected it with: ${input.trigger.codes.join(', ')}`,
    ...input.trigger.codes.map((code) => `- ${code}: ${REPAIR_NOTES[code]}`),
    'Rewrite that chart so that it fixes every error listed above. Reply with a JSON array of exactly one corrected chart and nothing else.',
  ].join('\n');
  return [system, user];
}

/** The identity of one repair request, so a repeated dispatch replays from the store. */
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

/** Refuse a sample list that is not the split it claims to be, before any trigger is read. */
function assertAligned(rows: readonly SplitRow[], samples: readonly FeedbackSample[]): void {
  if (samples.length !== rows.length) {
    throw new Error(`feedback repair: ${String(samples.length)} samples for ${String(rows.length)} split rows`);
  }
  rows.forEach((row, index) => {
    const sample = samples[index] as FeedbackSample;
    if (sample.csv !== row.csv || sample.question !== row.question) {
      throw new Error(`feedback repair: sample ${String(index)} is not the split row at the same index`);
    }
  });
}

/** Round a fraction to percentage points at two decimals, so a log line and an artifact agree. */
function roundPp(fraction: number): number {
  return Math.round(fraction * 10_000) / 100;
}

/** What one repair arm read; every number is derived from the frozen predictions and the replies. */
export interface RepairReport {
  readonly arm: string;
  readonly split: string;
  readonly model: string;
  readonly k: number;
  readonly rules: readonly Rule[];
  /** Questions scored (an empty gold list is skipped by the judge and by this count). */
  readonly questions: number;
  /** Questions whose top-`k` carried a hard verifier error. */
  readonly triggered: number;
  /** Calls issued to the endpoint this run. */
  readonly calls: number;
  /** Triggered questions answered from the store instead of the endpoint. */
  readonly replayed: number;
  readonly failed: number;
  readonly truncated: number;
  readonly malformed: number;
  /** Triggered questions whose call was not issued because the ceiling was reached. */
  readonly skipped: number;
  /** Triggered questions whose rejected chart was replaced by a parsed repair. */
  readonly repaired: number;
  readonly failureCodes?: Readonly<Record<string, number>>;
  /** Verifier codes seen across triggers, one per triggered question and code. */
  readonly codes: Readonly<Record<string, number>>;
  readonly baseline: Reading;
  readonly after: Reading;
  readonly delta: {
    readonly f1Pp: number;
    readonly ci95Pp: { readonly lower: number; readonly upper: number };
    readonly mcnemarP: number;
    readonly discordant: { readonly baselineOnly: number; readonly repairOnly: number };
  };
  /** What happened to the questions the trigger touched, by their baseline hit. */
  readonly touched: { readonly kept: number; readonly lost: number; readonly recovered: number };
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

/** Everything one repair run needs. */
export interface RepairOptions {
  readonly arm: string;
  readonly split: string;
  readonly rows: readonly SplitRow[];
  readonly types: Readonly<Record<string, FieldTypes>>;
  readonly samples: readonly FeedbackSample[];
  readonly k: number;
  readonly rules: readonly Rule[];
  readonly maxTokens: number;
  readonly provider: LlmProvider;
  readonly budget?: Budget;
  readonly cache?: ContentStore<StoredAnswer>;
  readonly resamples?: number;
  readonly seed?: number;
}

/**
 * Run the repair arm over one frozen artifact.
 *
 * Answers are stored content-addressed on the exact repair request, so a second run with the same
 * store replays every call at zero. The ceiling is enforced twice: the quote refuses the dispatch
 * before the first call (`main`), and the running bill stops issuing calls once the ceiling is
 * reached — the few calls in flight are the only overshoot, and concurrency is one here, so the
 * stop is exact.
 */
export async function runRepair(options: RepairOptions): Promise<RepairReport> {
  const { rows, samples, k, rules } = options;
  assertAligned(rows, samples);
  const budget: Budget = options.budget ?? DEFAULT_BUDGET_CNY;
  const resamples = options.resamples ?? 10_000;
  const seed = options.seed ?? 20_270_101;

  const baseCases: Case[] = [];
  const afterCases: Case[] = [];
  const triggeredAt: boolean[] = [];
  let triggered = 0;
  let calls = 0;
  let replayed = 0;
  let failed = 0;
  let truncated = 0;
  let malformed = 0;
  let skipped = 0;
  let repaired = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let yuan: number | undefined = 0;
  let spent = 0;
  let stoppedAtBudget = false;
  const codes: Record<string, number> = {};
  const failureCodes: Record<string, number> = {};

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] as FeedbackSample;
    if (sample.golds.length === 0) continue;
    const row = rows[index] as SplitRow;
    const rowTypes = options.types[row.csv] ?? {};
    const top = sample.predictions.slice(0, k);
    const trigger = triggerOf({ predictions: sample.predictions, k, row, types: rowTypes });
    let after: readonly unknown[] = top;
    if (trigger !== undefined) {
      triggered += 1;
      for (const code of trigger.codes) codes[code] = (codes[code] ?? 0) + 1;
      const [system, user] = repairPrompt({ row, types: rowTypes, trigger, rules });
      const model = options.provider.model;
      const key = cacheKey(identityOf(system, user, model, options.maxTokens), REPAIR_RECORD_VERSION);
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
          options.cache?.put(key, { version: REPAIR_RECORD_VERSION, model, reply, truncated: truncatedReply, usage });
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
          const first = parseSpecs(reply, 1)[0];
          if (first === undefined) {
            malformed += 1;
          } else {
            repaired += 1;
            after = top.map((entry, slot) => (slot === trigger.slot ? first : entry));
          }
        }
      }
    }
    baseCases.push({ predictions: top, golds: sample.golds, types: rowTypes });
    afterCases.push({ predictions: after, golds: sample.golds, types: rowTypes });
    triggeredAt.push(trigger !== undefined);
  }

  const basePer = perQuestionOf(baseCases, [k]);
  const afterPer = perQuestionOf(afterCases, [k]);
  const baseHit = basePer.hit[String(k)] as number[];
  const afterHit = afterPer.hit[String(k)] as number[];
  const baseF1 = basePer.f1[String(k)] as number[];
  const afterF1 = afterPer.f1[String(k)] as number[];

  let kept = 0;
  let lost = 0;
  let recovered = 0;
  let baselineOnly = 0;
  let repairOnly = 0;
  let diffSum = 0;
  const diffs: number[] = [];
  for (let at = 0; at < baseHit.length; at += 1) {
    const before = baseHit[at] as number;
    const next = afterHit[at] as number;
    if (before === 1 && next === 0) {
      baselineOnly += 1;
      if (triggeredAt[at] === true) lost += 1;
    } else if (before === 0 && next === 1) {
      repairOnly += 1;
      if (triggeredAt[at] === true) recovered += 1;
    } else if (before === 1 && next === 1 && triggeredAt[at] === true) {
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
  const mcnemarP = mcnemarExact(baselineOnly, repairOnly);
  const passed = deltaPp >= REPAIR_MIN_DELTA_PP && ciLowerPp > 0 && mcnemarP < REPAIR_ALPHA && malformed === 0;

  return {
    arm: options.arm,
    split: options.split,
    model: options.provider.model,
    k,
    rules,
    questions,
    triggered,
    calls,
    replayed,
    failed,
    truncated,
    malformed,
    skipped,
    repaired,
    ...(Object.keys(failureCodes).length === 0 ? {} : { failureCodes }),
    codes,
    baseline: readingOf(baseCases, [k]),
    after: readingOf(afterCases, [k]),
    delta: {
      f1Pp: deltaPp,
      ci95Pp: { lower: ciLowerPp, upper: ciUpperPp },
      mcnemarP,
      discordant: { baselineOnly, repairOnly },
    },
    touched: { kept, lost, recovered },
    gate: {
      deltaPp,
      minDeltaPp: REPAIR_MIN_DELTA_PP,
      ciLowerPp,
      alpha: REPAIR_ALPHA,
      mcnemarP,
      malformed,
      passed,
    },
    cost: { calls, promptTokens, completionTokens, yuan },
    budget: { ceiling: budget, spent, stoppedAtBudget },
  };
}

/**
 * How many questions this dispatch would trigger and how many are already paid for.
 *
 * Asked of a peek store so the quote cannot move the counters the real run reports: the quote is a
 * read-only look at the store, and the artifact's `cache` block has to describe the run alone.
 */
export function pendingOf(input: {
  readonly rows: readonly SplitRow[];
  readonly types: Readonly<Record<string, FieldTypes>>;
  readonly samples: readonly FeedbackSample[];
  readonly k: number;
  readonly rules: readonly Rule[];
  readonly model: string;
  readonly maxTokens: number;
  readonly store: ContentStore<StoredAnswer>;
}): { readonly triggered: number; readonly paid: number } {
  assertAligned(input.rows, input.samples);
  let triggered = 0;
  let paid = 0;
  input.samples.forEach((sample, index) => {
    if (sample.golds.length === 0) return;
    const row = input.rows[index] as SplitRow;
    const types = input.types[row.csv] ?? {};
    const trigger = triggerOf({ predictions: sample.predictions, k: input.k, row, types });
    if (trigger === undefined) return;
    triggered += 1;
    const [system, user] = repairPrompt({ row, types, trigger, rules: input.rules });
    const key = cacheKey(identityOf(system, user, input.model, input.maxTokens), REPAIR_RECORD_VERSION);
    if (input.store.get(key, { model: input.model }) !== undefined) paid += 1;
  });
  return { triggered, paid };
}

/**
 * The rule list a frozen artifact names, or the product rules when it names none.
 *
 * The artifact that produced the predictions is the instrument that answered them; a repair prompt
 * under a different rule set would be a second variable. A rule name this repository does not know
 * refuses the dispatch rather than silently turning the rule off.
 */
export function rulesOfArtifact(raw: readonly string[] | undefined): readonly Rule[] {
  if (raw === undefined) return DEFAULT_RULES;
  const out: Rule[] = [];
  for (const entry of raw) {
    if (!(RULES as readonly string[]).includes(entry)) {
      throw new Error(`feedback repair: the artifact names rule '${entry}', which is not a rule`);
    }
    out.push(entry as Rule);
  }
  return out;
}

/** Arguments of the repair CLI. */
export interface RepairArgs {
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
    throw new Error(`nvbench2-feedback-repair: ${flag} ${raw} is not a positive whole number`);
  }
  return value;
}

/** Parse the repair CLI, refusing any flag it does not know rather than ignoring it. */
export function parseArgs(argv: readonly string[]): RepairArgs {
  const known = ['--artifact', '--arm', '--cache', '--metrics', '--k', '--max-tokens', '--budget', '--resamples', '--seed', '--out'];
  const seen = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !known.includes(flag)) {
      throw new Error(`nvbench2-feedback-repair: bad argument '${String(flag)}' (usage: --artifact <frozen arm json[.gz]> [--arm label] [--cache dir] [--metrics file] [--k n] [--max-tokens n] [--budget yuan|none] [--resamples n] [--seed n] [--out path])`);
    }
    seen.set(flag, value);
  }
  const artifact = seen.get('--artifact');
  if (artifact === undefined) throw new Error('nvbench2-feedback-repair: --artifact <frozen arm json[.gz]> is required');
  const rawBudget = seen.get('--budget');
  const budget: Budget = rawBudget === undefined ? DEFAULT_BUDGET_CNY : rawBudget === 'none' ? 'none' : Number(rawBudget);
  if (budget !== 'none' && (!Number.isFinite(budget) || budget < 0)) {
    throw new Error(`nvbench2-feedback-repair: --budget ${String(rawBudget)} is not an amount of money or none`);
  }
  const out = seen.get('--out');
  return {
    artifact,
    arm: seen.get('--arm') ?? 'frozen-arm',
    cache: seen.get('--cache') ?? cacheDir(),
    metrics: seen.get('--metrics') ?? 'eval/nvbench2/metrics.json',
    k: integerOf('--k', seen.get('--k'), 3),
    maxTokens: integerOf('--max-tokens', seen.get('--max-tokens'), 600),
    budget,
    resamples: integerOf('--resamples', seen.get('--resamples'), 10_000),
    seed: integerOf('--seed', seen.get('--seed'), 20_270_101),
    ...(out === undefined ? {} : { out }),
  };
}

/** The one-line summary printed for a run. */
export function summaryLine(report: RepairReport): string {
  const f1 = (value: number): string => (value * 100).toFixed(2);
  const sign = report.delta.f1Pp >= 0 ? '+' : '';
  return `nvbench2 feedback repair [${report.arm}]: questions ${String(report.questions)} triggered ${String(report.triggered)} `
    + `calls ${String(report.calls)} replayed ${String(report.replayed)} repaired ${String(report.repaired)} failed ${String(report.failed)} `
    + `truncated ${String(report.truncated)} malformed ${String(report.malformed)} skipped ${String(report.skipped)} | `
    + `F1@${String(report.k)} ${f1(report.baseline.f1[report.k] as number)} -> ${f1(report.after.f1[report.k] as number)} `
    + `(${sign}${report.delta.f1Pp.toFixed(2)}pp, CI [${report.delta.ci95Pp.lower.toFixed(2)}, ${report.delta.ci95Pp.upper.toFixed(2)}], `
    + `p ${report.delta.mcnemarP.toPrecision(3)}) kept ${String(report.touched.kept)} lost ${String(report.touched.lost)} `
    + `recovered ${String(report.touched.recovered)} | gate ${report.gate.passed ? 'pass' : 'fail'} | `
    + `cost ¥${(report.cost.yuan ?? 0).toFixed(4)}`;
}

/**
 * The repair arm on one frozen artifact. Exit codes: 0 measured, 2 unreadable input, a refused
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
    const rules = rulesOfArtifact(artifact.rules);
    const metrics: unknown = JSON.parse(readFileSync(args.metrics, 'utf8'));
    const provider = deps.provider ?? providerFromEnv(env);
    const peek = openStore<StoredAnswer>(`${cache}/answers`, REPAIR_RECORD_VERSION, (parsed, expect) =>
      answerOf(parsed, expect?.model));
    const pending = pendingOf({
      rows,
      types,
      samples: artifact.samples,
      k: args.k,
      rules,
      model: provider.model,
      maxTokens: args.maxTokens,
      store: peek,
    });
    const quote: Quote = quoteOf({
      model: provider.model,
      questions: pending.triggered,
      paid: pending.paid,
      unit: unitPriceOf(metrics, provider.model, rules),
    });
    log(quoteLine(quote));
    const refusal = refusalOf(quote, args.budget);
    if (refusal !== undefined) throw new Error(refusal);
    const store = openStore<StoredAnswer>(`${cache}/answers`, REPAIR_RECORD_VERSION, (parsed, expect) =>
      answerOf(parsed, expect?.model));
    const report = await runRepair({
      arm: args.arm,
      split: artifact.split,
      rows,
      types,
      samples: artifact.samples,
      k: args.k,
      rules,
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
    log(`nvbench2 feedback repair: ${errorMessage(error)}`);
    return 2;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main());
