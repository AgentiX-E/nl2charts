/**
 * The widened candidate pool (round 519): the round-512 pool plus edit and axis families that
 * were missing from the pool's coverage of the corpus's gold shapes.
 *
 * The round-512 pool enumerates the model's charts, grounded replacements, swaps, mirrors, cue-gated
 * aggregates, bin, numeric filters, numeric-literal coercion and an axis family that only swaps a
 * field inside a spec that already names one. Zero-call diagnosis of the 244 chat-dev questions the
 * pool misses found whole gold shapes it cannot reach:
 *
 * - a rect heat map's `color: {aggregate: "count"}` (459 of 2,321 raw dev golds) and any mark's
 *   missing colour grouping (a count bar is the only chart the legacy add-channel family covers);
 * - `y`/`theta` aggregates when the question carries no aggregate cue (the legacy family needs a
 *   cue and only takes its first two entries);
 * - `bin` on `y` and without a time cue, and a `timeUnit: "year"` on a year field;
 * - `sort` on a categorical axis (`y`/`-y`) or an arc's colour (`theta`/`-theta`);
 * - a category `oneOf` filter built from a numeric list the question states, or from example values
 *   it names;
 * - axis edits on a fieldless count channel and field × aggregate combinations on `y`/`theta`.
 *
 * Every family is a rewrite of a chart the model already wrote, deterministic, pure and blind to
 * any gold: the input is the drafts, the table schema, the question's grounding and the question
 * text. Order is legacy pool first (unchanged, cap `POOL_MAX`), then the wide families in a fixed
 * order, capped at `WIDE_POOL_MAX`. Deduplication is by semantic signature, so a wide candidate
 * equal to a legacy one costs no slot. Sources reuse the existing candidate vocabulary, so the
 * feature vector and any frozen policy keep reading the pool without a new indicator.
 */
import { createHash } from 'node:crypto';
import {
  CHANNELS,
  POOL_MAX,
  type CandidateSource,
  type ChartCandidate,
  type ChartDraft,
  type GroundingMap,
  type SchemaView,
} from './types.js';
import { enumeratePool } from './pool.js';
import { aggregateOfSpec, draftOf, encodingOf, fieldOfSpec, isRecordLike, signatureOf } from './signature.js';
import { rankedFields } from './intent.js';

/** Ceiling of the widened pool: the legacy pool first (cap POOL_MAX), then the wide families to 80, the cap where dev saturates. */
export const WIDE_POOL_MAX = 80;

/** Input of the widened enumeration: the legacy input plus the question text the wide edits read. */
export interface WidePoolInput {
  readonly charts: readonly ChartDraft[];
  readonly schema: SchemaView;
  readonly grounding: GroundingMap;
  readonly question: string;
  readonly max?: number;
}

type Spec = Record<string, unknown>;

/** A draft with one channel's spec replaced, leaving the other channels and the transform alone. */
function withSpec(chart: ChartDraft, encoding: Record<string, unknown>, channel: string, spec: Spec): ChartDraft {
  return { ...chart, encoding: { ...encoding, [channel]: spec } };
}

/** The fields a draft names, so an added or swapped field never duplicates a channel's field. */
function usedFieldsOf(encoding: Record<string, unknown>): Set<string> {
  const used = new Set<string>();
  for (const channel of CHANNELS) {
    const field = fieldOfSpec(encoding[channel]);
    if (field !== undefined) used.add(field);
  }
  return used;
}

/** Every category field compatible with colour, best grounded first, excluding used fields. */
function colourFields(encoding: Record<string, unknown>, schema: SchemaView, grounding: GroundingMap): string[] {
  const used = usedFieldsOf(encoding);
  return rankedFields(schema, grounding, 'color').filter((field) => !used.has(field)).slice(0, 3);
}

/**
 * Colour on any mark that lacks it: the heat-map cell count for `rect`, plus up to three unused
 * category fields (grounded first). The legacy add-channel family only covers a count `bar`.
 */
function addColour(chart: ChartDraft, encoding: Record<string, unknown>, schema: SchemaView, grounding: GroundingMap): ChartDraft[] {
  if (encoding['color'] !== undefined) return [];
  const out: ChartDraft[] = [];
  if (chart['mark'] === 'rect') out.push(withSpec(chart, encoding, 'color', { aggregate: 'count' }));
  for (const field of colourFields(encoding, schema, grounding)) {
    out.push(withSpec(chart, encoding, 'color', { field }));
  }
  return out;
}

/**
 * Aggregate edits on `y` and `theta` without a cue gate: a non-count aggregate becomes `count`
 * (field dropped), and `sum`/`mean` over the channel's quantitative field (or the best grounded
 * quantitative column when the channel carries only a count) are offered when they differ.
 */
function aggregateEdits(chart: ChartDraft, encoding: Record<string, unknown>, schema: SchemaView, grounding: GroundingMap): ChartDraft[] {
  const out: ChartDraft[] = [];
  const fallback = rankedFields(schema, grounding, 'size')[0];
  for (const channel of ['y', 'theta'] as const) {
    const spec = encoding[channel];
    if (!isRecordLike(spec)) continue;
    const field = fieldOfSpec(spec);
    const current = aggregateOfSpec(spec);
    const type = field === undefined ? undefined : schema.types[field];
    // A categorical field with no aggregate is not a measure: leave it alone.
    if (type !== undefined && type !== 'quantitative' && current === undefined) continue;
    const quantitative = type === 'quantitative' ? field : fallback;
    if (current !== 'count') {
      const next: Spec = { ...spec };
      delete next['field'];
      delete next['aggregate'];
      next['aggregate'] = 'count';
      out.push(withSpec(chart, encoding, channel, next));
    }
    if (quantitative === undefined) continue;
    for (const aggregate of ['sum', 'mean'] as const) {
      if (current === aggregate && field !== undefined) continue;
      out.push(withSpec(chart, encoding, channel, { ...spec, field: quantitative, aggregate }));
    }
  }
  return out;
}

/** `bin` on `x` and `y` for a field with a quantitative or temporal type, without a time cue. */
function binEdits(chart: ChartDraft, encoding: Record<string, unknown>, schema: SchemaView): ChartDraft[] {
  const out: ChartDraft[] = [];
  for (const channel of ['x', 'y'] as const) {
    const spec = encoding[channel];
    if (!isRecordLike(spec) || spec['bin'] !== undefined) continue;
    const field = fieldOfSpec(spec);
    if (field === undefined) continue;
    if (aggregateOfSpec(spec) !== undefined) continue;
    const type = schema.types[field];
    if (type !== 'quantitative' && type !== 'temporal') continue;
    out.push(withSpec(chart, encoding, channel, { ...spec, bin: { maxbins: 10 } }));
  }
  return out;
}

/** `timeUnit: "year"` on a year field, or a temporal `x` when the question asks about years. */
function timeUnitEdits(chart: ChartDraft, encoding: Record<string, unknown>, schema: SchemaView, question: string): ChartDraft[] {
  const spec = encoding['x'];
  if (!isRecordLike(spec)) return [];
  const field = fieldOfSpec(spec);
  if (field === undefined) return [];
  if (spec['timeUnit'] !== undefined || aggregateOfSpec(spec) !== undefined) return [];
  const type = schema.types[field];
  if (!(/year/i.test(field) || (type === 'temporal' && /\byears?\b/i.test(question)))) return [];
  return [withSpec(chart, encoding, 'x', { ...spec, timeUnit: 'year' })];
}

/**
 * `sort` on the categorical axis or an arc's colour, only when the question asks for an order.
 * Every corpus gold sort sits on a bar's `x` (`y`/`-y`) or an arc's `color` (`theta`/`-theta`).
 */
function sortEdits(chart: ChartDraft, encoding: Record<string, unknown>, question: string): ChartDraft[] {
  if (!/\b(?:sort|sorted|order|ordered|ranking|rank|top|highest|lowest|descending|ascending)\b/i.test(question)) return [];
  const out: ChartDraft[] = [];
  const add = (channel: string, values: readonly string[]): void => {
    const spec = encoding[channel];
    if (!isRecordLike(spec) || spec['sort'] !== undefined) return;
    for (const value of values) out.push(withSpec(chart, encoding, channel, { ...spec, sort: value }));
  };
  if (encoding['x'] !== undefined && encoding['y'] !== undefined) add('x', ['y', '-y']);
  if (chart['mark'] === 'arc' && encoding['color'] !== undefined) add('color', ['theta', '-theta']);
  return out;
}

/**
 * The numbers of a stated list in the question ("9, 15, or 5"), when there is one of length >= 2.
 *
 * This is the zero-call reconstruction of the corpus's category oneOf filters: 434 of the 683 dev
 * gold oneOf filters sit on a category column whose values the question enumerates.
 */
function numericList(question: string): number[] | undefined {
  const lists = question.match(/-?\d+(?:\.\d+)?\s*(?:,\s*(?:or\s+|and\s+)?|\band\s+|\bor\s+)-?\d+(?:\.\d+)?(?:\s*(?:,\s*(?:or\s+|and\s+)?|\band\s+|\bor\s+)-?\d+(?:\.\d+)?)*/g);
  if (lists === null) return undefined;
  const out: number[] = [];
  for (const list of lists) {
    for (const match of list.matchAll(/-?\d+(?:\.\d+)?/g)) {
      const value = Number(match[0]);
      if (!out.includes(value)) out.push(value);
    }
  }
  return out.length >= 2 ? out : undefined;
}

/**
 * A `oneOf` filter on a grounded category/quantitative column from a numeric list the question
 * states (numeric and string literals, because the corpus writes both), or from example values
 * the question names. The filter is appended to an existing transform list.
 */
function oneOfEdits(chart: ChartDraft, schema: SchemaView, grounding: GroundingMap, question: string): ChartDraft[] {
  const out: ChartDraft[] = [];
  const existing = Array.isArray(chart['transform']) ? chart['transform'] : [];
  const numbers = numericList(question);
  if (numbers !== undefined) {
    const asText = numbers.map(String);
    for (const field of schema.columns) {
      if (!grounding.byField.has(field)) continue;
      const type = schema.types[field];
      if (type !== 'category' && type !== 'quantitative') continue;
      out.push({ ...chart, transform: [...existing, { filter: { field, oneOf: numbers } }] });
      out.push({ ...chart, transform: [...existing, { filter: { field, oneOf: asText } }] });
    }
  }
  for (const field of schema.columns) {
    if (schema.types[field] !== 'category' || !grounding.byField.has(field)) continue;
    const examples = schema.examples?.[field];
    if (!Array.isArray(examples)) continue;
    const named = examples.filter((value) => typeof value === 'string' && question.includes(value));
    if (named.length >= 2) out.push({ ...chart, transform: [...existing, { filter: { field, oneOf: named } }] });
  }
  return out;
}

/**
 * Axis edits beyond the legacy family:
 *
 * - a fieldless count channel takes a field (any unused column) and `sum`/`mean` combinations over
 *   unused quantitative columns (the legacy axis family skips a spec with no field);
 * - a fielded `y`/`theta` takes every other column with its current aggregate, and every
 *   quantitative column combined with `sum`/`mean` when those differ from the current aggregate;
 * - `x` swaps its field only when it carries no aggregate, because a raw `x` aggregate cannot equal
 *   a gold (the corpus keeps aggregates on y/theta/size/colour and the verifier refuses x).
 */
function axisEdits(chart: ChartDraft, encoding: Record<string, unknown>, schema: SchemaView): ChartDraft[] {
  const out: ChartDraft[] = [];
  const used = usedFieldsOf(encoding);
  for (const channel of ['y', 'theta'] as const) {
    const spec = encoding[channel];
    if (!isRecordLike(spec)) continue;
    const field = fieldOfSpec(spec);
    if (field === undefined) {
      // draftOf admits a record spec only when it names a field or an aggregate: this is a
      // fieldless count channel, and `fieldOfSpec` returned undefined.
      const others = schema.columns.filter((column) => !used.has(column));
      for (const column of others.slice(0, 3)) out.push(withSpec(chart, encoding, channel, { field: column }));
      const quantitative = others.filter((column) => schema.types[column] === 'quantitative').slice(0, 3);
      for (const column of quantitative) {
        for (const aggregate of ['sum', 'mean'] as const) out.push(withSpec(chart, encoding, channel, { field: column, aggregate }));
      }
      continue;
    }
    const aggregate = aggregateOfSpec(spec);
    for (const column of schema.columns) {
      if (column === field || used.has(column)) continue;
      const type = schema.types[column];
      if (type !== 'quantitative' && aggregate !== undefined) continue;
      out.push(withSpec(chart, encoding, channel, { ...spec, field: column }));
      if (type !== 'quantitative' || aggregate === 'count') continue;
      for (const next of ['sum', 'mean'] as const) {
        if (next !== aggregate) out.push(withSpec(chart, encoding, channel, { ...spec, field: column, aggregate: next }));
      }
    }
  }
  const x = encoding['x'];
  if (isRecordLike(x) && fieldOfSpec(x) !== undefined && aggregateOfSpec(x) === undefined) {
    const current = fieldOfSpec(x);
    for (const column of schema.columns) {
      if (column === current || used.has(column)) continue;
      out.push(withSpec(chart, encoding, 'x', { ...x, field: column }));
    }
  }
  return out;
}

/** One base chart with the rank it came from, already reduced to a draft. */
interface Base {
  readonly chart: ChartDraft;
  readonly encoding: Record<string, unknown>;
  readonly rank: number;
}

/**
 * Enumerate the widened pool for one question.
 *
 * The legacy pool comes first, capped at `POOL_MAX` or the requested cap when that is smaller. The
 * wide families then fill the remaining slots in the fixed order `add-colour`, `aggregate`, `bin`,
 * `timeUnit`, `sort`, `oneOf`, `axis`, each seeded from the model's own drafts (never from another
 * edit), deduplicated by signature and capped at `WIDE_POOL_MAX`. Unreadable drafts are skipped.
 */
export function enumerateWidePool(input: WidePoolInput): ChartCandidate[] {
  const max = input.max ?? WIDE_POOL_MAX;
  if (max <= 0) return [];
  const legacy = enumeratePool({
    charts: input.charts,
    schema: input.schema,
    grounding: input.grounding,
    max: Math.min(max, POOL_MAX),
  });
  const out: ChartCandidate[] = legacy.slice(0, max);
  if (out.length >= max) return out;
  const seen = new Set(out.map((entry) => entry.signature));
  const push = (chart: ChartDraft, source: CandidateSource, originRank: number): void => {
    if (out.length >= max) return;
    const signature = signatureOf(chart);
    if (seen.has(signature)) return;
    seen.add(signature);
    const id = `c_${createHash('sha1').update(signature).digest('hex').slice(0, 10)}`;
    out.push({ id, source, chart, signature, originRank });
  };
  const bases: Base[] = [];
  input.charts.forEach((chart, rank) => {
    const draft = draftOf(chart);
    if (draft === undefined) return;
    bases.push({ chart: draft, encoding: encodingOf(draft) as Record<string, unknown>, rank });
  });
  for (const base of bases) {
    const { chart, encoding, rank } = base;
    for (const next of addColour(chart, encoding, input.schema, input.grounding)) push(next, 'add-channel', rank);
    for (const next of aggregateEdits(chart, encoding, input.schema, input.grounding)) push(next, 'aggregate', rank);
    for (const next of binEdits(chart, encoding, input.schema)) push(next, 'transform', rank);
    for (const next of timeUnitEdits(chart, encoding, input.schema, input.question)) push(next, 'transform', rank);
    for (const next of sortEdits(chart, encoding, input.question)) push(next, 'transform', rank);
    for (const next of oneOfEdits(chart, input.schema, input.grounding, input.question)) push(next, 'filter', rank);
    for (const next of axisEdits(chart, encoding, input.schema)) push(next, 'axis', rank);
  }
  return out;
}
