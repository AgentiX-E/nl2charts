/**
 * The zero-call decidability test for the three remaining Text2Viz residual buckets.
 *
 * Rounds 392-394 diagnosed and priced `mark`, `channel`, `field` and `filter` and found no
 * gold-free closed-form rule that clears the dev bar. The only buckets left in the post-constraint
 * residual are `aggregate` (6-11 failures per arm), `encoding-option` (7-13) and `unparseable`
 * (1-97). Before any paid arm is proposed, this tool asks what a rule that reads only the question,
 * the table's schema and the predicted chart can decide on those three faces.
 *
 * It does two things without a model call:
 *
 * - it buckets the residual, records every encoding option that differs (`sort`, `bin`,
 *   `timeUnit`, ...) and every aggregate transition (`sum -> none`, `sum -> count`, ...), and
 *   separates `unparseable` into empty predictions and unusable golds together with the artifact's
 *   own call-failure counters. It also prints each bucket's ceiling in percentage points: fixing
 *   every question in a bucket can move F1@3 by at most that bucket's share of the split;
 * - it prices four new gold-free closed-form candidates on top of the shipped constraints with the
 *   same paired bootstrap and chart-shape checks the other Text2Viz surveys use: sorting a
 *   categorical axis in the direction the question names, binning any unaggregated quantitative
 *   axis when the question asks for ranges, setting `timeUnit: 'year'` on a year or date-named
 *   axis, and dropping a `sum` aggregate when the question asks for no aggregate.
 *
 * Only a unique candidate that clears the dev +2.0pp separated bar while not regressing either
 * test arm and keeping the chart shape is pre-registered; zero or several leave the round at
 * `no-new-arm`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  applyChartConstraints,
  SHIPPED_CHART_CONSTRAINTS,
  type DraftChart,
  type DraftFieldTypes,
} from '@agentix-e/nl2charts-chart';
import { runIfEntry } from '../entry.js';
import { resolveTypes } from './check.js';
import { DEV_BAR_PP, SCORED_K } from './constraints.js';
import type { Candidate } from './constraints.js';
import { isRecord, perQuestionOf, preprocess, readingOf } from './judge.js';
import type { Case, Chart, FieldTypes } from './judge.js';
import { facesOf, priceOnResidual } from './residual.js';
import type { ResidualSurvey } from './residual.js';

/** The three residual buckets this tool reads; every other bucket was surveyed in rounds 392-394. */
export const TAIL_BUCKETS = ['aggregate', 'encoding-option', 'unparseable'] as const;

export type TailBucket = (typeof TAIL_BUCKETS)[number];

/** The candidate ids this tool prices; none are shipped without clearing the bar. */
export const TAIL_CANDIDATE_IDS = [
  'axis-sort-from-question',
  'bin-any-channel',
  'date-name-time-unit-year',
  'drop-unaasked-sum',
] as const;

export type TailCandidateId = (typeof TAIL_CANDIDATE_IDS)[number];

/** The kinds an encoding-option difference is grouped into, in print order. */
export const OPTION_KINDS = ['sort', 'bin', 'timeUnit', 'other'] as const;

export type OptionKind = (typeof OPTION_KINDS)[number];

const ASCENDING = /\b(?:lowest|smallest|least) to (?:highest|largest|greatest)\b|\bascending\b|\bincreasing\b|\bfrom low(?:est)? to high(?:est)?\b|\bfrom (?:smallest|least) to (?:largest|greatest)\b/;
const DESCENDING = /\b(?:highest|largest|greatest|most) to (?:lowest|smallest|least)\b|\bdescending\b|\bdecreasing\b|\bfrom high(?:est)? to low(?:est)?\b|\bfrom (?:largest|greatest) to (?:smallest|least)\b/;
const ORDERING = /\bsort(?:ed|ing)?\b|\border(?:ed|ing)?\b|\borgani[sz]ed\b|\barranged\b/;
const RANGES = /\branges?\b|\bbinned\b|\bbin(?:s|ned)?\b|\bhistogram\b/;
const AGGREGATE_REQUEST = /\b(?:total|sum|average|mean|count|number of|how many|max|maximum|min|minimum|highest|lowest|most|least|distribution|percentage|share|ratio|proportion|combined|aggregate|per\b)\b/;

function encodingOf(chart: Chart): Record<string, unknown> | undefined {
  return isRecord(chart.encoding) ? chart.encoding : undefined;
}

/** Sort a categorical axis in the direction the question names; the axis must have no aggregate. */
export function axisSortFromQuestion(chart: DraftChart, question: string): DraftChart | undefined {
  const text = question.toLowerCase();
  if (!ORDERING.test(text)) return undefined;
  const direction = DESCENDING.test(text) ? '-y' : ASCENDING.test(text) ? 'y' : undefined;
  if (direction === undefined) return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  for (const channel of ['x', 'y'] as const) {
    const value = encoding[channel];
    if (!isRecord(value) || typeof value['field'] !== 'string' || value['sort'] !== undefined) continue;
    if (value['aggregate'] !== undefined) continue;
    return { ...chart, encoding: { ...encoding, [channel]: { ...value, sort: direction } } };
  }
  return undefined;
}

/** Bin the first unaggregated quantitative axis when the question asks for ranges or bins. */
export function binAnyChannel(chart: DraftChart, question: string): DraftChart | undefined {
  if (!RANGES.test(question.toLowerCase())) return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  for (const channel of ['x', 'y'] as const) {
    const value = encoding[channel];
    if (!isRecord(value) || typeof value['field'] !== 'string' || value['bin'] !== undefined) continue;
    if (value['aggregate'] !== undefined) continue;
    return { ...chart, encoding: { ...encoding, [channel]: { ...value, bin: { maxbins: 10 } } } };
  }
  return undefined;
}

/** Set `timeUnit: 'year'` on a year or date-named axis that has no time unit yet. */
export function dateNameTimeUnitYear(chart: DraftChart): DraftChart | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  for (const channel of ['x', 'y'] as const) {
    const value = encoding[channel];
    if (!isRecord(value) || typeof value['field'] !== 'string' || value['timeUnit'] !== undefined) continue;
    const field = value['field'].toLowerCase();
    if (field === 'year' || field.endsWith('date') || field.endsWith('_year')) {
      return { ...chart, encoding: { ...encoding, [channel]: { ...value, timeUnit: 'year' } } };
    }
  }
  return undefined;
}

/** Drop a `sum` aggregate on y or theta when the question asks for no aggregate at all. */
export function dropUnaaskedSum(chart: DraftChart, question: string): DraftChart | undefined {
  if (AGGREGATE_REQUEST.test(question.toLowerCase())) return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  for (const channel of ['y', 'theta'] as const) {
    const value = encoding[channel];
    if (!isRecord(value) || value['aggregate'] !== 'sum') continue;
    const rest = { ...value };
    delete rest['aggregate'];
    return { ...chart, encoding: { ...encoding, [channel]: rest } };
  }
  return undefined;
}

function candidateOf(id: TailCandidateId, mechanism: string, apply: Candidate['apply']): Candidate {
  return { id, mechanism, apply, rewrite: apply };
}

/** The four gold-free candidates this round prices, in a fixed order. */
export const TAIL_CANDIDATES: readonly Candidate[] = [
  candidateOf(
    'axis-sort-from-question',
    'Sort a categorical axis by the quantitative measure in the direction the question names.',
    (chart, question) => axisSortFromQuestion(chart, question),
  ),
  candidateOf(
    'bin-any-channel',
    'Bin any unaggregated quantitative axis when the question asks for ranges or bins.',
    (chart, question) => binAnyChannel(chart, question),
  ),
  candidateOf(
    'date-name-time-unit-year',
    'Set timeUnit year on a year or date-named axis that has no time unit.',
    (chart) => dateNameTimeUnitYear(chart),
  ),
  candidateOf(
    'drop-unaasked-sum',
    'Drop a sum aggregate when the question asks for no aggregate.',
    (chart, question) => dropUnaaskedSum(chart, question),
  ),
];

function optionKindOf(key: string): OptionKind {
  if (key === 'sort' || key === 'bin' || key === 'timeUnit') return key;
  return 'other';
}

function bump(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

export interface TailCensus {
  readonly questions: number;
  readonly failed: number;
  readonly baseF1At3: number;
  readonly buckets: Readonly<Record<TailBucket, number>>;
  readonly ceilingsPp: Readonly<Record<TailBucket, number>>;
  readonly encodingDiagnostics: {
    readonly total: number;
    readonly kinds: Readonly<Record<OptionKind, number>>;
    readonly optionKeys: Readonly<Record<string, number>>;
  };
  readonly aggregateDiagnostics: {
    readonly total: number;
    readonly transitions: Readonly<Record<string, number>>;
  };
  readonly unparseableDiagnostics: {
    readonly total: number;
    readonly noPrediction: number;
    readonly noUsableGold: number;
    readonly failedCalls: number;
    readonly truncatedCalls: number;
  };
}

interface SeenSample {
  readonly csv: unknown;
  readonly question?: unknown;
  readonly predictions?: unknown;
  readonly golds?: unknown;
}

function samplesOf(artifact: { readonly samples?: unknown }): readonly SeenSample[] {
  if (!Array.isArray(artifact.samples)) throw new Error('the artifact carries no samples list');
  return artifact.samples as readonly SeenSample[];
}

function shippedOf(sample: SeenSample, question: string, types: FieldTypes): unknown[] {
  const predictions = Array.isArray(sample.predictions) ? sample.predictions : [];
  return predictions.map((prediction) => {
    if (!isRecord(prediction)) return prediction;
    return applyChartConstraints(prediction as DraftChart, question, types as DraftFieldTypes, SHIPPED_CHART_CONSTRAINTS).chart;
  });
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Bucket and diagnose the aggregate, encoding-option and unparseable part of the residual. */
export function tailResidualCensus(
  artifact: { readonly samples?: unknown; readonly failed?: unknown; readonly truncated?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
): TailCensus {
  const buckets: Record<TailBucket, number> = { aggregate: 0, 'encoding-option': 0, unparseable: 0 };
  const kinds: Record<OptionKind, number> = { sort: 0, bin: 0, timeUnit: 0, other: 0 };
  const optionKeys: Record<string, number> = {};
  const transitions: Record<string, number> = {};
  let noPrediction = 0;
  let noUsableGold = 0;
  const entries: {
    readonly question: string;
    readonly types: FieldTypes;
    readonly predictions: readonly unknown[];
    readonly golds: readonly unknown[];
  }[] = [];
  for (const sample of samplesOf(artifact)) {
    const map = types[String(sample.csv)] ?? {};
    const question = String(sample.question ?? '');
    const golds = Array.isArray(sample.golds) ? sample.golds : [];
    if (golds.length === 0) continue;
    entries.push({ question, types: map, predictions: shippedOf(sample, question, map), golds });
  }
  const cases: Case[] = entries.map((entry) => ({ predictions: entry.predictions, golds: entry.golds, types: entry.types }));
  const reading = readingOf(cases, [SCORED_K]);
  const hits = perQuestionOf(cases, [SCORED_K]).hit[String(SCORED_K)] as readonly number[];
  let failed = 0;
  for (const [index, entry] of entries.entries()) {
    if (hits[index] === 1) continue;
    failed += 1;
    const predictions = preprocess(entry.predictions.slice(0, SCORED_K), entry.types);
    const golds = preprocess(entry.golds, entry.types);
    const prediction = predictions.find((one) => one !== null);
    const usableGolds = golds.filter((one): one is Chart => one !== null);
    if (prediction === undefined || usableGolds.length === 0) {
      buckets.unparseable += 1;
      if (prediction === undefined) noPrediction += 1;
      else noUsableGold += 1;
      continue;
    }
    let best = facesOf(prediction, usableGolds[0] as Chart);
    let bestGold = usableGolds[0] as Chart;
    for (const gold of usableGolds) {
      const faces = facesOf(prediction, gold);
      if (faces.length < best.length) {
        best = faces;
        bestGold = gold;
      }
    }
    const bucket = best[0];
    if (bucket === 'encoding-option') {
      buckets['encoding-option'] += 1;
      const predictionEncoding = prediction.encoding as Record<string, unknown>;
      const goldEncoding = bestGold.encoding as Record<string, unknown>;
      const channels = new Set([...Object.keys(predictionEncoding), ...Object.keys(goldEncoding)]);
      for (const channel of channels) {
        const left = predictionEncoding[channel] as Record<string, unknown>;
        const right = goldEncoding[channel] as Record<string, unknown>;
        for (const prop of new Set([...Object.keys(left), ...Object.keys(right)])) {
          if (prop === 'field' || prop === 'aggregate') continue;
          if (JSON.stringify(left[prop]) === JSON.stringify(right[prop])) continue;
          bump(optionKeys, prop);
          kinds[optionKindOf(prop)] += 1;
        }
      }
    } else if (bucket === 'aggregate') {
      buckets.aggregate += 1;
      const predictionEncoding = prediction.encoding as Record<string, unknown>;
      const goldEncoding = bestGold.encoding as Record<string, unknown>;
      const channels = new Set([...Object.keys(predictionEncoding), ...Object.keys(goldEncoding)]);
      for (const channel of channels) {
        const left = predictionEncoding[channel] as Record<string, unknown>;
        const right = goldEncoding[channel] as Record<string, unknown>;
        if (JSON.stringify(left['aggregate']) === JSON.stringify(right['aggregate'])) continue;
        bump(transitions, `${channel}: ${JSON.stringify(left['aggregate'])} -> ${JSON.stringify(right['aggregate'])}`);
      }
    }
  }
  const ceilingsPp = {} as Record<TailBucket, number>;
  for (const bucket of TAIL_BUCKETS) {
    ceilingsPp[bucket] = reading.questions === 0 ? 0 : (buckets[bucket] / reading.questions) * 100;
  }
  return {
    questions: reading.questions,
    failed,
    baseF1At3: reading.f1[SCORED_K] as number,
    buckets,
    ceilingsPp,
    encodingDiagnostics: {
      total: buckets['encoding-option'],
      kinds,
      optionKeys,
    },
    aggregateDiagnostics: {
      total: buckets.aggregate,
      transitions,
    },
    unparseableDiagnostics: {
      total: buckets.unparseable,
      noPrediction,
      noUsableGold,
      failedCalls: countOf(artifact.failed),
      truncatedCalls: countOf(artifact.truncated),
    },
  };
}

export interface TailReview {
  readonly artifact: string;
  readonly label: string;
  readonly split: string;
  readonly model: string;
  readonly census: TailCensus;
  readonly candidates: readonly ResidualSurvey[];
}

/** Run the census and candidate pricing over one frozen artifact. */
export function reviewTailResidual(
  artifactPath: string,
  metadata: unknown,
  label: string,
): TailReview {
  const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
    readonly split?: unknown;
    readonly model?: unknown;
    readonly samples?: unknown;
    readonly failed?: unknown;
    readonly truncated?: unknown;
  };
  const types = resolveTypes(metadata);
  return {
    artifact: artifactPath,
    label,
    split: String(raw.split ?? ''),
    model: String(raw.model ?? ''),
    census: tailResidualCensus(raw, types),
    candidates: TAIL_CANDIDATES.map((candidate) => priceOnResidual(candidate, raw, types, label)),
  };
}

export interface TailVerdict {
  readonly action: 'preregister' | 'no-new-arm';
  readonly candidate: string | null;
  readonly reason: string;
}

/** Decide across the four frozen arms whether one candidate clears the pre-registered bar. */
export function tailResidualVerdictOf(reviews: readonly TailReview[]): TailVerdict {
  const dev = reviews.filter((review) => review.split === 'dev');
  const test = reviews.filter((review) => review.split === 'test');
  if (dev.length === 0 || test.length === 0) {
    return { action: 'no-new-arm', candidate: null, reason: 'the review needs at least one dev and one test artifact; zero candidates are pre-registered' };
  }
  const passing: string[] = [];
  for (const id of TAIL_CANDIDATE_IDS) {
    const surveys = reviews.flatMap((review) => review.candidates.filter((one) => one.candidate === id).map((one) => ({ review, one })));
    if (surveys.length !== reviews.length) continue;
    const shapesOk = surveys.every(({ one }) => one.shape.noRegression);
    const devOk = dev.every((review) => {
      const one = review.candidates.find((item) => item.candidate === id);
      return one !== undefined && one.clearsBar;
    });
    const testOk = test.every((review) => {
      const one = review.candidates.find((item) => item.candidate === id);
      return one !== undefined && one.deltaPp >= 0;
    });
    if (shapesOk && devOk && testOk) passing.push(id);
  }
  if (passing.length === 1) {
    const chosen = passing[0] as string;
    return {
      action: 'preregister',
      candidate: chosen,
      reason: `Only ${chosen} clears the dev +2.0pp separated bar, does not regress either test arm and keeps the chart shape.`,
    };
  }
  if (passing.length > 1) {
    return {
      action: 'no-new-arm',
      candidate: null,
      reason: `More than one candidate clears the bar (${passing.join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  const ceilingsBelowBar = dev.every((review) => TAIL_BUCKETS.every((bucket) => review.census.ceilingsPp[bucket] < DEV_BAR_PP));
  return {
    action: 'no-new-arm',
    candidate: null,
    reason: ceilingsBelowBar
      ? 'No candidate clears the dev +2.0pp separated bar without a test regression and a shape change; every tail bucket ceiling is below the bar on dev, so no arm is pre-registered.'
      : 'No candidate clears the dev +2.0pp separated bar without a test regression and a shape change; no arm is pre-registered.',
  };
}

export interface TailArgs {
  readonly labels: readonly string[];
  readonly artifacts: readonly string[];
  readonly metadata: string;
  readonly out: string;
}

/** Parse `--artifact label=path` pairs, `--metadata` and `--out`. */
export function parseArgs(argv: readonly string[]): TailArgs {
  const labels: string[] = [];
  const artifacts: string[] = [];
  let metadata: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--metadata', '--out'].includes(flag)) {
      throw new Error(`nvbench2-tail-residual: bad argument '${String(flag)}' (usage: --artifact <label=path> ... --metadata <path> --out <path>)`);
    }
    if (flag === '--metadata') metadata = value;
    else if (flag === '--out') out = value;
    else {
      const at = value.indexOf('=');
      if (at <= 0 || at === value.length - 1) throw new Error(`--artifact must be label=path; got '${value}'`);
      labels.push(value.slice(0, at));
      artifacts.push(value.slice(at + 1));
    }
  }
  if (labels.length === 0) throw new Error('nvbench2-tail-residual: at least one --artifact label=path is required');
  if (metadata === undefined) throw new Error('nvbench2-tail-residual: --metadata <path> is required');
  if (out === undefined) throw new Error('nvbench2-tail-residual: --out <path> is required');
  return { labels, artifacts, metadata, out };
}

function lineOf(review: TailReview): string {
  const census = review.census;
  return `tail-residual ${review.label}: ${String(census.failed)} of ${String(census.questions)} failed `
    + `(F1@3 ${(census.baseF1At3 * 100).toFixed(2)}%); aggregate ${String(census.buckets.aggregate)} `
    + `(${census.ceilingsPp.aggregate.toFixed(2)}pp), encoding-option ${String(census.buckets['encoding-option'])} `
    + `(${census.ceilingsPp['encoding-option'].toFixed(2)}pp), unparseable ${String(census.buckets.unparseable)} `
    + `(${census.ceilingsPp.unparseable.toFixed(2)}pp)`;
}

function candidateLine(label: string, one: ResidualSurvey): string {
  return `${label}/${one.candidate}: changed ${String(one.changed)}, q+ ${String(one.wins)}, q- ${String(one.losses)}, `
    + `delta ${one.deltaPp.toFixed(2)}pp [${(one.comparison.low * 100).toFixed(2)}, ${(one.comparison.high * 100).toFixed(2)}], `
    + `clears ${String(one.clearsBar)}`;
}

/** Run the review and write the JSON artifact. */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = (line) => { console.log(line); },
): number {
  const args = parseArgs(argv);
  const metadata = JSON.parse(readFileSync(args.metadata, 'utf8')) as unknown;
  const reviews = args.labels.map((label, index) => reviewTailResidual(args.artifacts[index] as string, metadata, label));
  const verdict = tailResidualVerdictOf(reviews);
  const report = { arms: reviews, verdict };
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const review of reviews) {
    log(lineOf(review));
    for (const one of review.candidates) log(candidateLine(review.label, one));
  }
  log(`verdict: ${verdict.action}; candidate ${verdict.candidate ?? 'null'}; ${verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
