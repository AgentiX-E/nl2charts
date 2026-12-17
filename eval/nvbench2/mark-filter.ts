/**
 * The zero-call decidability test for the two next Text2Viz residual buckets, `mark` and `filter`.
 *
 * Rounds 392 and 393 priced `field` and `channel` and found no gold-free closed-form rule that
 * clears the dev bar. The remaining readable buckets are `mark` (52-65 failures per arm) and
 * `filter` (21-31). Before any paid arm is proposed, this tool asks what a rule that reads only the
 * question, the table's schema and the predicted chart can decide on those two faces.
 *
 * It does two things without a model call:
 *
 * - it diagnoses every residual `mark` failure (predicted mark, gold mark, whether the mark is the
 *   only differing face, and how often the question names the gold mark at all) and every residual
 *   `filter` failure (missing or extra filter, field set, operator, literal type, case/space);
 * - it prices five gold-free closed-form candidates on top of the shipped constraints with the same
 *   paired bootstrap and chart-shape checks the other Text2Viz surveys use: an explicit mark word
 *   in the question, a distribution wording turning a bar into a boxplot, casting numeric string
 *   filter literals to numbers, normalising `equal` to `oneOf`, and the two filter normalisations
 *   combined.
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
export const MARK_FILTER_CANDIDATE_IDS = [
  'mark-from-question',
  'bar-to-boxplot-distribution',
  'numeric-filter-values',
  'equal-to-oneof',
  'filter-literal-normaliser',
] as const;

export type MarkFilterCandidateId = (typeof MARK_FILTER_CANDIDATE_IDS)[number];

/** The diagnostic classes a residual `filter` failure is sorted into, in print order. */
export const FILTER_DIAGNOSTIC_KEYS = [
  'missing',
  'extra',
  'count-differs',
  'field-differs',
  'equal-to-oneof',
  'range-to-oneof',
  'operator-differs',
  'numeric-type',
  'case-space',
  'value-differs',
  'identical',
] as const;

export type FilterDiagnosticKey = (typeof FILTER_DIAGNOSTIC_KEYS)[number];

const NUMERIC_LITERAL = /^-?\d+(?:\.\d+)?$/;

function encodingOf(chart: Chart): Record<string, unknown> | undefined {
  return isRecord(chart.encoding) ? chart.encoding : undefined;
}

/** The mark explicitly named by a question, if any; later categories do not override earlier ones. */
export function namedMarkInQuestion(question: string): string | undefined {
  const text = question.toLowerCase();
  if (/\bscatter(?:\s?plot)?\b/.test(text)) return 'point';
  if (/\bpie(?:\s?chart)?\b|\bdonut\b|\bdoughnut\b/.test(text)) return 'arc';
  if (/\bheat\s?map\b|\bheatmap\b/.test(text)) return 'rect';
  if (/\bbox\s?plot\b|\bboxplot\b/.test(text)) return 'boxplot';
  if (/\bline\s?(?:chart|graph|plot)\b/.test(text)) return 'line';
  if (/\bbar\s?(?:chart|graph|plot)\b/.test(text)) return 'bar';
  return undefined;
}

/** Replace the mark with the one the question explicitly names. */
export function markFromQuestion(chart: DraftChart, question: string): DraftChart | undefined {
  const named = namedMarkInQuestion(question);
  if (named === undefined || chart['mark'] === named) return undefined;
  return { ...chart, mark: named };
}

/**
 * Turn a bar of one categorical axis and one quantitative measure into a boxplot when the question
 * asks for a distribution; the gold boxplot carries the raw measure rather than an aggregate.
 */
export function barToBoxplotDistribution(
  chart: DraftChart,
  question: string,
  types: DraftFieldTypes,
): DraftChart | undefined {
  if (chart['mark'] !== 'bar') return undefined;
  if (!/\bdistribution\b/.test(question.toLowerCase())) return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const x = encoding['x'];
  const y = encoding['y'];
  if (!isRecord(x) || !isRecord(y) || typeof x['field'] !== 'string' || typeof y['field'] !== 'string') return undefined;
  if (encoding['color'] !== undefined) return undefined;
  const xField = x['field'];
  const yField = y['field'];
  if (types[xField.toLowerCase()] !== 'category' || types[yField.toLowerCase()] !== 'quantitative') return undefined;
  return { ...chart, mark: 'boxplot', encoding: { x: { ...x }, y: { field: yField } } };
}

function mapFilters(chart: Chart, change: (filter: Record<string, unknown>) => Record<string, unknown> | undefined): DraftChart | undefined {
  if (!Array.isArray(chart.transform)) return undefined;
  let changed = false;
  const next = chart.transform.map((entry: unknown) => {
    if (!isRecord(entry) || !isRecord(entry['filter'])) return entry;
    const filter = change(entry['filter']);
    if (filter === undefined) return entry;
    changed = true;
    return { ...entry, filter };
  });
  return changed ? ({ ...chart, transform: next } as DraftChart) : undefined;
}

function castScalar(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return NUMERIC_LITERAL.test(trimmed) ? Number(trimmed) : value;
}

function castList(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const next = value.map(castScalar);
  return next.some((item, index) => item !== value[index]) ? next : undefined;
}

/** Cast numeric-looking string literals in every filter operator to numbers. */
export function castNumericFilterValues(chart: Chart): DraftChart | undefined {
  return mapFilters(chart, (filter) => {
    const next: Record<string, unknown> = { ...filter };
    let changed = false;
    for (const key of ['oneOf', 'range']) {
      const list = castList(filter[key]);
      if (list !== undefined) {
        next[key] = list;
        changed = true;
      }
    }
    for (const key of ['equal', 'lt', 'lte', 'gt', 'gte']) {
      const cast = castScalar(filter[key]);
      if (cast !== filter[key]) {
        next[key] = cast;
        changed = true;
      }
    }
    return changed ? next : undefined;
  });
}

/** Replace `equal: x` with `oneOf: [x]`, the operator every gold in the corpus uses for one value. */
export function equalToOneOf(chart: Chart): DraftChart | undefined {
  return mapFilters(chart, (filter) => {
    const value = filter['equal'];
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const { equal: _equal, ...rest } = filter;
    return { ...rest, oneOf: [value] };
  });
}

/** Normalise `equal` single values and numeric string literals together. */
export function filterLiteralNormaliser(chart: Chart): DraftChart | undefined {
  const normalised = equalToOneOf(chart);
  const base = normalised ?? chart;
  return castNumericFilterValues(base) ?? normalised;
}

function candidateOf(id: MarkFilterCandidateId, mechanism: string, apply: Candidate['apply']): Candidate {
  return { id, mechanism, apply, rewrite: apply };
}

/** The five gold-free candidates this round prices, in a fixed order. */
export const MARK_FILTER_CANDIDATES: readonly Candidate[] = [
  candidateOf('mark-from-question', 'Replace the mark with the mark word the question explicitly names.', (chart, question) => markFromQuestion(chart, question)),
  candidateOf('bar-to-boxplot-distribution', 'Turn a categorical bar with one measure into a boxplot when the question asks for a distribution.', barToBoxplotDistribution),
  candidateOf('numeric-filter-values', 'Cast numeric string literals in filter operators to numbers.', (chart) => castNumericFilterValues(chart)),
  candidateOf('equal-to-oneof', 'Replace a single equal filter with a oneOf of one value.', (chart) => equalToOneOf(chart)),
  candidateOf('filter-literal-normaliser', 'Apply equal-to-oneof and numeric-filter-values in that order.', (chart) => filterLiteralNormaliser(chart)),
];

/** One filter entry of a chart's transform list, with its field and operator visible. */
export interface FilterEntry {
  readonly field: string;
  readonly filter: Record<string, unknown>;
}

/** The filter entries of a transform list, dropping anything that is not a filter object. */
export function filterEntriesOf(transform: unknown): readonly FilterEntry[] {
  if (!Array.isArray(transform)) return [];
  const out: FilterEntry[] = [];
  for (const entry of transform) {
    if (!isRecord(entry) || !isRecord(entry['filter'])) continue;
    const filter = entry['filter'];
    out.push({ field: String(filter['field'] ?? ''), filter });
  }
  return out;
}

function operatorOf(filter: Record<string, unknown>): string {
  return Object.keys(filter)
    .filter((key) => key !== 'field')
    .sort()
    .join('+');
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function pairCategory(prediction: FilterEntry, gold: FilterEntry): FilterDiagnosticKey {
  const predOperator = operatorOf(prediction.filter);
  const goldOperator = operatorOf(gold.filter);
  if (predOperator !== goldOperator) {
    if (predOperator === 'equal' && goldOperator === 'oneOf') return 'equal-to-oneof';
    if (predOperator === 'range' && goldOperator === 'oneOf') return 'range-to-oneof';
    return 'operator-differs';
  }
  const predValue = prediction.filter[predOperator];
  const goldValue = gold.filter[goldOperator];
  if (JSON.stringify(predValue) === JSON.stringify(goldValue)) return 'identical';
  const predList = asList(predValue);
  const goldList = asList(goldValue);
  const sortedStrings = (list: unknown[]): string => list.map((item) => String(item)).sort().join('\u0000');
  if (sortedStrings(predList) === sortedStrings(goldList)) {
    const sortedTypes = (list: unknown[]): string => list.map((item) => typeof item).sort().join('\u0000');
    if (sortedTypes(predList) !== sortedTypes(goldList)) return 'numeric-type';
    return 'identical';
  }
  const folded = (list: unknown[]): string => list.map((item) => String(item).trim().toLowerCase()).sort().join('\u0000');
  if (folded(predList) === folded(goldList)) return 'case-space';
  return 'value-differs';
}

function classifyFilters(prediction: readonly FilterEntry[], gold: readonly FilterEntry[]): FilterDiagnosticKey {
  if (prediction.length === 0 && gold.length > 0) return 'missing';
  if (gold.length === 0 && prediction.length > 0) return 'extra';
  if (prediction.length !== gold.length) return 'count-differs';
  const sortedPrediction = [...prediction].sort((left, right) => left.field.localeCompare(right.field));
  const sortedGold = [...gold].sort((left, right) => left.field.localeCompare(right.field));
  for (let index = 0; index < sortedPrediction.length; index += 1) {
    if (sortedPrediction[index]!.field !== sortedGold[index]!.field) return 'field-differs';
  }
  const found = new Set<FilterDiagnosticKey>();
  for (let index = 0; index < sortedPrediction.length; index += 1) {
    found.add(pairCategory(sortedPrediction[index]!, sortedGold[index]!));
  }
  let chosen: FilterDiagnosticKey = 'identical';
  for (const key of FILTER_DIAGNOSTIC_KEYS) {
    if (found.has(key)) {
      chosen = key;
      break;
    }
  }
  return chosen;
}

/** What the residual `mark` failures look like from the prediction, gold and question alone. */
export interface MarkDiagnostics {
  readonly total: number;
  readonly markOnly: number;
  readonly namedGoldMark: number;
  readonly predBar: number;
  readonly predMarks: Readonly<Record<string, number>>;
  readonly goldMarks: Readonly<Record<string, number>>;
}

/** What the residual `filter` failures look like structurally. */
export interface FilterDiagnostics {
  readonly total: number;
  readonly counts: Readonly<Record<FilterDiagnosticKey, number>>;
}

export interface MarkFilterCensus {
  readonly questions: number;
  readonly failed: number;
  readonly baseF1At3: number;
  readonly mark: number;
  readonly filter: number;
  readonly markDiagnostics: MarkDiagnostics;
  readonly filterDiagnostics: FilterDiagnostics;
}

interface CensusCounters {
  mark: number;
  markOnly: number;
  namedGoldMark: number;
  predBar: number;
  predMarks: Record<string, number>;
  goldMarks: Record<string, number>;
  filter: number;
  filters: Record<FilterDiagnosticKey, number>;
}

function zeroCounters(): CensusCounters {
  const filters = {} as Record<FilterDiagnosticKey, number>;
  for (const key of FILTER_DIAGNOSTIC_KEYS) filters[key] = 0;
  return {
    mark: 0,
    markOnly: 0,
    namedGoldMark: 0,
    predBar: 0,
    predMarks: {},
    goldMarks: {},
    filter: 0,
    filters,
  };
}

function bump(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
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

/** Bucket and diagnose every question that still fails after the shipped constraints. */
export function markFilterCensus(
  artifact: { readonly samples?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
): MarkFilterCensus {
  const counters = zeroCounters();
  const entries: {
    readonly question: string;
    readonly types: FieldTypes;
    readonly predictions: readonly unknown[];
    readonly golds: readonly unknown[];
  }[] = [];
  let failed = 0;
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
    if (bucket === 'mark') {
      counters.mark += 1;
      if (best.length === 1) counters.markOnly += 1;
      if (namedMarkInQuestion(entry.question) === bestGold.mark) counters.namedGoldMark += 1;
      if (prediction.mark === 'bar') counters.predBar += 1;
      bump(counters.predMarks, String(prediction.mark ?? 'none'));
      bump(counters.goldMarks, String(bestGold.mark ?? 'none'));
    } else if (bucket === 'filter') {
      counters.filter += 1;
      const key = classifyFilters(filterEntriesOf(prediction.transform), filterEntriesOf(bestGold.transform));
      counters.filters[key] += 1;
    }
  }
  return {
    questions: reading.questions,
    failed,
    baseF1At3: reading.f1[SCORED_K] as number,
    mark: counters.mark,
    filter: counters.filter,
    markDiagnostics: {
      total: counters.mark,
      markOnly: counters.markOnly,
      namedGoldMark: counters.namedGoldMark,
      predBar: counters.predBar,
      predMarks: counters.predMarks,
      goldMarks: counters.goldMarks,
    },
    filterDiagnostics: {
      total: counters.filter,
      counts: counters.filters,
    },
  };
}

export interface MarkFilterReview {
  readonly artifact: string;
  readonly label: string;
  readonly split: string;
  readonly model: string;
  readonly census: MarkFilterCensus;
  readonly candidates: readonly ResidualSurvey[];
}

/** Run the census and candidate pricing over one frozen artifact. */
export function reviewMarkFilter(artifactPath: string, metadata: unknown, label: string): MarkFilterReview {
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
    census: markFilterCensus(raw, types),
    candidates: MARK_FILTER_CANDIDATES.map((candidate) => priceOnResidual(candidate, raw, types, label)),
  };
}

export interface MarkFilterVerdict {
  readonly action: 'preregister' | 'no-new-arm';
  readonly candidate: string | null;
  readonly reason: string;
}

/** Decide across the four frozen arms whether one candidate clears the pre-registered bar. */
export function markFilterVerdictOf(reviews: readonly MarkFilterReview[]): MarkFilterVerdict {
  const dev = reviews.filter((review) => review.split === 'dev');
  const test = reviews.filter((review) => review.split === 'test');
  if (dev.length === 0 || test.length === 0) {
    return { action: 'no-new-arm', candidate: null, reason: 'the review needs at least one dev and one test artifact; zero candidates are pre-registered' };
  }
  const passing: string[] = [];
  for (const id of MARK_FILTER_CANDIDATE_IDS) {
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

export interface MarkFilterArgs {
  readonly labels: readonly string[];
  readonly artifacts: readonly string[];
  readonly metadata: string;
  readonly out: string;
}

/** Parse `--artifact label=path` pairs, `--metadata` and `--out`. */
export function parseArgs(argv: readonly string[]): MarkFilterArgs {
  const labels: string[] = [];
  const artifacts: string[] = [];
  let metadata: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--metadata', '--out'].includes(flag)) {
      throw new Error(`nvbench2-mark-filter: bad argument '${String(flag)}' (usage: --artifact <label=path> ... --metadata <path> --out <path>)`);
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
  if (labels.length === 0) throw new Error('nvbench2-mark-filter: at least one --artifact label=path is required');
  if (metadata === undefined) throw new Error('nvbench2-mark-filter: --metadata <path> is required');
  if (out === undefined) throw new Error('nvbench2-mark-filter: --out <path> is required');
  return { labels, artifacts, metadata, out };
}

function lineOf(review: MarkFilterReview): string {
  const mark = review.census.mark;
  const filter = review.census.filter;
  const parts = [
    mark > 0 ? `mark ${String(mark)}` : '',
    filter > 0 ? `filter ${String(filter)}` : '',
  ].filter((one) => one !== '');
  return `mark-filter ${review.label}: ${String(review.census.failed)} of ${String(review.census.questions)} failed `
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
  const reviews = args.labels.map((label, index) => reviewMarkFilter(args.artifacts[index] as string, metadata, label));
  const verdict = markFilterVerdictOf(reviews);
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
