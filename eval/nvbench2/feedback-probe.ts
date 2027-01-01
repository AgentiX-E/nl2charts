/**
 * Zero-call price of a validator-feedback repair round — the nvAgent `Validator` analog.
 *
 * nvAgent (arXiv:2502.05036, `geliang0114/nvAgent`) runs three agents: a Processor that filters
 * the context, a Composer that plans a visual query (VQL), and a Validator that translates the
 * VQL to matplotlib code, executes it, and on a runtime error feeds the error text back to a
 * refiner that rewrites the VQL for another round (at most three). The mechanism is not a better
 * prompt; it is **error detection followed by a repair call**.
 *
 * nvBench 2.0 has no executable chart judge: its corpus compares Vega-Lite fragments, so the
 * closest zero-call detector is `core/verify.ts` (`verifyChart`: schema, channel type, aggregate,
 * duplicate field, lexical grounding). This probe asks what a Validator-style loop could act on
 * before any model call is spent:
 *
 * - how many top-k predictions carry a detector code, split into hard errors (`E_*`) and warnings
 *   (`W_*`), and how those codes distribute across the split;
 * - what each trigger rule would catch: `anyHard`, `allHard`, `anyCode`, `allCode`, with the hit /
 *   miss split beside every count so a trigger that fires on correct charts cannot be mistaken for
 *   a detector of wrong ones;
 * - the deterministic repair ceiling: applying the verifier's own `replace-field` / `drop-channel`
 *   fixes and checking whether any repaired chart matches a gold (a recovered question is a miss
 *   that becomes a hit without a call);
 * - the misses the verifier cannot see at all — every top-k prediction parseable and code-free —
 *   which is the share of the residual that a feedback round can never trigger on.
 *
 * Zero model calls. Reads the frozen arm artifacts (gzip or plain JSON) and the corpus cache only.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { runIfEntry } from '../entry.js';
import { cacheDir, parseSplit, resolveTypes, type SplitRow } from './check.js';
import { groundingOf } from './core/intent.js';
import { SELECT_K, type ChartDraft, type FieldType, type Fix, type GroundingMap, type SchemaView } from './core/types.js';
import { verifyChart } from './core/verify.js';
import { compareCharts, isRecord, perQuestionOf, preprocess, type Chart, type FieldTypes } from './judge.js';

/** One frozen question: the predictions the arm scored and the corpus golds. */
export interface FeedbackSample {
  readonly csv: string;
  readonly question: string;
  readonly predictions: readonly unknown[];
  readonly golds: readonly Chart[];
}

/** A frozen artifact's split name and samples, after shape validation. */
export interface FeedbackArtifact {
  readonly split: 'dev' | 'test';
  /** The instruction the arm answered under, when the artifact names it. */
  readonly rules?: readonly string[];
  readonly samples: readonly FeedbackSample[];
}

/** A trigger rule's reach: how many hit and missed questions it fires on. */
export interface TriggerCount {
  readonly hits: number;
  readonly misses: number;
  /** The caught misses as percentage points of the scored split. */
  readonly missesPp: number;
}

/** What one arm's frozen predictions say about a validator-feedback round. */
export interface FeedbackReport {
  readonly arm: string;
  readonly split: string;
  readonly k: number;
  readonly questions: number;
  readonly emptyGold: number;
  readonly hits: number;
  readonly misses: number;
  readonly predictions: number;
  readonly unparseable: number;
  readonly hardPredictions: number;
  readonly warnedPredictions: number;
  readonly cleanPredictions: number;
  readonly codes: Readonly<Record<string, number>>;
  readonly triggers: {
    readonly anyHard: TriggerCount;
    readonly allHard: TriggerCount;
    readonly anyCode: TriggerCount;
    readonly allCode: TriggerCount;
  };
  readonly deterministicRepair: {
    readonly questionsWithFix: number;
    readonly recovered: number;
    readonly recoveredPp: number;
  };
  readonly invisibleMisses: number;
  readonly invisibleMissesPp: number;
  readonly emptyPredictionMisses: number;
}

/** Input of one probe run: the arm label, the split rows, the types and the frozen samples. */
export interface FeedbackInput {
  readonly arm: string;
  readonly split?: string;
  readonly rows: readonly SplitRow[];
  readonly types: Readonly<Record<string, FieldTypes>>;
  readonly samples: readonly FeedbackSample[];
  readonly k?: number;
}

function ppOf(count: number, total: number): number {
  return total === 0 ? 0 : Math.round((count / total) * 10_000) / 100;
}

/**
 * Apply the deterministic fixes `verifyChart` proposed to one chart.
 *
 * `replace-field` and `add-field` both name the field a channel should carry; `drop-channel`
 * removes the channel. A chart whose encoding is missing or not an object is returned unchanged:
 * the verifier never proposes a fix for it, and testing the export keeps that guard honest.
 */
export function applyFixes(chart: ChartDraft, fixes: readonly Fix[]): ChartDraft {
  let out = chart;
  for (const fix of fixes) {
    const encoding = isRecord(out['encoding']) ? out['encoding'] : undefined;
    if (encoding === undefined) continue;
    if (fix.kind === 'drop-channel') {
      const next: Record<string, unknown> = { ...encoding };
      delete next[fix.channel];
      out = { ...out, encoding: next };
    } else {
      const current = isRecord(encoding[fix.channel]) ? { ...(encoding[fix.channel] as Record<string, unknown>) } : {};
      current['field'] = fix.field;
      out = { ...out, encoding: { ...encoding, [fix.channel]: current } };
    }
  }
  return out;
}

/** One prediction's verifier outcome: `undefined` when the entry is not a chart object. */
type PredictionVerdict = ReturnType<typeof verifyChart> | undefined;

function verdictOf(prediction: unknown, schema: SchemaView, grounding: GroundingMap): PredictionVerdict {
  if (!isRecord(prediction)) return undefined;
  return verifyChart({ chart: prediction as ChartDraft, schema, grounding });
}

function isHard(verdict: PredictionVerdict): boolean {
  return verdict === undefined || !verdict.ok;
}

/** Raise the caught misses of one trigger rule from the raw hit/miss tally. */
function triggerOf(hit: number, miss: number, questions: number): TriggerCount {
  return { hits: hit, misses: miss, missesPp: ppOf(miss, questions) };
}

/**
 * Probe one arm's frozen predictions.
 *
 * Every sample is aligned with its split row by csv name and question text; a misaligned pair
 * throws rather than reading a schema that belongs to another table.
 */
export function probeFeedback(input: FeedbackInput): FeedbackReport {
  const k = input.k ?? SELECT_K;
  const { rows, types, samples } = input;
  if (samples.length !== rows.length) {
    throw new Error(`feedback probe: ${String(samples.length)} samples for ${String(rows.length)} split rows`);
  }
  rows.forEach((row, index) => {
    const sample = samples[index] as FeedbackSample;
    if (sample.csv !== row.csv || sample.question !== row.question) {
      throw new Error(`feedback probe: sample ${String(index)} is not the split row at the same index`);
    }
  });

  const scored: Array<{ row: SplitRow; sample: FeedbackSample; types: FieldTypes }> = [];
  const total = samples.length;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] as FeedbackSample;
    if (sample.golds.length === 0) continue;
    scored.push({ row: rows[index] as SplitRow, sample, types: types[(rows[index] as SplitRow).csv] ?? {} });
  }
  const hit = perQuestionOf(
    scored.map((entry) => ({ predictions: entry.sample.predictions, golds: entry.sample.golds, types: entry.types })),
    [k],
  ).hit[String(k)] as number[];

  let questions = 0;
  let hits = 0;
  let misses = 0;
  let predictions = 0;
  let unparseable = 0;
  let hardPredictions = 0;
  let warnedPredictions = 0;
  let cleanPredictions = 0;
  const codes: Record<string, number> = {};
  const trigger = {
    anyHard: { hits: 0, misses: 0 },
    allHard: { hits: 0, misses: 0 },
    anyCode: { hits: 0, misses: 0 },
    allCode: { hits: 0, misses: 0 },
  };
  let questionsWithFix = 0;
  let recovered = 0;
  let invisibleMisses = 0;
  let emptyPredictionMisses = 0;

  scored.forEach((entry, scoredIndex) => {
    const sample = entry.sample;
    const schema: SchemaView = {
      columns: entry.row.columns,
      types: entry.types as Readonly<Record<string, FieldType>>,
      examples: entry.row.examples,
      counts: entry.row.counts,
    };
    const grounding: GroundingMap = groundingOf(entry.row.question, schema);
    const top = sample.predictions.slice(0, k);
    const verdicts: PredictionVerdict[] = top.map((prediction) => verdictOf(prediction, schema, grounding));
    const isHit = hit[scoredIndex] === 1;

    questions += 1;
    predictions += top.length;
    for (const verdict of verdicts) {
      if (verdict === undefined) {
        unparseable += 1;
        continue;
      }
      if (!verdict.ok) hardPredictions += 1;
      else if (verdict.codes.length > 0) warnedPredictions += 1;
      else cleanPredictions += 1;
      for (const code of verdict.codes) codes[code] = (codes[code] ?? 0) + 1;
    }

    const fires = {
      anyHard: verdicts.some((verdict) => isHard(verdict)),
      allHard: verdicts.length > 0 && verdicts.every((verdict) => isHard(verdict)),
      anyCode: verdicts.some((verdict) => verdict !== undefined && verdict.codes.length > 0),
      allCode: verdicts.length > 0 && verdicts.every((verdict) => verdict !== undefined && verdict.codes.length > 0),
    };
    const bucket = isHit ? 'hits' : 'misses';
    for (const name of ['anyHard', 'allHard', 'anyCode', 'allCode'] as const) {
      if (fires[name]) trigger[name][bucket] += 1;
    }

    if (isHit) {
      hits += 1;
      return;
    }
    misses += 1;
    if (top.length === 0) emptyPredictionMisses += 1;
    const allClean = verdicts.length > 0 && verdicts.every((verdict) => verdict !== undefined && verdict.codes.length === 0);
    if (allClean) invisibleMisses += 1;

    const golds = preprocess(sample.golds, entry.types).filter((chart): chart is Chart => chart !== null);
    const repaired: Chart[] = [];
    for (let index = 0; index < top.length; index += 1) {
      const verdict = verdicts[index];
      const prediction = top[index];
      if (verdict === undefined || verdict.fixes.length === 0 || !isRecord(prediction)) continue;
      repaired.push(applyFixes(prediction as ChartDraft, verdict.fixes) as Chart);
    }
    if (repaired.length > 0) questionsWithFix += 1;
    const repairedCharts = preprocess(repaired, entry.types).filter((chart): chart is Chart => chart !== null);
    if (repairedCharts.some((chart) => golds.some((gold) => compareCharts(chart, gold)))) recovered += 1;
  });

  return {
    arm: input.arm,
    split: input.split ?? '',
    k,
    questions,
    emptyGold: total - scored.length,
    hits,
    misses,
    predictions,
    unparseable,
    hardPredictions,
    warnedPredictions,
    cleanPredictions,
    codes,
    triggers: {
      anyHard: triggerOf(trigger.anyHard.hits, trigger.anyHard.misses, questions),
      allHard: triggerOf(trigger.allHard.hits, trigger.allHard.misses, questions),
      anyCode: triggerOf(trigger.anyCode.hits, trigger.anyCode.misses, questions),
      allCode: triggerOf(trigger.allCode.hits, trigger.allCode.misses, questions),
    },
    deterministicRepair: {
      questionsWithFix,
      recovered,
      recoveredPp: ppOf(recovered, questions),
    },
    invisibleMisses,
    invisibleMissesPp: ppOf(invisibleMisses, questions),
    emptyPredictionMisses,
  };
}

/** Load one frozen artifact, gzip or plain, and validate its shape. */
export function loadArtifact(path: string): FeedbackArtifact {
  if (!existsSync(path)) throw new Error(`feedback probe: artifact not found: ${path}`);
  const raw = readFileSync(path);
  const zipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const parsed: unknown = JSON.parse(zipped ? gunzipSync(raw).toString('utf8') : raw.toString('utf8'));
  if (!isRecord(parsed)) throw new Error('feedback probe: the artifact is not an object');
  const split = parsed['split'];
  if (split !== 'dev' && split !== 'test') throw new Error(`feedback probe: the artifact names an unknown split '${String(split)}'`);
  const rawRules = parsed['rules'];
  if (rawRules !== undefined && (!Array.isArray(rawRules) || !rawRules.every((entry) => typeof entry === 'string'))) {
    throw new Error('feedback probe: the artifact carries a rules field that is not a list of strings');
  }
  const rules = rawRules as string[] | undefined;
  const rawSamples = parsed['samples'];
  if (!Array.isArray(rawSamples)) throw new Error('feedback probe: the artifact carries no samples list');
  const samples = rawSamples.map((entry, index): FeedbackSample => {
    if (!isRecord(entry)) throw new Error(`feedback probe: sample ${String(index)} is not an object`);
    const csv = entry['csv'];
    const question = entry['question'];
    const predictions = entry['predictions'];
    const golds = entry['golds'];
    if (typeof csv !== 'string' || typeof question !== 'string') {
      throw new Error(`feedback probe: sample ${String(index)} has no csv or question`);
    }
    if (!Array.isArray(predictions) || !Array.isArray(golds)) {
      throw new Error(`feedback probe: sample ${String(index)} has no predictions or golds list`);
    }
    return { csv, question, predictions, golds: golds as Chart[] };
  });
  return { split, ...(rules === undefined ? {} : { rules }), samples };
}

/** Arguments of the probe CLI. */
export interface ProbeArgs {
  readonly arms: ReadonlyArray<{ readonly label: string; readonly path: string }>;
  readonly cache?: string;
  readonly out?: string;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function armOf(value: string): { label: string; path: string } {
  const split = value.indexOf('=');
  const label = split === -1 ? '' : value.slice(0, split);
  const path = split === -1 ? '' : value.slice(split + 1);
  if (label.length === 0 || path.length === 0) {
    throw new Error(`nvbench2-feedback-probe: --arm takes <label>=<artifact path>, got '${value}'`);
  }
  return { label, path };
}

/** Parse repeated `--arm label=path`, optional `--cache` and `--out`; refuse anything else. */
export function parseArgs(argv: readonly string[]): ProbeArgs {
  const arms: Array<{ label: string; path: string }> = [];
  let cache: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--arm', '--cache', '--out'].includes(flag)) {
      throw new Error(`nvbench2-feedback-probe: bad argument '${String(flag)}' (usage: --arm label=path [...] --cache <dir> --out <path>)`);
    }
    if (flag === '--arm') arms.push(armOf(value));
    else if (flag === '--cache') cache = value;
    else out = value;
  }
  if (arms.length === 0) throw new Error('nvbench2-feedback-probe: at least one --arm label=path is required');
  return { arms, ...(cache === undefined ? {} : { cache }), ...(out === undefined ? {} : { out }) };
}

/** The one-line summary printed for each arm. */
export function summaryLine(report: FeedbackReport): string {
  const t = report.triggers;
  return `nvbench2 feedback probe [${report.arm}]: questions ${String(report.questions)} hits ${String(report.hits)} misses ${String(report.misses)} `
    + `preds ${String(report.predictions)} hard ${String(report.hardPredictions)} warned ${String(report.warnedPredictions)} clean ${String(report.cleanPredictions)} unparseable ${String(report.unparseable)} `
    + `anyHard ${String(t.anyHard.hits)}h/${String(t.anyHard.misses)}m (${t.anyHard.missesPp.toFixed(2)}pp) `
    + `allHard ${String(t.allHard.hits)}h/${String(t.allHard.misses)}m (${t.allHard.missesPp.toFixed(2)}pp) `
    + `anyCode ${String(t.anyCode.hits)}h/${String(t.anyCode.misses)}m (${t.anyCode.missesPp.toFixed(2)}pp) `
    + `allCode ${String(t.allCode.hits)}h/${String(t.allCode.misses)}m (${t.allCode.missesPp.toFixed(2)}pp) `
    + `detRepair ${String(report.deterministicRepair.recovered)}/${String(report.deterministicRepair.questionsWithFix)} (${report.deterministicRepair.recoveredPp.toFixed(2)}pp) `
    + `invisibleMisses ${String(report.invisibleMisses)} (${report.invisibleMissesPp.toFixed(2)}pp)`;
}

/**
 * Run the probe over one or more frozen artifacts.
 *
 * Exit codes: 0 measured, 2 unreadable cache, artifact or bad arguments.
 */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): number {
  try {
    const args = parseArgs(argv);
    const cache = cacheDir(args.cache);
    const typesPath = join(cache, 'metadata.json');
    if (!existsSync(typesPath)) throw new Error(`metadata is cold: ${typesPath} — run fetch and metadata.py first`);
    const types = resolveTypes(JSON.parse(readFileSync(typesPath, 'utf8')));
    const reports: FeedbackReport[] = [];
    for (const arm of args.arms) {
      const artifact = loadArtifact(arm.path);
      const splitPath = join(cache, `${artifact.split}.json`);
      if (!existsSync(splitPath)) throw new Error(`split is cold: ${splitPath} — run \`node eval/nvbench2/fetch.mjs\``);
      const rows = parseSplit(readFileSync(splitPath, 'utf8'));
      const report = probeFeedback({
        arm: arm.label,
        split: artifact.split,
        rows,
        types,
        samples: artifact.samples,
      });
      reports.push(report);
      log(summaryLine(report));
    }
    if (args.out !== undefined) writeFileSync(args.out, `${JSON.stringify({ cache, arms: reports }, null, 2)}\n`);
    return 0;
  } catch (error) {
    log(`nvbench2 feedback probe: ${errorMessage(error)}`);
    return 2;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main());
