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
 */
import { readFileSync, writeFileSync } from 'node:fs';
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

export const CANDIDATE_IDS = ['count-group-color', 'filter-literal-coercion', 'mark-from-encoding'] as const;
export type CandidateId = (typeof CANDIDATE_IDS)[number];

export interface Candidate {
  readonly id: CandidateId;
  readonly mechanism: string;
  /** The edited chart, or `undefined` when the trigger does not fire. */
  rewrite(chart: Chart, question: string, types: FieldTypes): Chart | undefined;
}

/**
 * The column a question names, from the schema's own fields.
 *
 * A field name is written `order_id` where the question says "orders": the tokens are matched on
 * their words, with a trailing-s removed as a stem. The best positive score wins and ties go to
 * the alphabetically first column, so two runs of the same file pick the same field.
 */
export function questionColumn(columns: readonly string[], question: string): string | undefined {
  const text = question.toLowerCase();
  let best: { readonly column: string; readonly score: number } | undefined;
  for (const column of [...columns].sort()) {
    const tokens = column.replace(/_/g, ' ').toLowerCase().split(/\s+/).filter((token) => token.length >= 3);
    let score = 0;
    for (const token of tokens) {
      if (text.includes(token)) score += 1;
      else if (token.length >= 4 && text.includes(token.slice(0, -1))) score += 0.5;
    }
    if (best === undefined || score > best.score) best = { column, score };
  }
  return best !== undefined && best.score >= 1 ? best.column : undefined;
}

function encodingOf(chart: Chart): Record<string, unknown> | undefined {
  return isRecord(chart['encoding']) ? chart['encoding'] : undefined;
}

/** The columns a chart already names, folded for comparison. */
function usedFieldsOf(encoding: Record<string, unknown>): Set<string> {
  const used = new Set<string>();
  for (const slot of Object.values(encoding)) {
    if (isRecord(slot) && typeof slot['field'] === 'string') used.add(slot['field'].toLowerCase());
  }
  return used;
}

function countGroupColor(chart: Chart, question: string, types: FieldTypes): Chart | undefined {
  if (chart['mark'] !== 'bar') return undefined;
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const x = encoding['x'];
  const y = encoding['y'];
  if (!isRecord(x) || typeof x['field'] !== 'string' || !isRecord(y) || y['aggregate'] !== 'count') return undefined;
  if (encoding['color'] !== undefined) return undefined;
  const used = usedFieldsOf(encoding);
  const candidates = Object.keys(types).filter((column) => !used.has(column.toLowerCase()));
  const field = questionColumn(candidates, question);
  if (field === undefined) return undefined;
  return { ...chart, encoding: { ...encoding, color: { field } } };
}

function parseLiteral(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : value;
}

function filterLiteralCoercion(chart: Chart): Chart | undefined {
  const transform = chart['transform'];
  if (!Array.isArray(transform)) return undefined;
  let changed = false;
  const next = transform.map((entry) => {
    if (!isRecord(entry) || !isRecord(entry['filter'])) return entry;
    const filter: Record<string, unknown> = { ...entry['filter'] };
    for (const key of ['oneOf', 'range', 'equal', 'lt', 'lte', 'gt', 'gte']) {
      if (!(key in filter)) continue;
      const value = filter[key];
      if (Array.isArray(value)) {
        const parsed = value.map(parseLiteral);
        if (parsed.some((item, index) => item !== value[index])) {
          filter[key] = parsed;
          changed = true;
        }
      } else {
        const parsed = parseLiteral(value);
        if (parsed !== value) {
          filter[key] = parsed;
          changed = true;
        }
      }
    }
    return changed ? { ...entry, filter } : entry;
  });
  return changed ? { ...chart, transform: next } : undefined;
}

function markFromEncoding(chart: Chart, types: FieldTypes): Chart | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const x = encoding['x'];
  const y = encoding['y'];
  const color = encoding['color'];
  let mark: unknown = chart['mark'];
  const xField = isRecord(x) && typeof x['field'] === 'string' ? x['field'].toLowerCase() : undefined;
  const xKind = xField === undefined ? undefined : types[xField];
  if (encoding['theta'] !== undefined) mark = 'arc';
  else if (isRecord(color) && color['aggregate'] === 'count' && isRecord(x) && isRecord(y)
    && typeof x['field'] === 'string' && typeof y['field'] === 'string'
    && x['aggregate'] === undefined && y['aggregate'] === undefined) mark = 'rect';
  else if (xKind === 'temporal' && isRecord(y) && (y['aggregate'] !== undefined || chart['mark'] === 'bar')) mark = 'line';
  else if (xKind === 'quantitative' && isRecord(x) && x['aggregate'] === undefined
    && isRecord(y) && typeof y['field'] === 'string' && types[y['field'].toLowerCase()] === 'quantitative'
    && y['aggregate'] === undefined) mark = 'point';
  return mark === chart['mark'] ? undefined : { ...chart, mark };
}

export const CANDIDATES: readonly Candidate[] = [
  {
    id: 'count-group-color',
    mechanism: 'Add the color grouping channel to a bar count chart from the question-named schema column.',
    rewrite: countGroupColor,
  },
  {
    id: 'filter-literal-coercion',
    mechanism: 'Parse numeric-string filter literals so they compare equal to the corpus numeric literal.',
    rewrite: (chart) => filterLiteralCoercion(chart),
  },
  {
    id: 'mark-from-encoding',
    mechanism: 'Set the mark the channel contract implies (theta/arc, count+color/rect, temporal/line, quantitative pair/point).',
    rewrite: (chart, _question, types) => markFromEncoding(chart, types),
  },
];

export interface CandidateSurvey {
  readonly candidate: CandidateId;
  readonly mechanism: string;
  readonly questions: number;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  readonly base: Reading;
  readonly arm: Reading;
  readonly deltaPp: number;
  readonly comparison: Comparison;
  readonly clearsBar: boolean;
}

/** Apply one candidate to a frozen artifact's samples and score both sides with the same judge. */
export function surveyCandidate(
  candidate: Candidate,
  artifact: { readonly samples?: unknown },
  types: Readonly<Record<string, FieldTypes>>,
): CandidateSurvey {
  if (!Array.isArray(artifact.samples)) throw new Error('the artifact carries no samples list');
  const samples = artifact.samples as readonly {
    readonly csv?: unknown;
    readonly question?: unknown;
    readonly predictions?: unknown;
    readonly golds?: unknown;
  }[];
  let changed = 0;
  const baseCases: Case[] = [];
  const armCases: Case[] = [];
  for (const sample of samples) {
    const csv = String(sample.csv);
    const map = types[csv] ?? {};
    const question = String(sample.question ?? '');
    const golds = Array.isArray(sample.golds) ? sample.golds : [];
    const predictions = Array.isArray(sample.predictions) ? sample.predictions : [];
    const rewritten = predictions.map((prediction) => {
      if (!isRecord(prediction)) return prediction;
      const next = candidate.rewrite(prediction, question, map);
      if (next === undefined) return prediction;
      changed += 1;
      return next;
    });
    baseCases.push({ predictions, golds, types: map });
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
  return {
    candidate: candidate.id,
    mechanism: candidate.mechanism,
    questions: samples.length,
    changed,
    wins,
    losses,
    base,
    arm,
    deltaPp,
    comparison,
    clearsBar: deltaPp >= DEV_BAR_PP && comparison.separated && comparison.delta > 0,
  };
}

export interface ConstraintSurvey {
  readonly artifact: string;
  readonly split: string;
  readonly model: string;
  readonly candidates: readonly CandidateSurvey[];
  readonly proposed: CandidateId | undefined;
}

/** Survey every candidate (or one) over one frozen artifact. */
export function surveyArtifact(
  artifactPath: string,
  metadata: unknown,
  only?: CandidateId,
): ConstraintSurvey {
  const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
    readonly split?: unknown;
    readonly model?: unknown;
    readonly samples?: unknown;
  };
  const types = resolveTypes(metadata);
  const chosen = only === undefined ? CANDIDATES : CANDIDATES.filter((candidate) => candidate.id === only);
  if (chosen.length === 0) throw new Error(`unknown candidate ${String(only)}; known: ${CANDIDATE_IDS.join(', ')}`);
  const results = chosen.map((candidate) => surveyCandidate(candidate, raw, types));
  const passing = results.filter((result) => result.clearsBar).sort((left, right) => right.deltaPp - left.deltaPp);
  return {
    artifact: artifactPath,
    split: String(raw.split ?? ''),
    model: String(raw.model ?? ''),
    candidates: results,
    proposed: passing[0]?.candidate,
  };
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
  const survey = surveyArtifact(
    artifact,
    JSON.parse(readFileSync(metadata, 'utf8')) as unknown,
    candidate as CandidateId | undefined,
  );
  const out = valueOf('--out');
  if (out !== undefined) writeFileSync(out, `${JSON.stringify(survey, null, 2)}\n`);
  for (const result of survey.candidates) {
    console.log(
      `${result.candidate}: changed ${String(result.changed)}, q+ ${String(result.wins)}, q- ${String(result.losses)}, `
      + `delta ${result.deltaPp.toFixed(2)}pp [${(result.comparison.low * 100).toFixed(2)}, `
      + `${(result.comparison.high * 100).toFixed(2)}], clears ${String(result.clearsBar)}`,
    );
  }
  console.log(`proposed: ${survey.proposed ?? 'none'}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
