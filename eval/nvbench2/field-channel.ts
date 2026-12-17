/**
 * The zero-call decidability test for the two largest Text2Viz residual buckets, `field` and
 * `channel`.
 *
 * Round 392 bucketed the questions that still fail after the shipped `count-group-color`
 * constraint: `field` (101-158 failures per arm) and `channel` (69-80) dominate the residual.
 * Before any paid arm is proposed, this tool asks whether a gold-free closed-form rule can decide
 * those faces from the question, the table's schema and the predicted chart alone.
 *
 * It does two things without a model call:
 *
 * - it counts how often the mismatched gold field is literally named in the question while the
 *   predicted field is not (`goldNamedOnly`), how often both are named, and how often neither is;
 *   the lexical ceiling counts failures where a concrete rule could fill a single unmentioned
 *   channel with the single unused schema column the question names;
 * - it prices three gold-free closed-form candidates on top of the shipped constraints with the
 *   same paired bootstrap and shape checks the other Text2Viz surveys use: a count colour on any
 *   rect without one, collapsing a duplicated arc theta field, and the named-column preference.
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
import { SCORED_K } from './constraints.js';
import type { Candidate } from './constraints.js';
import { isRecord, perQuestionOf, preprocess, readingOf } from './judge.js';
import type { Case, Chart, FieldTypes } from './judge.js';
import { facesOf, priceOnResidual } from './residual.js';
import type { ResidualSurvey } from './residual.js';

/** The candidate ids this tool prices; none are shipped without clearing the bar. */
export const FIELD_CHANNEL_CANDIDATE_IDS = [
  'rect-count-color-any',
  'arc-drop-duplicate-theta',
  'named-column-preference',
] as const;

export type FieldChannelCandidateId = (typeof FIELD_CHANNEL_CANDIDATE_IDS)[number];

/** Lowercase, underscore-free words of a field name. */
export function normaliseFieldName(field: string): string {
  return field.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Whether every word of a field name appears in the question's normalised vocabulary. */
export function mentionsField(question: string, field: string): boolean {
  const phrase = normaliseFieldName(field);
  const words = phrase.match(/[a-z0-9]+/g) ?? [];
  if (words.length === 0) return false;
  const tokens = new Set(normaliseFieldName(question).match(/[a-z0-9]+/g) ?? []);
  return words.every((word) => tokens.has(word));
}

function encodingOf(chart: Chart): Record<string, unknown> | undefined {
  return isRecord(chart.encoding) ? chart.encoding : undefined;
}

/** Add a count colour channel to any rect chart that has an x or y channel and no colour. */
export function rectCountColorAny(chart: DraftChart): DraftChart | undefined {
  if (chart['mark'] !== 'rect') return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined || encoding['color'] !== undefined) return undefined;
  if (encoding['x'] === undefined && encoding['y'] === undefined) return undefined;
  return { ...chart, encoding: { ...encoding, color: { aggregate: 'count' } } };
}

/** Collapse an arc chart whose theta field repeats the colour field into a count on theta. */
export function arcDropDuplicateTheta(chart: DraftChart): DraftChart | undefined {
  if (chart['mark'] !== 'arc') return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const theta = encoding['theta'];
  const color = encoding['color'];
  if (!isRecord(theta) || !isRecord(color)) return undefined;
  if (typeof theta['field'] !== 'string' || theta['field'] !== color['field']) return undefined;
  const nextTheta: Record<string, unknown> = { ...theta };
  delete nextTheta['field'];
  if (nextTheta['aggregate'] === undefined) nextTheta['aggregate'] = 'count';
  return { ...chart, encoding: { ...encoding, theta: nextTheta } };
}

/**
 * Replace the unique encoded field the question never names with the unique unused schema column
 * it does name, when each side has exactly one candidate.
 */
export function namedColumnPreference(chart: DraftChart, question: string, types: DraftFieldTypes): DraftChart | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const columns = Object.keys(types);
  const used = new Set<string>();
  const unmentioned: string[] = [];
  for (const [channel, slot] of Object.entries(encoding)) {
    if (!isRecord(slot) || typeof slot['field'] !== 'string') continue;
    const field = slot['field'].toLowerCase();
    used.add(field);
    if (!mentionsField(question, field) && columns.some((column) => column.toLowerCase() === field)) {
      unmentioned.push(channel);
    }
  }
  if (unmentioned.length !== 1) return undefined;
  const unused = columns.filter((column) => !used.has(column.toLowerCase()) && mentionsField(question, column));
  if (unused.length !== 1) return undefined;
  const channel = unmentioned[0] as string;
  const slot = encoding[channel] as Record<string, unknown>;
  return { ...chart, encoding: { ...encoding, [channel]: { ...slot, field: unused[0] as string } } };
}

function candidateOf(id: FieldChannelCandidateId, mechanism: string, apply: Candidate['apply']): Candidate {
  return { id, mechanism, apply, rewrite: apply };
}

/** The three gold-free candidates this round prices, in a fixed order. */
export const FIELD_CHANNEL_CANDIDATES: readonly Candidate[] = [
  candidateOf('rect-count-color-any', 'Add a count colour to a rect chart that has x or y but no colour.', (chart) => rectCountColorAny(chart)),
  candidateOf('arc-drop-duplicate-theta', 'Drop a theta field duplicated on colour and count the rows.', (chart) => arcDropDuplicateTheta(chart)),
  candidateOf('named-column-preference', 'Replace the unique unmentioned field with the unique unused column the question names.', namedColumnPreference),
];

/** What the residual `field` failures look like from the question and the schema alone. */
export interface FieldDiagnostics {
  readonly total: number;
  readonly goldInSchema: number;
  readonly predInSchema: number;
  readonly goldNamedOnly: number;
  readonly predNamedOnly: number;
  readonly bothNamed: number;
  readonly neitherNamed: number;
  readonly unusedNamed: number;
  readonly lexicalCeiling: number;
}

/** What the residual `channel` failures look like structurally. */
export interface ChannelDiagnostics {
  readonly total: number;
  readonly missing: Readonly<Record<string, number>>;
  readonly extra: Readonly<Record<string, number>>;
  readonly rectNoColor: number;
  readonly arcDuplicateThetaColor: number;
  readonly barCountNoColor: number;
  readonly pointNoSize: number;
}

export interface FieldChannelCensus {
  readonly questions: number;
  readonly failed: number;
  readonly baseF1At3: number;
  readonly field: number;
  readonly channel: number;
  readonly fieldDiagnostics: FieldDiagnostics;
  readonly channelDiagnostics: ChannelDiagnostics;
}

interface CensusCounters {
  fieldInSchema: number;
  predInSchema: number;
  goldNamedOnly: number;
  predNamedOnly: number;
  bothNamed: number;
  neitherNamed: number;
  unusedNamed: number;
  lexicalCeiling: number;
  channel: number;
  missing: Record<string, number>;
  extra: Record<string, number>;
  rectNoColor: number;
  arcDuplicateThetaColor: number;
  barCountNoColor: number;
  pointNoSize: number;
}

function zeroCounters(): CensusCounters {
  return {
    fieldInSchema: 0,
    predInSchema: 0,
    goldNamedOnly: 0,
    predNamedOnly: 0,
    bothNamed: 0,
    neitherNamed: 0,
    unusedNamed: 0,
    lexicalCeiling: 0,
    channel: 0,
    missing: {},
    extra: {},
    rectNoColor: 0,
    arcDuplicateThetaColor: 0,
    barCountNoColor: 0,
    pointNoSize: 0,
  };
}

function addCount(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

interface SeenSample {
  readonly csv: unknown;
  readonly question: unknown;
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

/** Bucket and diagnose every question that still fails after the shipped constraints. */
export function fieldChannelCensus(
  artifact: { readonly samples?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
): FieldChannelCensus {
  const counters = zeroCounters();
  const entries: {
    readonly question: string;
    readonly types: FieldTypes;
    readonly predictions: readonly unknown[];
    readonly golds: readonly unknown[];
  }[] = [];
  let failed = 0;
  let field = 0;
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
  for (const [index, entry] of entries.entries()) {
    if (hits[index] === 1) continue;
    failed += 1;
    const predictions = preprocess(entry.predictions.slice(0, SCORED_K), entry.types);
    const golds = preprocess(entry.golds, entry.types);
    const prediction = predictions.find((one) => one !== null);
    const usableGolds = golds.filter((one): one is Chart => one !== null);
    if (prediction === undefined || usableGolds.length === 0) continue;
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
    const predictionEncoding = isRecord(prediction.encoding) ? prediction.encoding : {};
    const goldEncoding = isRecord(bestGold.encoding) ? bestGold.encoding : {};
    if (bucket === 'field') {
      field += 1;
      const channels = new Set([...Object.keys(predictionEncoding), ...Object.keys(goldEncoding)]);
      let pair: { readonly goldField: string; readonly predField: string; readonly channel: string } | undefined;
      for (const channel of channels) {
        const left = predictionEncoding[channel];
        const right = goldEncoding[channel];
        if (isRecord(left) && isRecord(right) && left['field'] !== right['field']) {
          pair = { goldField: String(right['field'] ?? ''), predField: String(left['field'] ?? ''), channel };
          break;
        }
      }
      const chosen = pair as NonNullable<typeof pair>;
      const columns = Object.keys(entry.types);
      const goldInSchema = columns.some((column) => column.toLowerCase() === chosen.goldField.toLowerCase());
      const predInSchema = columns.some((column) => column.toLowerCase() === chosen.predField.toLowerCase());
      if (goldInSchema) counters.fieldInSchema += 1;
      if (predInSchema) counters.predInSchema += 1;
      const goldNamed = mentionsField(entry.question, chosen.goldField);
      const predNamed = mentionsField(entry.question, chosen.predField);
      if (goldNamed && !predNamed) counters.goldNamedOnly += 1;
      else if (predNamed && !goldNamed) counters.predNamedOnly += 1;
      else if (goldNamed && predNamed) counters.bothNamed += 1;
      else counters.neitherNamed += 1;
      const used = new Set<string>();
      for (const slot of Object.values(predictionEncoding)) {
        if (isRecord(slot) && typeof slot['field'] === 'string') used.add(slot['field'].toLowerCase());
      }
      const namedUnused = columns.filter((column) => !used.has(column.toLowerCase()) && mentionsField(entry.question, column));
      if (namedUnused.length > 0) counters.unusedNamed += 1;
      if (namedUnused.some((column) => column.toLowerCase() === chosen.goldField.toLowerCase())) counters.lexicalCeiling += 1;
    } else if (bucket === 'channel') {
      counters.channel += 1;
      const channels = new Set([...Object.keys(predictionEncoding), ...Object.keys(goldEncoding)]);
      for (const channel of channels) {
        const left = predictionEncoding[channel];
        const right = goldEncoding[channel];
        if (!isRecord(left) || !isRecord(right)) {
          if (!isRecord(left)) addCount(counters.missing, channel);
          else addCount(counters.extra, channel);
        }
      }
      const mark = prediction.mark;
      if (mark === 'rect' && !isRecord(predictionEncoding['color'])) counters.rectNoColor += 1;
      if (mark === 'arc') {
        const theta = predictionEncoding['theta'];
        const color = predictionEncoding['color'];
        if (isRecord(theta) && isRecord(color) && theta['field'] === color['field']) counters.arcDuplicateThetaColor += 1;
      }
      if (mark === 'bar') {
        const y = predictionEncoding['y'];
        if (isRecord(y) && y['aggregate'] === 'count' && !isRecord(predictionEncoding['color'])) counters.barCountNoColor += 1;
      }
      if (mark === 'point' && !isRecord(predictionEncoding['size'])) counters.pointNoSize += 1;
    }
  }
  return {
    questions: reading.questions,
    failed,
    baseF1At3: reading.f1[SCORED_K] as number,
    field,
    channel: counters.channel,
    fieldDiagnostics: {
      total: field,
      goldInSchema: counters.fieldInSchema,
      predInSchema: counters.predInSchema,
      goldNamedOnly: counters.goldNamedOnly,
      predNamedOnly: counters.predNamedOnly,
      bothNamed: counters.bothNamed,
      neitherNamed: counters.neitherNamed,
      unusedNamed: counters.unusedNamed,
      lexicalCeiling: counters.lexicalCeiling,
    },
    channelDiagnostics: {
      total: counters.channel,
      missing: counters.missing,
      extra: counters.extra,
      rectNoColor: counters.rectNoColor,
      arcDuplicateThetaColor: counters.arcDuplicateThetaColor,
      barCountNoColor: counters.barCountNoColor,
      pointNoSize: counters.pointNoSize,
    },
  };
}

export interface FieldChannelReview {
  readonly artifact: string;
  readonly label: string;
  readonly split: string;
  readonly model: string;
  readonly census: FieldChannelCensus;
  readonly candidates: readonly ResidualSurvey[];
}

/** Run the census and candidate pricing over one frozen artifact. */
export function reviewFieldChannel(artifactPath: string, metadata: unknown, label: string): FieldChannelReview {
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
    census: fieldChannelCensus(raw, types),
    candidates: FIELD_CHANNEL_CANDIDATES.map((candidate) => priceOnResidual(candidate, raw, types, label)),
  };
}

export interface FieldChannelVerdict {
  readonly action: 'preregister' | 'no-new-arm';
  readonly candidate: string | null;
  readonly reason: string;
}

/** Decide across the four frozen arms whether one candidate clears the pre-registered bar. */
export function fieldChannelVerdictOf(reviews: readonly FieldChannelReview[]): FieldChannelVerdict {
  const dev = reviews.filter((review) => review.split === 'dev');
  const test = reviews.filter((review) => review.split === 'test');
  if (dev.length === 0 || test.length === 0) {
    return { action: 'no-new-arm', candidate: null, reason: 'the review needs at least one dev and one test artifact; zero candidates are pre-registered' };
  }
  const passing: string[] = [];
  for (const id of FIELD_CHANNEL_CANDIDATE_IDS) {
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

export interface FieldChannelArgs {
  readonly labels: readonly string[];
  readonly artifacts: readonly string[];
  readonly metadata: string;
  readonly out: string;
}

/** Parse `--artifact label=path` pairs, `--metadata` and `--out`. */
export function parseArgs(argv: readonly string[]): FieldChannelArgs {
  const labels: string[] = [];
  const artifacts: string[] = [];
  let metadata: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--metadata', '--out'].includes(flag)) {
      throw new Error(`nvbench2-field-channel: bad argument '${String(flag)}' (usage: --artifact <label=path> ... --metadata <path> --out <path>)`);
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
  if (labels.length === 0) throw new Error('nvbench2-field-channel: at least one --artifact label=path is required');
  if (metadata === undefined) throw new Error('nvbench2-field-channel: --metadata <path> is required');
  if (out === undefined) throw new Error('nvbench2-field-channel: --out <path> is required');
  return { labels, artifacts, metadata, out };
}

function lineOf(review: FieldChannelReview): string {
  const field = review.census.field;
  const channel = review.census.channel;
  const parts = [
    field > 0 ? `field ${String(field)}` : '',
    channel > 0 ? `channel ${String(channel)}` : '',
  ].filter((one) => one !== '');
  return `field-channel ${review.label}: ${String(review.census.failed)} of ${String(review.census.questions)} failed `
    + `(F1@3 ${(review.census.baseF1At3 * 100).toFixed(2)}%); ${parts.join(', ') || 'none'}`;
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
  const reviews = args.labels.map((label, index) => reviewFieldChannel(args.artifacts[index] as string, metadata, label));
  const verdict = fieldChannelVerdictOf(reviews);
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
