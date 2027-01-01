/**
 * The zero-call constraint survey over frozen nvBench 2.0 predictions.
 *
 * The shipped reasoning arm reads 32.23 F1@3 on dev against the corpus's own 84.96 ceiling. Round
 * 358's diagnostic showed the misses stop at `field` first (465 of 911), then `channels` (238) and
 * `mark` (116). A prompt cannot close those faces — three prompt changes moved them by less than
 * the noise — so before buying another arm this tool prices the closed-form structural rewrites
 * that could: edits to a predicted chart that read only the chart, the question and the table's
 * schema, never the gold.
 *
 * Three candidates are priced, each on the same frozen predictions and the same ported judge:
 *
 * - `count-group-color` — a `bar` projecting `x` and `y = count` over a table with an unused
 *   categorical column named in the question is missing its `color` grouping channel. The corpus's
 *   grouped-count convention is `x: category, y: count, color: category`; the grouping column is
 *   chosen by the question's own words, with no model call.
 * - `filter-literal-coercion` — a filter literal written as a numeric string (`"1"`) for a column
 *   the corpus stores as a number compares unequal to the gold's `1`; the rewrite parses it.
 * - `mark-from-encoding` — a channel contract fixes the mark the grammar implies (`theta` → `arc`,
 *   a count over `color` → `rect`, a temporal `x` → `line`, two quantitative axes → `point`).
 *
 * The bar for a candidate is the one `schema-enumerate` was held to: dev F1@3 ≥ +2.0pp with a
 * paired 95% bootstrap interval above zero. A candidate that misses it is recorded with its delta
 * and not proposed; the survey is what makes `no-new-arm` a measurement rather than an opinion.
 *
 * A candidate is priced against the raw reply by default. `--base shipped` prices it against the
 * constrained baseline instead: the shipped constraints are applied to every prediction first and
 * then the candidate, which is the comparison a product arm actually changes — a question that
 * needs both edits is miss for the base and hit for the arm only under this order.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
  CHART_CONSTRAINTS,
  CHART_CONSTRAINT_IDS,
  SHIPPED_CHART_CONSTRAINTS,
  applyChartConstraints,
  questionColumn,
  type ChartConstraintId,
  type DraftChart,
  type DraftFieldTypes,
} from '@agentix-e/nl2charts-chart';
import { runIfEntry } from '../entry.js';
import { resolveTypes } from './check.js';
import { compare } from './compare.js';
import type { Comparison } from './compare.js';
import { isRecord, perQuestionOf, readingOf } from './judge.js';
import type { Case, Chart, FieldTypes, Reading } from './judge.js';

/** The paired per-question vector width every nvBench 2.0 reading is scored at. */
export const SCORED_K = 3;

/** The dev bar a structural candidate has to clear before it is proposed. */
export const DEV_BAR_PP = 2.0;

export const CANDIDATE_IDS = CHART_CONSTRAINT_IDS;
export type CandidateId = ChartConstraintId;

export interface Candidate {
  readonly id: string;
  readonly mechanism: string;
  /** The edited chart, or `undefined` when the trigger does not fire. */
  readonly apply: (chart: Chart, question: string, types: FieldTypes) => Chart | undefined;
  /** The edited chart, or `undefined` when the trigger does not fire. */
  readonly rewrite: (chart: Chart, question: string, types: FieldTypes) => Chart | undefined;
}

export { questionColumn };

export const CANDIDATES: readonly Candidate[] = CHART_CONSTRAINTS.map((constraint) => ({
  id: constraint.id,
  mechanism: constraint.mechanism,
  apply: constraint.apply,
  rewrite: constraint.apply,
}));

/** The draft grammar the shape check reads: supported marks and channels. */
export const DRAFT_MARKS = ['bar', 'line', 'point', 'rect', 'arc', 'boxplot'] as const;
export const DRAFT_CHANNELS = ['x', 'y', 'theta', 'color', 'size'] as const;

/** Structural facts about one answer set before or after a constraint. */
export interface DraftShape {
  readonly charts: number;
  readonly malformed: number;
  readonly duplicateFields: number;
}

/** Whether a chart is a well-formed draft in the arm's grammar, and whether two channels repeat a field. */
function shapeOfChart(chart: unknown): { readonly malformed: boolean; readonly duplicateFields: boolean } {
  if (!isRecord(chart)) return { malformed: true, duplicateFields: false };
  if (typeof chart['mark'] !== 'string' || !(DRAFT_MARKS as readonly string[]).includes(chart['mark'])) {
    return { malformed: true, duplicateFields: false };
  }
  const encoding = chart['encoding'];
  if (!isRecord(encoding)) return { malformed: true, duplicateFields: false };
  const fields = new Set<string>();
  let duplicateFields = false;
  for (const [channel, slot] of Object.entries(encoding)) {
    if (!(DRAFT_CHANNELS as readonly string[]).includes(channel) || !isRecord(slot)) {
      return { malformed: true, duplicateFields: false };
    }
    if (typeof slot['field'] !== 'string') continue;
    const field = slot['field'].toLowerCase();
    if (fields.has(field)) duplicateFields = true;
    fields.add(field);
  }
  return { malformed: false, duplicateFields };
}

/** The structural shape of every prediction across an answer set. */
export function draftShapeOf(answers: readonly (readonly unknown[])[]): DraftShape {
  let charts = 0;
  let malformed = 0;
  let duplicateFields = 0;
  for (const predictions of answers) {
    for (const chart of predictions) {
      charts += 1;
      const { malformed: bad, duplicateFields: duplicate } = shapeOfChart(chart);
      if (bad) malformed += 1;
      if (duplicate) duplicateFields += 1;
    }
  }
  return { charts, malformed, duplicateFields };
}

export interface CandidateSurvey {
  readonly candidate: string;
  readonly mechanism: string;
  /** The constraints applied to every prediction before the candidate, in order. */
  readonly baseConstraints: readonly ChartConstraintId[];
  readonly questions: number;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  readonly base: Reading;
  readonly arm: Reading;
  readonly deltaPp: number;
  readonly comparison: Comparison;
  readonly shape: { readonly base: DraftShape; readonly arm: DraftShape; readonly noRegression: boolean };
  readonly clearsBar: boolean;
}

/** The options a survey takes: the baseline the candidate is priced on top of. */
export interface SurveyOptions {
  /** Constraints applied to every prediction before the candidate rewrite. */
  readonly baseConstraints?: readonly ChartConstraintId[];
}

/** Apply a constraint list to one prediction, leaving a non-record reply as it came. */
function applyBase(prediction: unknown, question: string, types: FieldTypes, base: readonly ChartConstraintId[]): unknown {
  if (base.length === 0 || !isRecord(prediction)) return prediction;
  return applyChartConstraints(prediction as DraftChart, question, types as DraftFieldTypes, base).chart;
}

/** Apply one candidate to a frozen artifact's samples and score both sides with the same judge. */
export function surveyCandidate(
  candidate: Candidate,
  artifact: { readonly samples?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
  options: SurveyOptions = {},
): CandidateSurvey {
  if (!Array.isArray(artifact.samples)) throw new Error('the artifact carries no samples list');
  const baseConstraints = options.baseConstraints ?? [];
  const samples = artifact.samples as readonly {
    readonly csv?: unknown;
    readonly question?: unknown;
    readonly predictions?: unknown;
    readonly golds?: unknown;
  }[];
  let changed = 0;
  const baseCases: Case[] = [];
  const armCases: Case[] = [];
  const baseAnswers: unknown[][] = [];
  const armAnswers: unknown[][] = [];
  for (const sample of samples) {
    const csv = String(sample.csv);
    const map = types[csv] ?? {};
    const question = String(sample.question ?? '');
    const golds = Array.isArray(sample.golds) ? sample.golds : [];
    const predictions = Array.isArray(sample.predictions) ? sample.predictions : [];
    const basePredictions = predictions.map((prediction) => applyBase(prediction, question, map, baseConstraints));
    const rewritten = basePredictions.map((prediction) => {
      if (!isRecord(prediction)) return prediction;
      const next = candidate.rewrite(prediction, question, map);
      if (next === undefined) return prediction;
      changed += 1;
      return next;
    });
    baseAnswers.push([...basePredictions]);
    armAnswers.push([...rewritten]);
    baseCases.push({ predictions: basePredictions, golds, types: map });
    armCases.push({ predictions: rewritten, golds, types: map });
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
    baseConstraints: [...baseConstraints],
    questions: samples.length,
    changed,
    wins,
    losses,
    base,
    arm,
    deltaPp,
    comparison,
    shape: { base: baseShape, arm: armShape, noRegression },
    clearsBar: deltaPp >= DEV_BAR_PP && comparison.separated && comparison.delta > 0,
  };
}

export interface ConstraintSurvey {
  readonly artifact: string;
  readonly split: string;
  readonly model: string;
  readonly candidates: readonly CandidateSurvey[];
  readonly proposed: string | undefined;
}

/** Survey every candidate (or one) over one frozen artifact. */
export function surveyArtifact(
  artifactPath: string,
  metadata: unknown,
  only?: CandidateId,
  options: SurveyOptions = {},
): ConstraintSurvey {
  const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
    readonly split?: unknown;
    readonly model?: unknown;
    readonly samples?: unknown;
  };
  const types = resolveTypes(metadata);
  const chosen = only === undefined ? CANDIDATES : CANDIDATES.filter((candidate) => candidate.id === only);
  if (chosen.length === 0) throw new Error(`unknown candidate ${String(only)}; known: ${CANDIDATE_IDS.join(', ')}`);
  const results = chosen.map((candidate) => surveyCandidate(candidate, raw, types, options));
  const passing = results
    .filter((result) => result.clearsBar && result.shape.noRegression)
    .sort((left, right) => right.deltaPp - left.deltaPp);
  return {
    artifact: artifactPath,
    split: String(raw.split ?? ''),
    model: String(raw.model ?? ''),
    candidates: results,
    proposed: passing[0]?.candidate,
  };
}

/**
 * The base constraints a `--base` flag names: `none` (or no flag) for the raw reply, `shipped` for
 * the list a product arm already applies, or a comma list of registered ids.
 */
export function baseConstraintsOf(value: string | undefined): readonly ChartConstraintId[] {
  if (value === undefined || value === 'none') return [];
  if (value === 'shipped') return SHIPPED_CHART_CONSTRAINTS;
  const ids = value.split(',').map((id) => id.trim()).filter((id) => id !== '');
  const unknown = ids.find((id) => !(CHART_CONSTRAINT_IDS as readonly string[]).includes(id));
  if (unknown !== undefined || ids.length === 0) {
    throw new Error(`--base must be 'none', 'shipped' or a comma list of ${CHART_CONSTRAINT_IDS.join(', ')}; got ${value}`);
  }
  return ids as ChartConstraintId[];
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const valueOf = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const artifact = valueOf('--artifact');
  const metadata = valueOf('--metadata');
  if (artifact === undefined || metadata === undefined) {
    throw new Error('--artifact and --metadata are required');
  }
  const candidate = valueOf('--candidate');
  if (candidate !== undefined && !(CANDIDATE_IDS as readonly string[]).includes(candidate)) {
    throw new Error(`--candidate must be one of ${CANDIDATE_IDS.join(', ')}; got ${candidate}`);
  }
  const baseConstraints = baseConstraintsOf(valueOf('--base'));
  const survey = surveyArtifact(
    artifact,
    JSON.parse(readFileSync(metadata, 'utf8')) as unknown,
    candidate as CandidateId | undefined,
    { baseConstraints },
  );
  const out = valueOf('--out');
  if (out !== undefined) writeFileSync(out, `${JSON.stringify(survey, null, 2)}\n`);
  for (const result of survey.candidates) {
    const base = result.baseConstraints.length === 0 ? 'raw' : result.baseConstraints.join(',');
    console.log(
      `${result.candidate} (base ${base}): changed ${String(result.changed)}, q+ ${String(result.wins)}, q- ${String(result.losses)}, `
      + `delta ${result.deltaPp.toFixed(2)}pp [${(result.comparison.low * 100).toFixed(2)}, `
      + `${(result.comparison.high * 100).toFixed(2)}], clears ${String(result.clearsBar)}`,
    );
  }
  console.log(`proposed: ${survey.proposed ?? 'none'}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
