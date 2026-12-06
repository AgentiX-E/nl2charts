/**
 * Frozen presentation port.
 *
 * A presentation adapter (e.g. a generative-UI host projection) translates this port
 * to and from host component props, tool specs and action specs. The port is frozen
 * here — at the bottom of the import graph — so the adapter and the host share one
 * vocabulary and a key rename is a single reviewed edit rather than a silent drift.
 *
 * `MARK_GROUPS` is derived from `SERIES_TYPES`, the single source of truth in this
 * package. It deliberately does not read `MARKS` from `chart`: `spec` sits below every
 * other package and may import none of them, so a build-time read of `chart` would
 * invert the layering. The `chart` package asserts that `MARKS` covers exactly
 * `SERIES_TYPES`, which is where the "no hand-written copy" guarantee is enforced
 * without breaking the dependency direction.
 */
import { FIELD_TYPES, SERIES_TYPES, THEMES } from './ir.js';
import type { ChartType, FieldType, Theme } from './ir.js';

/** How a series type relates to the data it draws. Keys are stable port identifiers. */
export const MARK_GROUPS = {
  /** One value per category, compared by length or area. */
  comparison: ['bar', 'pictorialBar', 'line', 'radar', 'parallel'],
  /** A part-to-whole or hierarchy reading. */
  composition: ['pie', 'treemap', 'sunburst', 'tree', 'funnel'],
  /** A relationship between two measures or points. */
  relationship: ['scatter', 'effectScatter', 'heatmap', 'lines', 'graph', 'sankey'],
  /** A distribution or a per-period range. */
  distribution: ['boxplot', 'candlestick', 'themeRiver'],
  /** A single value against a scale, or a map/geometry reading. */
  scalar: ['gauge', 'map', 'custom'],
} as const satisfies Readonly<Record<string, readonly ChartType[]>>;

/**
 * The provenance kind a rendered chart may carry. `sql` and `nl` are the two answer
 * paths; a graph answer reuses the same field so a host reads one shape for all three.
 */
export const PROVENANCE_PATHS = ['sql', 'nl'] as const;

/** The chart-port keys a host component receives; a subset of the ChartIR surface. */
export const CHART_PORT_KEYS = ['mark', 'title', 'encoding', 'theme'] as const;

/** The query-port keys an adapter accepts before it compiles a chart. */
export const QUERY_PORT_KEYS = ['metric', 'dimensions', 'grain', 'range', 'filters'] as const;

/** The action kinds a rendered card may expose back to the host. */
export const ACTION_PORT = ['navigate', 'submit', 'drilldown'] as const;

/**
 * The whole port as one frozen record. A host pins its adapter to `PRESENT_CONTRACT`
 * so a key added to the port is a reviewed change a golden test can see.
 */
export const PRESENT_CONTRACT = {
  fieldTypes: FIELD_TYPES,
  themes: THEMES,
  markGroups: MARK_GROUPS,
  chartPortKeys: CHART_PORT_KEYS,
  queryPortKeys: QUERY_PORT_KEYS,
  actionPort: ACTION_PORT,
} as const;

/** Every series type appears in exactly one mark group; a drift fails this check. */
export function markGroupsCoverAll(seriesTypes: readonly ChartType[] = SERIES_TYPES): boolean {
  const seen = new Set<string>();
  for (const group of Object.values(MARK_GROUPS)) {
    for (const mark of group) {
      if (seen.has(mark)) return false;
      seen.add(mark);
    }
  }
  return seriesTypes.every((mark) => seen.has(mark)) && seen.size === seriesTypes.length;
}

/**
 * Whether a props bag is free of data literals.
 *
 * A generative-UI host must name data by reference, never by value: the model may
 * choose a field, not write a number. This is the port-level predicate; the AST-level
 * guard that enforces it on a program lives in the adapter, because only the adapter
 * parses source. Numbers under `encoding` are the data contract and are allowed; a
 * bare number anywhere else in a data-bearing card is not.
 */
export function isNumericFreeProps(props: Readonly<Record<string, unknown>>): boolean {
  const dataBearing = 'data' in props || 'values' in props || 'rows' in props || 'mark' in props;
  if (!dataBearing) return true;
  const scan = (value: unknown, key: string): boolean => {
    if (key === 'encoding') return true;
    if (typeof value === 'number') return false;
    if (Array.isArray(value)) return value.every((item) => typeof item !== 'number');
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).every(([childKey, child]) => scan(child, childKey));
    }
    return true;
  };
  return Object.entries(props).every(([key, value]) => scan(value, key));
}

/** The closed field/theme vocabulary re-exported so an adapter imports one module. */
export const PORT_FIELD_TYPES: readonly FieldType[] = FIELD_TYPES;
export const PORT_THEMES: readonly Theme[] = THEMES;
