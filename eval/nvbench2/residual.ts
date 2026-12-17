/**
 * The zero-call residual after the shipped chart constraint, and the next candidate pricing.
 *
 * Round 391 confirmed `count-group-color` on the four frozen nvBench 2.0 artifacts and shipped it
 * on the arm's fresh and cached paths: chat dev 28.20 -> 31.96, reasoner dev 32.23 -> 34.92, chat
 * test 30.51 -> 33.02, reasoner test 30.51 -> 32.72. The failure population moved, so the next
 * mechanism has to be priced on the *post-constraint* predictions rather than on the round-390
 * baseline.
 *
 * This tool reads the four frozen artifacts and does two things without a model call:
 *
 * - it applies the shipped constraint list to every draft and buckets the remaining failed
 *   questions by the first structural face that separates the closest prediction from the closest
 *   gold (`mark`, `channel`, `field`, `aggregate`, `encoding-option`, `filter`, `other`,
 *   `unparseable`). The census is a description of the residual, not a rewrite;
 * - it prices three new gold-free closed-form candidates (an arc sort direction the question
 *   names, a count colour channel on a rect heat map without one, and a ten-bin axis when the
 *   question asks for ranges) plus their combination, using the same paired bootstrap and shape /
 *   renderability bar as `bench:nvbench2:constraints`.
 *
 * A candidate is proposed only when it is the unique candidate that clears the pre-registered bar
 * on both dev artifacts with a separated paired interval while not regressing on either test
 * artifact and keeping the chart shape unchanged. Zero or several leave the round at `no-new-arm`.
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
import { compare } from './compare.js';
import type { Comparison } from './compare.js';
import { DEV_BAR_PP, SCORED_K, draftShapeOf } from './constraints.js';
import type { Candidate } from './constraints.js';
import { isRecord, perQuestionOf, preprocess, readingOf } from './judge.js';
import type { Case, Chart, FieldTypes, Reading } from './judge.js';

/** The structural faces a residual question is bucketed by, in priority order. */
export const RESIDUAL_BUCKETS = [
  'mark',
  'channel',
  'field',
  'aggregate',
  'encoding-option',
  'filter',
  'other',
  'unparseable',
] as const;

export type ResidualBucket = (typeof RESIDUAL_BUCKETS)[number];

/** The ids of the candidates this tool prices; none are shipped without clearing the bar. */
export const RESIDUAL_CANDIDATE_IDS = ['arc-sort', 'rect-count-color', 'bin-ranges', 'residual-combined'] as const;

export type ResidualCandidateId = (typeof RESIDUAL_CANDIDATE_IDS)[number];

function lowerQuestion(question: string): string {
  return question.toLowerCase();
}

function encodingOf(chart: Chart): Record<string, unknown> | undefined {
  return isRecord(chart.encoding) ? chart.encoding : undefined;
}

/**
 * Add the sort the question names to an arc chart's colour channel.
 *
 * The corpus writes an ordered pie chart as `color: { field, sort: 'theta' }` (lowest to highest)
 * or `sort: '-theta'` (highest to lowest). The rewrite only fires when the chart is an arc with a
 * coloured field, has no sort yet, and the question names the order explicitly.
 */
export function arcSort(chart: DraftChart, question: string): DraftChart | undefined {
  if (chart['mark'] !== 'arc') return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const color = encoding['color'];
  if (!isRecord(color) || typeof color['field'] !== 'string' || color['sort'] !== undefined) return undefined;
  const text = lowerQuestion(question);
  if (!/\bsort(ed|ing)?\b|\border(ed)?\b/.test(text)) return undefined;
  let sort: string | undefined;
  if (/\b(?:highest|largest|greatest|most) to (?:lowest|smallest|least)\b|\bdescending\b|\bdecreasing\b|\bfrom high to low\b|\bfrom largest to smallest\b/.test(text)) {
    sort = '-theta';
  } else if (/\b(?:lowest|smallest|least) to (?:highest|largest|greatest)\b|\bascending\b|\bincreasing\b|\bfrom low to high\b|\bfrom smallest to largest\b/.test(text)) {
    sort = 'theta';
  }
  if (sort === undefined) return undefined;
  return { ...chart, encoding: { ...encoding, color: { ...color, sort } } };
}

/** Add the count colour channel to a rect heat map that projects an x and a y field without one. */
export function rectCountColor(chart: DraftChart): DraftChart | undefined {
  if (chart['mark'] !== 'rect') return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined || encoding['color'] !== undefined) return undefined;
  const x = encoding['x'];
  const y = encoding['y'];
  if (!isRecord(x) || typeof x['field'] !== 'string' || !isRecord(y) || typeof y['field'] !== 'string') return undefined;
  return { ...chart, encoding: { ...encoding, color: { aggregate: 'count' } } };
}

/** Bin an unaggregated quantitative x axis when the question asks for ranges, bins or a histogram. */
export function binRanges(chart: DraftChart, question: string, types: DraftFieldTypes): DraftChart | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const x = encoding['x'];
  if (!isRecord(x) || typeof x['field'] !== 'string' || x['bin'] !== undefined) return undefined;
  if (types[x['field'].toLowerCase()] !== 'quantitative') return undefined;
  if (!/\branges?\b|\bbinned\b|\bbin(?:s|ned)?\b|\bhistogram\b/.test(lowerQuestion(question))) return undefined;
  return { ...chart, encoding: { ...encoding, x: { ...x, bin: { maxbins: 10 } } } };
}

function applyAll(chart: DraftChart, question: string, types: DraftFieldTypes): DraftChart | undefined {
  let current = chart;
  let changed = false;
  const sorted = arcSort(current, question);
  if (sorted !== undefined) {
    current = sorted;
    changed = true;
  }
  const coloured = rectCountColor(current);
  if (coloured !== undefined) {
    current = coloured;
    changed = true;
  }
  const binned = binRanges(current, question, types);
  if (binned !== undefined) {
    current = binned;
    changed = true;
  }
  return changed ? current : undefined;
}

function candidateOf(
  id: ResidualCandidateId,
  mechanism: string,
  apply: Candidate['apply'],
): Candidate {
  return { id, mechanism, apply, rewrite: apply };
}

/** The gold-free candidates this round prices, in a fixed order. */
export const RESIDUAL_CANDIDATES: readonly Candidate[] = [
  candidateOf('arc-sort', 'Add the sort direction the question names to an arc colour channel.', (chart, question) => arcSort(chart, question)),
  candidateOf('rect-count-color', 'Add a count colour channel to a rect heat map that has x and y fields but no colour.', (chart) => rectCountColor(chart)),
  candidateOf('bin-ranges', 'Bin an unaggregated quantitative x axis when the question asks for ranges or bins.', binRanges),
  candidateOf('residual-combined', 'Apply arc-sort, rect-count-color and bin-ranges in that order.', applyAll),
];

/** The faces that separate a prediction from a gold chart after both are normalised. */
export function facesOf(prediction: Chart, gold: Chart): readonly ResidualBucket[] {
  const faces = new Set<ResidualBucket>();
  if (prediction.mark !== gold.mark) faces.add('mark');
  const predictionEncoding = isRecord(prediction.encoding) ? prediction.encoding : {};
  const goldEncoding = isRecord(gold.encoding) ? gold.encoding : {};
  const channels = new Set([...Object.keys(predictionEncoding), ...Object.keys(goldEncoding)]);
  for (const channel of channels) {
    const left = predictionEncoding[channel];
    const right = goldEncoding[channel];
    if (!isRecord(left) || !isRecord(right)) {
      faces.add('channel');
      continue;
    }
    if (left.field !== right.field) faces.add('field');
    if (left.aggregate !== right.aggregate) faces.add('aggregate');
    for (const prop of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (prop === 'field' || prop === 'aggregate') continue;
      if (JSON.stringify(left[prop]) !== JSON.stringify(right[prop])) faces.add('encoding-option');
    }
  }
  if (JSON.stringify(prediction.transform ?? []) !== JSON.stringify(gold.transform ?? [])) faces.add('filter');
  for (const key of new Set([...Object.keys(prediction), ...Object.keys(gold)])) {
    if (key === 'mark' || key === 'encoding' || key === 'transform') continue;
    if (JSON.stringify(prediction[key]) !== JSON.stringify(gold[key])) faces.add('other');
  }
  return RESIDUAL_BUCKETS.filter((bucket) => faces.has(bucket));
}

export interface ResidualCensus {
  readonly questions: number;
  readonly failed: number;
  readonly baseF1At3: number;
  readonly buckets: Readonly<Record<ResidualBucket, number>>;
}

function zeroBuckets(): Record<ResidualBucket, number> {
  const counts = {} as Record<ResidualBucket, number>;
  for (const bucket of RESIDUAL_BUCKETS) counts[bucket] = 0;
  return counts;
}

interface ArtifactSample {
  readonly csv?: unknown;
  readonly question?: unknown;
  readonly predictions?: unknown;
  readonly golds?: unknown;
}

function samplesOf(artifact: { readonly samples?: unknown }): readonly ArtifactSample[] {
  if (!Array.isArray(artifact.samples)) throw new Error('the artifact carries no samples list');
  return artifact.samples as readonly ArtifactSample[];
}

function shippedOf(sample: ArtifactSample, question: string, types: FieldTypes): unknown[] {
  const predictions = Array.isArray(sample.predictions) ? sample.predictions : [];
  return predictions.map((prediction) => {
    if (!isRecord(prediction)) return prediction;
    return applyChartConstraints(prediction as DraftChart, question, types as DraftFieldTypes, SHIPPED_CHART_CONSTRAINTS).chart;
  });
}

/** Bucket every question that still fails after the shipped constraint is applied. */
export function residualCensus(
  artifact: { readonly samples?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
): ResidualCensus {
  const buckets = zeroBuckets();
  let failed = 0;
  const cases: Case[] = [];
  const counted: { readonly predictions: readonly unknown[]; readonly golds: readonly unknown[]; readonly types: FieldTypes }[] = [];
  for (const sample of samplesOf(artifact)) {
    const map = types[String(sample.csv)] ?? {};
    const question = String(sample.question ?? '');
    const golds = Array.isArray(sample.golds) ? sample.golds : [];
    if (golds.length === 0) continue;
    const predictions = shippedOf(sample, question, map);
    cases.push({ predictions, golds, types: map });
    counted.push({ predictions, golds, types: map });
  }
  const reading = readingOf(cases, [SCORED_K]);
  const hits = perQuestionOf(cases, [SCORED_K]).hit[String(SCORED_K)] as readonly number[];
  for (const [index, item] of counted.entries()) {
    if (hits[index] === 1) continue;
    failed += 1;
    const predictions = preprocess(item.predictions.slice(0, SCORED_K), item.types);
    const golds = preprocess(item.golds, item.types);
    const prediction = predictions.find((one) => one !== null);
    const usableGolds = golds.filter((one): one is Chart => one !== null);
    if (prediction === undefined || usableGolds.length === 0) {
      buckets.unparseable += 1;
      continue;
    }
    let best = facesOf(prediction, usableGolds[0] as Chart);
    for (const gold of usableGolds) {
      const faces = facesOf(prediction, gold);
      if (faces.length < best.length) best = faces;
    }
    const bucket = best[0] as ResidualBucket;
    buckets[bucket] += 1;
  }
  return { questions: reading.questions, failed, baseF1At3: reading.f1[SCORED_K] as number, buckets };
}

export interface ResidualSurvey {
  readonly candidate: string;
  readonly mechanism: string;
  readonly label: string;
  readonly split: string;
  readonly questions: number;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  readonly base: Reading;
  readonly arm: Reading;
  readonly deltaPp: number;
  readonly comparison: Comparison;
  readonly shape: { readonly base: ReturnType<typeof draftShapeOf>; readonly arm: ReturnType<typeof draftShapeOf>; readonly noRegression: boolean };
  readonly clearsBar: boolean;
}

/** Price one candidate on top of the shipped constraints in one frozen artifact. */
export function priceOnResidual(
  candidate: Candidate,
  artifact: { readonly samples?: unknown; readonly split?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
  label: string,
): ResidualSurvey {
  const samples = samplesOf(artifact);
  let changed = 0;
  const baseCases: Case[] = [];
  const armCases: Case[] = [];
  const baseAnswers: unknown[][] = [];
  const armAnswers: unknown[][] = [];
  for (const sample of samples) {
    const map = types[String(sample.csv)] ?? {};
    const question = String(sample.question ?? '');
    const golds = Array.isArray(sample.golds) ? sample.golds : [];
    const predictions = shippedOf(sample, question, map);
    const arm = predictions.map((prediction) => {
      if (!isRecord(prediction)) return prediction;
      const next = candidate.rewrite(prediction as Chart, question, map);
      if (next === undefined) return prediction;
      changed += 1;
      return next;
    });
    baseAnswers.push([...predictions]);
    armAnswers.push([...arm]);
    baseCases.push({ predictions, golds, types: map });
    armCases.push({ predictions: arm, golds, types: map });
  }
  const base = readingOf(baseCases, [SCORED_K]);
  const arm = readingOf(armCases, [SCORED_K]);
  const baseVector = perQuestionOf(baseCases, [SCORED_K]).f1[String(SCORED_K)] as readonly number[];
  const armVector = perQuestionOf(armCases, [SCORED_K]).f1[String(SCORED_K)] as readonly number[];
  let wins = 0;
  let losses = 0;
  for (let index = 0; index < baseVector.length; index += 1) {
    const before = baseVector[index] as number;
    const after = armVector[index] as number;
    if (after > before + 1e-12) wins += 1;
    else if (after < before - 1e-12) losses += 1;
  }
  const comparison = compare(baseVector, armVector, { k: SCORED_K, resamples: 10_000 });
  const base3 = base.f1[SCORED_K] as number;
  const arm3 = arm.f1[SCORED_K] as number;
  const deltaPp = (arm3 - base3) * 100;
  const baseShape = draftShapeOf(baseAnswers);
  const armShape = draftShapeOf(armAnswers);
  const noRegression = armShape.charts === baseShape.charts
    && armShape.malformed <= baseShape.malformed
    && armShape.duplicateFields <= baseShape.duplicateFields;
  return {
    candidate: candidate.id,
    mechanism: candidate.mechanism,
    label,
    split: String(artifact.split ?? ''),
    questions: samples.length,
    changed,
    wins,
    losses,
    base,
    arm,
    deltaPp,
    comparison,
    shape: { base: baseShape, arm: armShape, noRegression },
    clearsBar: deltaPp >= DEV_BAR_PP && comparison.separated,
  };
}

export interface ResidualReview {
  readonly artifact: string;
  readonly label: string;
  readonly split: string;
  readonly model: string;
  readonly census: ResidualCensus;
  readonly candidates: readonly ResidualSurvey[];
}

/** Run the census and candidate pricing over one frozen artifact. */
export function reviewArtifact(
  artifactPath: string,
  metadata: unknown,
  label: string,
): ResidualReview {
  const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
    readonly split?: unknown;
    readonly model?: unknown;
    readonly samples?: unknown;
  };
  const types = resolveTypes(metadata);
  return {
    artifact: artifactPath,
    label,
    split: String(raw.split ?? ''),
    model: String(raw.model ?? ''),
    census: residualCensus(raw, types),
    candidates: RESIDUAL_CANDIDATES.map((candidate) => priceOnResidual(candidate, raw, types, label)),
  };
}

export interface ResidualVerdict {
  readonly action: 'preregister' | 'no-new-arm';
  readonly candidate: string | null;
  readonly reason: string;
}

/**
 * Decide across the four frozen arms whether one candidate clears the pre-registered bar.
 *
 * Dev arms must each reach +2.0pp with a separated paired interval; test arms must not regress
 * (delta >= 0); every arm must keep the chart shape unchanged. One candidate passing is a
 * pre-registration; zero or several leave the round at `no-new-arm`.
 */
export function residualVerdictOf(reviews: readonly ResidualReview[]): ResidualVerdict {
  const dev = reviews.filter((review) => review.split === 'dev');
  const test = reviews.filter((review) => review.split === 'test');
  if (dev.length === 0 || test.length === 0) {
    return { action: 'no-new-arm', candidate: null, reason: 'the review needs at least one dev and one test artifact; zero candidates are pre-registered' };
  }
  const passing: string[] = [];
  for (const id of RESIDUAL_CANDIDATE_IDS) {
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
  return {
    action: 'no-new-arm',
    candidate: null,
    reason: 'No candidate clears the dev +2.0pp separated bar without a test regression and a shape change; no arm is pre-registered.',
  };
}

export interface ResidualArgs {
  readonly labels: readonly string[];
  readonly artifacts: readonly string[];
  readonly metadata: string;
  readonly out: string;
}

/** Parse `--artifact label=path` pairs, `--metadata` and `--out`. */
export function parseArgs(argv: readonly string[]): ResidualArgs {
  const labels: string[] = [];
  const artifacts: string[] = [];
  let metadata: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--metadata', '--out'].includes(flag)) {
      throw new Error(`nvbench2-residual: bad argument '${String(flag)}' (usage: --artifact <label=path> ... --metadata <path> --out <path>)`);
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
  if (labels.length === 0) throw new Error('nvbench2-residual: at least one --artifact label=path is required');
  if (metadata === undefined) throw new Error('nvbench2-residual: --metadata <path> is required');
  if (out === undefined) throw new Error('nvbench2-residual: --out <path> is required');
  return { labels, artifacts, metadata, out };
}

function lineOf(review: ResidualReview): string {
  const buckets = RESIDUAL_BUCKETS
    .filter((bucket) => review.census.buckets[bucket] > 0)
    .map((bucket) => `${bucket} ${String(review.census.buckets[bucket])}`);
  return `residual ${review.label}: ${String(review.census.failed)} of ${String(review.census.questions)} failed `
    + `(F1@3 ${(review.census.baseF1At3 * 100).toFixed(2)}%); ${buckets.join(', ') || 'none'}`;
}

function candidateLine(label: string, one: ResidualSurvey): string {
  return `${label}/${one.candidate}: changed ${String(one.changed)}, q+ ${String(one.wins)}, q- ${String(one.losses)}, `
    + `delta ${one.deltaPp.toFixed(2)}pp [${(one.comparison.low * 100).toFixed(2)}, ${(one.comparison.high * 100).toFixed(2)}], `
    + `clears ${String(one.clearsBar)}`;
}

/** Run the review and write the JSON artifact. */
export function main(argv: readonly string[] = process.argv.slice(2), log: (line: string) => void = (line) => { console.log(line); }): number {
  const args = parseArgs(argv);
  const metadata = JSON.parse(readFileSync(args.metadata, 'utf8')) as unknown;
  const reviews = args.labels.map((label, index) => reviewArtifact(args.artifacts[index] as string, metadata, label));
  const verdict = residualVerdictOf(reviews);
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
