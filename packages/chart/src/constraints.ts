/**
 * Closed-form constraints over model-drafted Vega-Lite fragments.
 *
 * These rewrites are deterministic post-processing for a set of chart drafts a caller already
 * holds: they read the draft, the question and the table's field types, never a gold answer, and
 * they make no model call. Each one targets a structural face measured on the frozen nvBench 2.0
 * predictions (the `count-group-color` candidate was pre-registered and confirmed on four frozen
 * arms in round 391; see `docs/benchmarks.md`).
 *
 * The draft shape is the loose Vega-Lite fragment the Text2Viz arm asks a model for — an object
 * with `mark`, an `encoding` map and an optional `transform` list — rather than `ChartIR`, which
 * is the product's resolved chart and already chooses its own series channel. Keeping the rewrite
 * here lets the evaluation harness and any product caller share one implementation.
 */

/** One model-drafted chart fragment. `unknown` throughout: a draft is model output, not a schema. */
export type DraftChart = Readonly<Record<string, unknown>>;

/** Field name to type word (`category`, `quantitative`, `temporal`), as the table published it. */
export type DraftFieldTypes = Readonly<Record<string, string>>;

/** The closed-form constraints this module knows, in the order they are registered. */
export const CHART_CONSTRAINT_IDS = ['count-group-color', 'filter-literal-coercion', 'mark-from-encoding'] as const;

export type ChartConstraintId = (typeof CHART_CONSTRAINT_IDS)[number];

/** One constraint: an id, the face it targets, and the rewrite a draft either accepts or keeps. */
export interface ChartConstraint {
  readonly id: ChartConstraintId;
  readonly mechanism: string;
  /** The edited chart, or `undefined` when the trigger does not fire. */
  readonly apply: (chart: DraftChart, question: string, types: DraftFieldTypes) => DraftChart | undefined;
}

/**
 * The constraints the product path applies to a reply, in order.
 *
 * Only `count-group-color` was promoted: it cleared the pre-registered +2.0pp dev bar with a
 * separated paired interval on both dev arms and reproduced on both test arms. The other two stay
 * priced and below bar, callable by id but not applied by default. `filter-literal-coercion` was
 * priced in round 390 (+0.28pp / +0.14pp dev, +0.29pp / +0.10pp test) and re-priced in round 509
 * against the constrained baseline: chat dev +0.39pp with paired 95% CI [-0.02, 0.79], reasoner
 * dev +0.23pp [-0.18, 0.63], exploratory chat test +0.36pp [0.10, 0.69]. Both dev intervals
 * include zero, which is the side of the pre-registered gate that failed, so it stays unshipped.
 * `mark-from-encoding` sits at zero. The pool's `coerce` edit family in `core/pool.ts` imports
 * this module's rewrite rather than keeping a second copy.
 */
export const SHIPPED_CHART_CONSTRAINTS: readonly ChartConstraintId[] = ['count-group-color'];

/**
 * The column a question names, from the table's own fields.
 *
 * A field name is written `order_id` where the question says "orders": the tokens are matched on
 * their words, with a trailing-s removed as a stem. The best positive score wins and ties go to
 * the alphabetically first column, so two runs of the same input pick the same field.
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function encodingOf(chart: DraftChart): Record<string, unknown> | undefined {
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

/**
 * Add the missing colour grouping to a bar count chart.
 *
 * The corpus's grouped-count convention is `x: category, y: count, color: category`. When a reply
 * draws a `bar` with an `x` field and a `y` count and leaves `color` empty, and the question names
 * a remaining schema column, the grouping column is chosen by the question's own words.
 */
export function countGroupColor(chart: DraftChart, question: string, types: DraftFieldTypes): DraftChart | undefined {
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

/**
 * Parse numeric-string filter literals so they compare equal to the corpus's numeric literal.
 *
 * A filter written as `{"field": "n", "gte": "2"}` compares a number with a string and excludes
 * the row; the rewrite parses each supported literal that is a plain decimal number and leaves
 * everything else untouched.
 */
export function filterLiteralCoercion(chart: DraftChart): DraftChart | undefined {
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

/**
 * Repair the mark from the encoding grammar.
 *
 * A channel contract fixes the mark the grammar implies: `theta` is an arc, a count over `color`
 * between two unaggregated fields is a `rect` heat map, a temporal `x` with an aggregate or a bar
 * is a line, and two unaggregated quantitative axes are a point scatter.
 */
export function markFromEncoding(chart: DraftChart, types: DraftFieldTypes): DraftChart | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const x = encoding['x'];
  const y = encoding['y'];
  const color = encoding['color'];
  let mark: unknown = chart['mark'];
  const xSlot = isRecord(x) ? x : undefined;
  const ySlot = isRecord(y) ? y : undefined;
  const xField = xSlot !== undefined && typeof xSlot['field'] === 'string' ? xSlot['field'].toLowerCase() : undefined;
  const xKind = xField === undefined ? undefined : types[xField];
  if (encoding['theta'] !== undefined) mark = 'arc';
  else if (isRecord(color) && color['aggregate'] === 'count' && xSlot !== undefined && ySlot !== undefined
    && typeof xSlot['field'] === 'string' && typeof ySlot['field'] === 'string'
    && xSlot['aggregate'] === undefined && ySlot['aggregate'] === undefined) mark = 'rect';
  else if (xKind === 'temporal' && ySlot !== undefined && (ySlot['aggregate'] !== undefined || chart['mark'] === 'bar')) mark = 'line';
  else if (xSlot !== undefined && xSlot['aggregate'] === undefined && xKind === 'quantitative'
    && ySlot !== undefined && typeof ySlot['field'] === 'string'
    && types[ySlot['field'].toLowerCase()] === 'quantitative' && ySlot['aggregate'] === undefined) mark = 'point';
  return mark === chart['mark'] ? undefined : { ...chart, mark };
}

/** Every registered constraint, in order. */
export const CHART_CONSTRAINTS: readonly ChartConstraint[] = [
  {
    id: 'count-group-color',
    mechanism: 'Add the color grouping channel to a bar count chart from the question-named schema column.',
    apply: countGroupColor,
  },
  {
    id: 'filter-literal-coercion',
    mechanism: 'Parse numeric-string filter literals so they compare equal to the corpus numeric literal.',
    apply: (chart) => filterLiteralCoercion(chart),
  },
  {
    id: 'mark-from-encoding',
    mechanism: 'Set the mark the channel contract implies (theta/arc, count+color/rect, temporal/line, quantitative pair/point).',
    apply: (chart, _question, types) => markFromEncoding(chart, types),
  },
];

/** One constraint by id, refusing an id this module does not know. */
export function chartConstraint(id: ChartConstraintId): ChartConstraint {
  const found = CHART_CONSTRAINTS.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`unknown chart constraint ${String(id)}`);
  return found;
}

/** The chart after applying the named constraints in order, and which of them changed it. */
export function applyChartConstraints(
  chart: DraftChart,
  question: string,
  types: DraftFieldTypes,
  ids: readonly ChartConstraintId[] = SHIPPED_CHART_CONSTRAINTS,
): { readonly chart: DraftChart; readonly applied: readonly ChartConstraintId[] } {
  let current: DraftChart = chart;
  const applied: ChartConstraintId[] = [];
  for (const id of ids) {
    const next = chartConstraint(id).apply(current, question, types);
    if (next === undefined) continue;
    current = next;
    applied.push(id);
  }
  return { chart: current, applied };
}
