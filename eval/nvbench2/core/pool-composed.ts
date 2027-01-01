/**
 * The composed candidate pool (round 524): the round-519 wide pool followed by a second wave of
 * structural edits, gated by the chart-grammar templates of `template.ts`.
 *
 * Round 523 closed the channel-basis lever: a 165-feature policy over the wide pool lifted the
 * dev champions to 36.60 / 40.45 F1@3, but the zero-call error decomposition still had 26-31% of
 * questions with no gold anywhere in the pool. Most of those golds differ from every model draft
 * on more than one face at once (a mark plus a channel, a channel plus an aggregate, a template
 * change such as bar to heat map), and the wide families seed only from the model's own drafts.
 * The second wave applies six deterministic edit families to every wide-pool candidate:
 *
 * 1. `add-colour` — a missing category colour, or the heat-map count colour on a rect;
 * 2. `aggregate` — count/sum/mean/raw rewrites of `y`, `theta` and an aggregated `x`, the rect
 *    colour count, and the raw category `y` deaggregation;
 * 3. `add-size` — the two aggregate forms of `size` on a point chart without one;
 * 4. `mark` — the other five supported marks on the same encoding;
 * 5. `drop-colour` — removes colour from a mark that does not need it;
 * 6. `reshape` — the canonical rect, arc, boxplot and point templates from the fields already on
 *    the chart.
 *
 * Every generated candidate must fit `isTemplateChart` before it takes a slot; model-authored
 * charts are always kept, because the pool must never discard what the model wrote. All 2,321 dev
 * gold charts pass the template gate (zero invalid), so the gate removes only candidates that
 * cannot match any gold. Deduplication is by semantic signature and the ceiling is
 * `COMPOSED_POOL_MAX` (120). The superfamily keeps the wide pool's fixed order rather than
 * sorting by score, so enumeration stays replayable byte for byte.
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
import { enumerateWidePool, WIDE_POOL_MAX } from './pool-wide.js';
import { aggregateOfSpec, encodingOf, fieldOfSpec, isRecordLike, signatureOf } from './signature.js';
import { rankedFields } from './intent.js';
import { isTemplateChart } from './template.js';

/** Ceiling of the composed pool: the template-gated wide pool plus the second-wave families. */
export const COMPOSED_POOL_MAX = 120;

/** The input of the composed pool, identical to the wide pool's input. */
export interface ComposedPoolInput {
  readonly charts: readonly ChartDraft[];
  readonly schema: SchemaView;
  readonly grounding: GroundingMap;
  readonly question: string;
  readonly max?: number;
}

type Spec = Record<string, unknown>;

/** A draft with one channel's spec replaced, leaving the other channels and the transform alone. */
function withSpec(chart: ChartDraft, encoding: Spec, channel: string, spec: Spec): ChartDraft {
  return { ...chart, encoding: { ...encoding, [channel]: spec } };
}

/** The fields a draft names, so an added or swapped field never duplicates a channel's field. */
function usedFieldsOf(encoding: Spec): Set<string> {
  const used = new Set<string>();
  for (const channel of CHANNELS) {
    const field = fieldOfSpec(encoding[channel]);
    if (field !== undefined) used.add(field);
  }
  return used;
}

/** A missing colour: unused category fields best grounded first, plus the rect cell count. */
function addColourVariants(chart: ChartDraft, encoding: Spec, schema: SchemaView, grounding: GroundingMap): ChartDraft[] {
  if (encoding['color'] !== undefined) return [];
  const used = usedFieldsOf(encoding);
  const out: ChartDraft[] = [];
  for (const field of rankedFields(schema, grounding, 'color')) {
    if (!used.has(field)) out.push(withSpec(chart, encoding, 'color', { field }));
  }
  if (chart['mark'] === 'rect') out.push(withSpec(chart, encoding, 'color', { aggregate: 'count' }));
  return out;
}

/** `size` on a point chart: the count form plus sum and mean over every unused quantitative column. */
function addSizeVariants(chart: ChartDraft, encoding: Spec, schema: SchemaView): ChartDraft[] {
  if (encoding['size'] !== undefined || chart['mark'] !== 'point') return [];
  const used = usedFieldsOf(encoding);
  const out: ChartDraft[] = [withSpec(chart, encoding, 'size', { aggregate: 'count' })];
  for (const column of schema.columns) {
    if (used.has(column) || schema.types[column] !== 'quantitative') continue;
    for (const aggregate of ['sum', 'mean'] as const) {
      out.push(withSpec(chart, encoding, 'size', { field: column, aggregate }));
    }
  }
  return out;
}

/** The aggregate rewrites of one chart: y/theta, an aggregated x, a rect count colour and raw y. */
function aggregateVariants(chart: ChartDraft, encoding: Spec, schema: SchemaView): ChartDraft[] {
  const out: ChartDraft[] = [];
  const push = (channel: string, spec: Spec): void => {
    const current = encoding[channel];
    if (isRecordLike(current) && JSON.stringify(current) === JSON.stringify(spec)) return;
    out.push(withSpec(chart, encoding, channel, spec));
  };
  for (const channel of ['y', 'theta'] as const) {
    const spec = encoding[channel];
    if (!isRecordLike(spec)) continue;
    if (aggregateOfSpec(spec) !== 'count') {
      const count: Spec = { ...spec, aggregate: 'count' };
      delete count['field'];
      push(channel, count);
    }
    for (const column of schema.columns) {
      if (schema.types[column] !== 'quantitative') continue;
      push(channel, { field: column, aggregate: 'sum' });
      push(channel, { field: column, aggregate: 'mean' });
      const raw: Spec = { ...spec, field: column };
      delete raw['aggregate'];
      push(channel, raw);
    }
  }
  const x = encoding['x'];
  if (isRecordLike(x) && aggregateOfSpec(x) !== undefined) {
    for (const column of schema.columns) {
      const raw: Spec = { ...x, field: column };
      delete raw['aggregate'];
      push('x', raw);
    }
  }
  const color = encoding['color'];
  if (chart['mark'] === 'rect' && isRecordLike(color) && aggregateOfSpec(color) !== 'count') {
    push('color', { aggregate: 'count' });
  }
  const y = encoding['y'];
  if (isRecordLike(y) && aggregateOfSpec(y) !== undefined) {
    for (const column of schema.columns) {
      if (schema.types[column] === 'quantitative') continue;
      const raw: Spec = { ...y, field: column };
      delete raw['aggregate'];
      push('y', raw);
    }
  }
  return out;
}

/** The other five marks on the same encoding; the template gate keeps only grammatical ones. */
function markVariants(chart: ChartDraft): ChartDraft[] {
  const out: ChartDraft[] = [];
  for (const mark of ['bar', 'line', 'point', 'rect', 'arc', 'boxplot'] as const) {
    if (chart['mark'] !== mark) out.push({ ...chart, mark });
  }
  return out;
}

/** Removes colour from a mark that does not need one; rect and arc are never stripped. */
function dropColourVariants(chart: ChartDraft, encoding: Spec): ChartDraft[] {
  if (encoding['color'] === undefined || chart['mark'] === 'rect' || chart['mark'] === 'arc') return [];
  const next = { ...encoding };
  delete next['color'];
  return [{ ...chart, encoding: next }];
}

/** Canonical rect, arc, boxplot and point templates built from a chart's existing fields. */
function reshapeVariants(chart: ChartDraft, encoding: Spec, schema: SchemaView): ChartDraft[] {
  const out: ChartDraft[] = [];
  const x = encoding['x'];
  const y = encoding['y'];
  const color = encoding['color'];
  const xField = fieldOfSpec(x);
  const yField = fieldOfSpec(y);
  const colorField = fieldOfSpec(color);
  if (xField !== undefined && yField !== undefined && chart['mark'] !== 'rect') {
    const xNext: Spec = { ...(isRecordLike(x) ? x : {}) };
    delete xNext['aggregate'];
    xNext['field'] = xField;
    const yNext: Spec = { ...(isRecordLike(y) ? y : {}) };
    delete yNext['aggregate'];
    yNext['field'] = yField;
    out.push({ ...chart, mark: 'rect', encoding: { ...encoding, x: xNext, y: yNext, color: { aggregate: 'count' } } });
  }
  const category = colorField !== undefined && schema.types[colorField] === 'category'
    ? colorField
    : xField !== undefined && schema.types[xField] === 'category'
      ? xField
      : undefined;
  if (category !== undefined && isRecordLike(y) && chart['mark'] !== 'arc') {
    const theta: Spec = { ...y };
    if (aggregateOfSpec(y) === 'count') delete theta['field'];
    out.push({ ...chart, mark: 'arc', encoding: { theta, color: { field: category } } });
  }
  if (xField !== undefined && yField !== undefined && chart['mark'] !== 'boxplot') {
    out.push({ ...chart, mark: 'boxplot', encoding: { x: { field: xField }, y: { field: yField } } });
  }
  if (xField !== undefined && yField !== undefined && chart['mark'] !== 'point') {
    const pointColor = colorField === undefined ? {} : { color: { field: colorField } };
    out.push({ ...chart, mark: 'point', encoding: { x: { field: xField }, y: { field: yField }, ...pointColor } });
  }
  return out;
}

/** The second-wave families in their fixed order. */
const COMPOSED_FAMILIES = ['add-colour', 'aggregate', 'add-size', 'mark', 'drop-colour', 'reshape'] as const;
type ComposedFamily = (typeof COMPOSED_FAMILIES)[number];

/** One generated variant: the chart it rewrites and the source indicator it carries. */
interface ComposedVariant {
  readonly chart: ChartDraft;
  readonly source: CandidateSource;
}

/** All variants one family produces from one draft, with the family's source indicator. */
function familyVariantsOf(
  family: ComposedFamily,
  draft: ChartDraft,
  encoding: Spec,
  schema: SchemaView,
  grounding: GroundingMap,
): ComposedVariant[] {
  if (family === 'add-colour') {
    return addColourVariants(draft, encoding, schema, grounding).map((chart) => ({ chart, source: 'add-channel' as const }));
  }
  if (family === 'aggregate') {
    return aggregateVariants(draft, encoding, schema).map((chart) => ({ chart, source: 'aggregate' as const }));
  }
  if (family === 'add-size') {
    return addSizeVariants(draft, encoding, schema).map((chart) => ({ chart, source: 'add-channel' as const }));
  }
  if (family === 'mark') {
    return markVariants(draft).map((chart) => ({ chart, source: 'shape' as const }));
  }
  if (family === 'drop-colour') {
    return dropColourVariants(draft, encoding).map((chart) => ({ chart, source: 'shape' as const }));
  }
  return reshapeVariants(draft, encoding, schema).map((chart) => ({ chart, source: 'shape' as const }));
}

/** One family's queued variant: the chart, its source and the rank of the wide candidate it rewrites. */
interface QueuedVariant extends ComposedVariant {
  readonly rank: number;
}

/**
 * Enumerate the composed pool for one question.
 *
 * The template-gated wide pool comes first, in its original order; model candidates are always
 * kept. The second-wave families then fill the remaining slots, seeded from every wide candidate
 * (so a composed edit can combine with any first-wave family), gated by `isTemplateChart` and
 * deduplicated by signature. Slots are dealt round-robin across the six families in the fixed order
 * `add-colour`, `aggregate`, `add-size`, `mark`, `drop-colour`, `reshape`, each family serving its
 * wide candidates in rank order: a family with plenty of variants can never starve the structural
 * families of slots, which a family-major fill would do on rich schemas. Structure edits carry the
 * `shape` source; colour and size additions carry `add-channel`; aggregate edits carry `aggregate`.
 */
export function enumerateComposedPool(input: ComposedPoolInput): ChartCandidate[] {
  const max = Math.min(input.max ?? COMPOSED_POOL_MAX, COMPOSED_POOL_MAX);
  if (max <= 0) return [];
  const base = enumerateWidePool({
    charts: input.charts,
    schema: input.schema,
    grounding: input.grounding,
    question: input.question,
    max: Math.min(max, WIDE_POOL_MAX),
  });
  const out: ChartCandidate[] = base
    .filter((entry) => entry.source === 'model' || isTemplateChart(entry.chart, input.schema))
    .slice(0, max);
  if (out.length >= max) return out;
  const seen = new Set(out.map((entry) => entry.signature));
  const push = (variant: QueuedVariant): boolean => {
    if (!isTemplateChart(variant.chart, input.schema)) return false;
    const signature = signatureOf(variant.chart);
    if (seen.has(signature)) return false;
    seen.add(signature);
    const id = `c_${createHash('sha1').update(signature).digest('hex').slice(0, 10)}`;
    out.push({ id, source: variant.source, chart: variant.chart, signature, originRank: variant.rank });
    return true;
  };
  // Every wide candidate is already a normalized draft with a record encoding and an origin rank,
  // so the second wave reads them directly instead of re-validating each one.
  const bases = base.map((entry) => ({
    chart: entry.chart,
    encoding: encodingOf(entry.chart) as Spec,
    rank: entry.originRank as number,
  }));
  const queues = COMPOSED_FAMILIES.map((family) => ({
    variants: bases.flatMap(({ chart, encoding, rank }) =>
      familyVariantsOf(family, chart, encoding, input.schema, input.grounding).map((variant) => ({ ...variant, rank }))),
  }));
  for (let progress = true; progress && out.length < max; ) {
    progress = false;
    for (const queue of queues) {
      if (out.length >= max) break;
      for (let variant = queue.variants.shift(); variant !== undefined; variant = queue.variants.shift()) {
        if (!push(variant)) continue;
        progress = true;
        break;
      }
    }
  }
  return out;
}
