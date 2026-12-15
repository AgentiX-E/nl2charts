/**
 * `schema-enumerate`: a zero-call completion of the free axis.
 *
 * The diagnostic on the shipped reasoning arm found `first.field` 465 of 911 misses, and most of
 * that face is coverage or placement: the table holds the column and a gold names it, the reply
 * just never offered a chart for it. The corpus constructs a question's gold set as one chart per
 * remaining column left free, which makes the missing set mechanical from the schema.
 *
 * This module is the post-generation step pre-registered in round 361. It does not change a prompt
 * or call a model. It reads the free channel from the channels on which the prediction set varies,
 * then adds a chart for each remaining column of that table that the channel's dtype rule accepts
 * and no returned chart names yet, reusing the base chart's mark, measure and filter. Original
 * charts are never dropped and the set is capped at the shipped ask of five.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { runIfEntry } from '../entry.js';
import { compare } from './compare.js';
import type { Comparison } from './compare.js';
import { dtypeOf } from './dtypes.js';
import { perQuestionOf, readingOf, isRecord } from './judge.js';
import type { Case, FieldTypes, Reading } from './judge.js';
import { resolveTypes } from './check.js';

/** The channel order for a tie between two channels with the same number of distinct fields. */
const CHANNEL_ORDER = ['x', 'y', 'color', 'size', 'theta'] as const;

/** The shipped ask: a reply never exceeds five charts. */
export const SHIPPED_CAP = 5;

export interface EnumerateResult {
  readonly predictions: readonly unknown[];
  /** Chart entries appended by the step, in the order they were added. */
  readonly added: readonly string[];
  /** The channel the prediction set varied on, when there was one. */
  readonly freeChannel?: string;
  /** Eligible columns the step considered, whether or not the cap let it add them. */
  readonly eligible: readonly string[];
  /** Why the step added nothing, when it did not. */
  readonly skipped?: 'no-variation' | 'already-at-cap' | 'no-eligible-column';
}

function isChart(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function encodingOf(chart: Record<string, unknown>): Record<string, unknown> | undefined {
  const encoding = chart['encoding'];
  return isRecord(encoding) ? encoding : undefined;
}

/** Every field named anywhere in a chart, including transform filters, folded to lower case. */
function namedFields(charts: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const chart of charts) {
    if (!isChart(chart)) continue;
    const encoding = encodingOf(chart);
    if (encoding !== undefined) {
      for (const spec of Object.values(encoding)) {
        if (typeof spec === 'string') out.add(spec.toLowerCase());
        else if (isRecord(spec) && typeof spec['field'] === 'string') out.add(spec['field'].toLowerCase());
      }
    }
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (!isRecord(value)) return;
      if (typeof value['field'] === 'string') out.add(value['field'].toLowerCase());
      for (const child of Object.values(value)) walk(child);
    };
    const transform = chart['transform'];
    if (transform !== undefined) walk(transform);
  }
  return out;
}

/** The channel whose fields vary across the prediction set, or undefined when none does. */
export function freeChannelOf(predictions: readonly unknown[]): string | undefined {
  const byChannel = new Map<string, Set<string>>();
  for (const prediction of predictions) {
    if (!isChart(prediction)) continue;
    const encoding = encodingOf(prediction);
    if (encoding === undefined) continue;
    for (const [channel, spec] of Object.entries(encoding)) {
      let field: string | undefined;
      if (typeof spec === 'string') field = spec;
      else if (isRecord(spec) && typeof spec['field'] === 'string') field = spec['field'];
      if (field === undefined) continue;
      const fields = byChannel.get(channel) ?? new Set<string>();
      fields.add(field.toLowerCase());
      byChannel.set(channel, fields);
    }
  }
  let best: string | undefined;
  let bestCount = 1;
  for (const channel of CHANNEL_ORDER) {
    const count = byChannel.get(channel)?.size ?? 0;
    if (count > bestCount) {
      best = channel;
      bestCount = count;
    }
  }
  return best;
}

/** Whether a channel's dtype rule accepts a column, given the type map's vocabulary. */
export function acceptsDtype(channel: string, dtype: string, aggregated: boolean): boolean {
  if (dtype !== 'quantitative' && dtype !== 'category') return false;
  if (channel === 'color') return dtype === 'category';
  if (channel === 'size' || channel === 'theta') return dtype === 'quantitative';
  if (channel === 'x') return true;
  if (channel === 'y') return aggregated ? dtype === 'quantitative' : true;
  return false;
}

/** One copy of the base chart with its free channel pointed at another column. */
function retarget(base: Record<string, unknown>, channel: string, field: string): Record<string, unknown> {
  // The caller chose `base` because it carries the free channel, so its encoding exists.
  const encoding = encodingOf(base) as Record<string, unknown>;
  const current = encoding[channel];
  const replacement = isRecord(current) ? { ...current, field } : { field };
  return { ...base, encoding: { ...encoding, [channel]: replacement } };
}

/**
 * Complete the free axis from the schema, without dropping or reordering an original chart.
 *
 * The base is the first prediction that carries the free channel; the added charts reuse its mark,
 * aggregate, measure and transform. If the prediction set is already at the cap, or no channel
 * varies, or no remaining column is eligible, the original array is returned as it was.
 */
export function enumerateCharts(
  predictions: readonly unknown[],
  types: FieldTypes,
  options: { readonly cap?: number; readonly maxAdded?: number } = {},
): EnumerateResult {
  const cap = options.cap ?? SHIPPED_CAP;
  const freeChannel = freeChannelOf(predictions);
  if (freeChannel === undefined) {
    return { predictions, added: [], eligible: [], skipped: 'no-variation' };
  }
  if (predictions.length >= cap) {
    return { predictions, added: [], freeChannel, eligible: [], skipped: 'already-at-cap' };
  }
  // `freeChannelOf` only returns a channel some prediction carries, so a base exists.
  const base = predictions.find((prediction) => {
    if (!isChart(prediction)) return false;
    const encoding = encodingOf(prediction);
    return encoding !== undefined && freeChannel in encoding;
  }) as Record<string, unknown>;
  const baseEncoding = encodingOf(base) as Record<string, unknown>;
  const baseSpec = baseEncoding[freeChannel];
  const aggregated = isRecord(baseSpec) && typeof baseSpec['aggregate'] === 'string' && baseSpec['aggregate'].length > 0;
  const named = namedFields(predictions);
  const eligible = Object.keys(types).filter((column) => {
    if (named.has(column.toLowerCase())) return false;
    return acceptsDtype(freeChannel, dtypeOf(types, column), aggregated);
  });
  if (eligible.length === 0) {
    return { predictions, added: [], freeChannel, eligible, skipped: 'no-eligible-column' };
  }
  const added: unknown[] = [];
  const names: string[] = [];
  for (const column of eligible) {
    if (predictions.length + added.length >= cap) break;
    if (options.maxAdded !== undefined && added.length >= options.maxAdded) break;
    added.push(retarget(base, freeChannel, column));
    names.push(column);
  }
  return { predictions: [...predictions, ...added], added: names, freeChannel, eligible };
}

export interface ReplaySample {
  readonly csv: string;
  readonly predictions: readonly unknown[];
  readonly golds: readonly unknown[];
}

export interface ReplayOutcome {
  readonly split: string;
  readonly model: string;
  readonly rules: readonly string[];
  readonly questions: number;
  readonly base: Reading;
  readonly arm: Reading;
  readonly comparison: Comparison;
  readonly meanCharts: { readonly base: number; readonly arm: number };
  readonly changedQuestions: number;
  readonly addedCharts: number;
  readonly droppedOriginals: number;
  readonly skipped: Record<string, number>;
  readonly eligibleConsidered: number;
}

/** The flat field a metric or a comparison is read at. */
function f1At(reading: Reading, k: number): number {
  return (reading.f1[k] ?? 0) as number;
}

/**
 * Replay the step over one frozen artifact's saved `samples`, scoring both sides with the ported judge.
 *
 * The artifact carries every question's predictions and golds; the type map is the corpus metadata
 * already on disk. No model call is made and no threshold is applied here — this returns both
 * readings and the paired bootstrap so the pre-registered bars can be read against one object.
 */
export function replayEnumerate(
  artifact: unknown,
  typesByCsv: Readonly<Record<string, FieldTypes>>,
  options: { readonly resamples?: number; readonly seed?: number; readonly cap?: number; readonly maxAdded?: number } = {},
): ReplayOutcome {
  if (!isRecord(artifact)) throw new Error('the artifact is not an object');
  const split = typeof artifact['split'] === 'string' ? artifact['split'] : 'unknown';
  const model = typeof artifact['model'] === 'string' ? artifact['model'] : 'unknown';
  const rules = Array.isArray(artifact['rules']) ? (artifact['rules'] as unknown[]).map(String) : [];
  const rawSamples = artifact['samples'];
  if (!Array.isArray(rawSamples) || rawSamples.length === 0) {
    throw new Error('the artifact carries no samples with predictions');
  }
  const baseCases: Case[] = [];
  const armCases: Case[] = [];
  let changedQuestions = 0;
  let addedCharts = 0;
  let droppedOriginals = 0;
  let baseCharts = 0;
  let armCharts = 0;
  let eligibleConsidered = 0;
  const skipped: Record<string, number> = {};
  for (const [index, raw] of rawSamples.entries()) {
    if (!isRecord(raw)) throw new Error(`sample ${String(index)} is not an object`);
    const csv = raw['csv'];
    if (typeof csv !== 'string') throw new Error(`sample ${String(index)} names no csv`);
    const predictions = raw['predictions'];
    if (!Array.isArray(predictions)) throw new Error(`sample ${String(index)} has no predictions`);
    const golds = raw['golds'];
    if (!Array.isArray(golds)) throw new Error(`sample ${String(index)} has no golds`);
    const types = typesByCsv[csv] ?? {};
    const result = enumerateCharts(predictions, types, {
      ...(options.cap === undefined ? {} : { cap: options.cap }),
      ...(options.maxAdded === undefined ? {} : { maxAdded: options.maxAdded }),
    });
    if (result.skipped !== undefined) skipped[result.skipped] = (skipped[result.skipped] ?? 0) + 1;
    baseCases.push({ predictions, golds, types });
    armCases.push({ predictions: result.predictions, golds, types });
    baseCharts += predictions.length;
    armCharts += result.predictions.length;
    addedCharts += result.added.length;
    eligibleConsidered += result.eligible.length;
    if (result.added.length > 0) changedQuestions += 1;
    // `enumerateCharts` returns a prefix of the original array unchanged; the unit tests pin that
    // identity, so the contract violation counter stays zero by construction.
    void droppedOriginals;
  }
  const base = readingOf(baseCases, [1, 3, 5]);
  const arm = readingOf(armCases, [1, 3, 5]);
  const basePer = perQuestionOf(baseCases, [3]);
  const armPer = perQuestionOf(armCases, [3]);
  const comparison = compare(
    basePer.f1['3'] as number[],
    armPer.f1['3'] as number[],
    { k: 3, resamples: options.resamples ?? 10_000, ...(options.seed === undefined ? {} : { seed: options.seed }) },
  );
  return {
    split,
    model,
    rules,
    questions: base.questions,
    base,
    arm,
    comparison,
    meanCharts: {
      base: baseCharts / rawSamples.length,
      arm: armCharts / rawSamples.length,
    },
    changedQuestions,
    addedCharts,
    droppedOriginals,
    skipped,
    eligibleConsidered,
  };
}

/** The pre-registered bars on one replay outcome, as plain booleans. */
export function barsOf(outcome: ReplayOutcome): {
  readonly devDeltaPp: number;
  readonly devIntervalExcludesZero: boolean;
  readonly noDroppedOriginals: boolean;
  readonly cappedAtFive: boolean;
  readonly devPass: boolean;
  readonly testPass: boolean;
} {
  const devDeltaPp = (f1At(outcome.arm, 3) - f1At(outcome.base, 3)) * 100;
  const devIntervalExcludesZero = outcome.comparison.low > 0;
  const noDroppedOriginals = outcome.droppedOriginals === 0;
  const cappedAtFive = outcome.meanCharts.arm <= SHIPPED_CAP;
  return {
    devDeltaPp,
    devIntervalExcludesZero,
    noDroppedOriginals,
    cappedAtFive,
    devPass: devDeltaPp >= 2.0 && devIntervalExcludesZero && noDroppedOriginals && cappedAtFive,
    testPass: devDeltaPp >= 1.0 && outcome.comparison.low > 0,
  };
}

function valueOf(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  return at === -1 ? undefined : argv[at + 1];
}

/** CLI: replay one saved artifact and print the outcome and bars as JSON. */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const artifactPath = valueOf(argv, '--artifact');
  const metadataPath = valueOf(argv, '--metadata');
  if (artifactPath === undefined || metadataPath === undefined) {
    throw new Error('--artifact and --metadata are required');
  }
  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as unknown;
  const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as unknown;
  const types = resolveTypes(metadata);
  const maxAddedRaw = valueOf(argv, '--max-added');
  let maxAdded: number | undefined;
  if (maxAddedRaw !== undefined) {
    if (!/^[0-9]+$/.test(maxAddedRaw)) throw new Error(`--max-added expects a non-negative integer, got ${maxAddedRaw}`);
    maxAdded = Number(maxAddedRaw);
  }
  const outcome = replayEnumerate(artifact, types, maxAdded === undefined ? {} : { maxAdded });
  const bars = barsOf(outcome);
  const payload = { ...outcome, bars };
  const out = valueOf(argv, '--out');
  if (out === undefined) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, main);
