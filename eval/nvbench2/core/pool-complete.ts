/**
 * The completed candidate pool (round 533): the round-524 composed pool plus a third wave that
 * completes the two channels the composed wave only offers from grounded columns, and an optional
 * fourth wave that synthesizes the filters the pool's single-face families cannot reach.
 *
 * Zero-call diagnosis over the composed pool (chat-dev oracle 617/750 = 82.27%) found the missing
 * golds concentrate in two cold regions:
 *
 * - a colour or size the composed family never offers because the field is ungrounded (a
 *   scatter's colour on `player_id`, a point's `size: {aggregate: "count"}` or `size: sum`), while
 *   the chart template accepts any category colour and any quantitative size; and
 * - a filter that differences the gold from a pool candidate only in `transform` (50 of 133
 *   missing chat-dev questions): comparison cues on another grounded column, `range` filters for
 *   "between A and B", and `oneOf` lists from column example values or numeric lists the question
 *   states.
 *
 * Every candidate is a pure rewrite of a pool draft and must pass `isTemplateChart`; model charts
 * are always kept. Wave 3 deals two families round-robin, `colour-any` then `size-any`, seeded by
 * every composed candidate (one family can never starve the other). Wave 4 (`filters: true`) walks
 * the completed candidates in order and adds every synthesized filter both appended to the base's
 * existing transform and as the base's sole transform (golds are clean charts that often drop the
 * model's own filter). Deduplication is by semantic signature and the ceilings are
 * `COMPLETE_POOL_MAX` (200) and `COMPLETE_FILTER_POOL_MAX` (260). Colour and size edits carry the
 * existing `add-channel` source; filter edits carry `filter`, so the feature vector and frozen
 * policies read the new candidates without a new indicator.
 */
import { createHash } from 'node:crypto';
import {
  CHANNELS,
  type CandidateSource,
  type ChartCandidate,
  type ChartDraft,
  type GroundingMap,
  type SchemaView,
} from './types.js';
import { COMPOSED_POOL_MAX, enumerateComposedPool, type ComposedPoolInput } from './pool-composed.js';
import { encodingOf, fieldOfSpec, signatureOf } from './signature.js';
import { normalizeText, tokensOf } from './intent.js';
import { isTemplateChart } from './template.js';

/** Ceiling of the completed pool: the composed pool plus the third wave. */
export const COMPLETE_POOL_MAX = 200;

/** Ceiling with the fourth filter wave enabled. */
export const COMPLETE_FILTER_POOL_MAX = 260;

/** Input of the completed pool: the composed input plus the filter-wave switch. */
export interface CompletePoolInput extends ComposedPoolInput {
  readonly filters?: boolean;
}

type Spec = Record<string, unknown>;

/** A generated variant, its source indicator and the rank of the composed candidate it rewrites. */
interface Variant {
  readonly chart: ChartDraft;
  readonly source: CandidateSource;
  readonly rank: number;
}

/** The fields a draft names, so an added channel never duplicates another channel's field. */
function usedFieldsOf(encoding: Spec): Set<string> {
  const used = new Set<string>();
  for (const channel of CHANNELS) {
    const field = fieldOfSpec(encoding[channel]);
    if (field !== undefined) used.add(field);
  }
  return used;
}

/** Colour on any mark that lacks it, offered from every unused category column regardless of grounding. */
function colourAnyVariants(chart: ChartDraft, encoding: Spec, schema: SchemaView): ChartDraft[] {
  if (encoding['color'] !== undefined) return [];
  const used = usedFieldsOf(encoding);
  const out: ChartDraft[] = [];
  for (const column of schema.columns) {
    if (used.has(column) || schema.types[column] !== 'category') continue;
    out.push({ ...chart, encoding: { ...encoding, color: { field: column } } });
  }
  return out;
}

/** Size on a point chart without one: count plus sum and mean over every unused quantitative column. */
function sizeAnyVariants(chart: ChartDraft, encoding: Spec, schema: SchemaView): ChartDraft[] {
  if (encoding['size'] !== undefined || chart['mark'] !== 'point') return [];
  const used = usedFieldsOf(encoding);
  const out: ChartDraft[] = [{ ...chart, encoding: { ...encoding, size: { aggregate: 'count' } } }];
  for (const column of schema.columns) {
    if (used.has(column) || schema.types[column] !== 'quantitative') continue;
    for (const aggregate of ['sum', 'mean'] as const) {
      out.push({ ...chart, encoding: { ...encoding, size: { field: column, aggregate } } });
    }
  }
  return out;
}

/** The numeric lists a question states ("2, 7 or 9"), as numbers; undefined when none has length >= 2. */
function numericListOf(question: string): number[] | undefined {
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
 * Every filter the fourth wave offers, in a fixed order: the comparison cues of the grounding on
 * each grounded quantitative column; a `range` for "between A and B" over grounded quantitative
 * columns; a `oneOf` from the column's example values whose normalised text the question names
 * (two or more); and a numeric-list `oneOf` on every grounded category or quantitative column, in
 * both number and text form.
 */
export function synthesizedFiltersOf(question: string, schema: SchemaView, grounding: GroundingMap): Spec[] {
  const out: Spec[] = [];
  const seen = new Set<string>();
  const add = (filter: Spec): void => {
    const key = JSON.stringify(filter);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(filter);
  };
  const quantitativeGrounded = schema.columns
    .filter((column) => grounding.byField.has(column) && schema.types[column] === 'quantitative');
  for (const cue of grounding.cues.filters) {
    for (const column of quantitativeGrounded) add({ field: column, [cue.op]: cue.value });
  }
  for (const match of question.matchAll(/between\s+(-?\d+(?:\.\d+)?)\s+and\s+(-?\d+(?:\.\d+)?)/gi)) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    if (!Number.isFinite(first) || !Number.isFinite(second)) continue;
    for (const column of quantitativeGrounded) {
      add({ field: column, range: [Math.min(first, second), Math.max(first, second)] });
    }
  }
  const normalizedQuestion = ` ${normalizeText(question)} `;
  const questionTokens = new Set(tokensOf(question));
  for (const column of schema.columns) {
    const examples = schema.examples?.[column];
    if (!Array.isArray(examples)) continue;
    const matched: (string | number)[] = [];
    for (const value of examples) {
      if (typeof value === 'string') {
        const normalized = normalizeText(value);
        if (normalized.length >= 3 && normalizedQuestion.includes(` ${normalized} `)) matched.push(value);
      } else if (typeof value === 'number' && questionTokens.has(String(value))) {
        matched.push(value);
      }
    }
    if (matched.length >= 2) add({ field: column, oneOf: matched });
  }
  const numbers = numericListOf(question);
  if (numbers !== undefined) {
    for (const column of schema.columns) {
      if (!grounding.byField.has(column)) continue;
      const type = schema.types[column];
      if (type !== 'category' && type !== 'quantitative') continue;
      add({ field: column, oneOf: numbers });
      add({ field: column, oneOf: numbers.map(String) });
    }
  }
  return out;
}

/** The two third-wave families, in their fixed order. */
const COMPLETE_FAMILIES = ['colour-any', 'size-any'] as const;

/** The variants one third-wave family produces from one composed candidate. */
function familyVariantsOf(
  family: (typeof COMPLETE_FAMILIES)[number],
  chart: ChartDraft,
  encoding: Spec,
  schema: SchemaView,
): Variant[] {
  if (family === 'colour-any') {
    return colourAnyVariants(chart, encoding, schema).map((next) => ({ chart: next, source: 'add-channel', rank: 0 }));
  }
  return sizeAnyVariants(chart, encoding, schema).map((next) => ({ chart: next, source: 'add-channel', rank: 0 }));
}

/**
 * Enumerate the completed pool for one question.
 *
 * The composed pool comes first in its own order (cap `COMPOSED_POOL_MAX`); the third wave fills
 * to 200 round-robin across `colour-any` and `size-any` seeded by every composed candidate, then
 * the fourth wave fills to 260 when `filters` is true. Both generated waves are gated by
 * `isTemplateChart` and deduplicated by signature; a candidate equal to an existing one costs no
 * slot. The output is deterministic and every non-model candidate inside the grammar.
 */
export function enumerateCompletePool(input: CompletePoolInput): ChartCandidate[] {
  const filters = input.filters === true;
  const ceiling = filters ? COMPLETE_FILTER_POOL_MAX : COMPLETE_POOL_MAX;
  const max = Math.min(input.max ?? ceiling, ceiling);
  if (max <= 0) return [];
  const composedMax = Math.min(max, COMPOSED_POOL_MAX);
  const base = enumerateComposedPool({ ...input, max: composedMax });
  const out: ChartCandidate[] = base.slice(0, max);
  if (out.length >= max) return out;
  const completeCeiling = Math.min(max, COMPLETE_POOL_MAX);
  const seen = new Set(out.map((entry) => entry.signature));
  const push = (chart: ChartDraft, source: CandidateSource, rank: number | undefined): boolean => {
    if (!isTemplateChart(chart, input.schema)) return false;
    const signature = signatureOf(chart);
    if (seen.has(signature)) return false;
    seen.add(signature);
    const id = `c_${createHash('sha1').update(signature).digest('hex').slice(0, 10)}`;
    out.push({ id, source, chart, signature, originRank: rank });
    return true;
  };
  const bases = base.map((entry) => ({
    chart: entry.chart,
    encoding: encodingOf(entry.chart) as Spec,
    rank: entry.originRank as number,
  }));
  const queues = COMPLETE_FAMILIES.map((family) => ({
    variants: bases.flatMap(({ chart, encoding, rank }) =>
      familyVariantsOf(family, chart, encoding, input.schema).map((variant) => ({ ...variant, rank }))),
  }));
  for (let progress = true; progress && out.length < completeCeiling; ) {
    progress = false;
    for (const queue of queues) {
      if (out.length >= completeCeiling) break;
      for (let variant = queue.variants.shift(); variant !== undefined; variant = queue.variants.shift()) {
        if (!push(variant.chart, variant.source, variant.rank)) continue;
        progress = true;
        break;
      }
    }
  }
  if (!filters || out.length >= max) return out;
  const filtersList = synthesizedFiltersOf(input.question, input.schema, input.grounding);
  for (const baseEntry of [...out]) {
    if (out.length >= max) break;
    const existing = Array.isArray(baseEntry.chart['transform']) ? baseEntry.chart['transform'] : [];
    for (const filter of filtersList) {
      if (out.length >= max) break;
      push({ ...baseEntry.chart, transform: [...existing, { filter }] }, 'filter', baseEntry.originRank);
      if (out.length >= max) break;
      push({ ...baseEntry.chart, transform: [{ filter }] }, 'filter', baseEntry.originRank);
    }
  }
  return out;
}
