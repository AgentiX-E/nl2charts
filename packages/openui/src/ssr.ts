/**
 * Server-side rendering, without the renderer.
 *
 * The adapter may not depend on a charting runtime: `openui` is a translation layer, and pulling
 * ECharts into it would put a browser library in the dependency graph of every host that only
 * wants an A2UI projection. So the renderer arrives as a function. What this module owns is the
 * three things that must be identical wherever the drawing happens:
 *
 * - `normalizeOption` — one canonical form, so a snapshot taken in CI and a snapshot taken in a
 *   test compare structures rather than key order;
 * - `optionToSvg` — the call, with the renderer's failure turned into a named refusal instead of
 *   a half-rendered string;
 * - `dataFromOption` — the reverse read, so a test can ask a compiled option *what numbers it
 *   carries* and check them against the result set rather than trusting that the compiler kept
 *   them straight.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/** What a host that owns a renderer must supply. Synchronous, because SSR is synchronous. */
export type Renderer = (option: unknown) => string;

/**
 * A canonical form of a chart option: object keys sorted, `undefined` folded to `null`.
 *
 * Key order is a property of the object literal that built it, not of the chart, so two options
 * that draw the same thing would hash differently if the compiler reordered two fields. Sorting
 * removes that source of false drift; `undefined` becomes `null` because a missing key and an
 * explicit `undefined` are the same absence once the option crosses a JSON boundary.
 */
export function normalizeOption(option: unknown): unknown {
  if (option === undefined) return null;
  if (Array.isArray(option)) return option.map((item) => normalizeOption(item));
  if (typeof option === 'object' && option !== null) {
    const record = option as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) normalized[key] = normalizeOption(record[key]);
    return normalized;
  }
  return option;
}

/**
 * Render an option to SVG through the injected renderer.
 *
 * An empty string is a refusal, not a chart: a renderer that returns nothing has failed in a way
 * that a caller would otherwise pass on as an empty `<div>`, and an empty chart is the one output
 * that looks like a rendering bug rather than an error.
 */
export function optionToSvg(option: unknown, render: Renderer): string {
  let svg: string;
  try {
    svg = render(normalizeOption(option));
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', `the renderer refused the option: ${(error as Error).message}`, error);
  }
  if (svg.trim().length === 0) {
    throw toNl2ChartsError('NL2C_E_ENGINE_FAILED', 'the renderer returned an empty chart');
  }
  return svg;
}

interface SeriesLike {
  readonly type?: unknown;
  readonly data?: unknown;
}

function seriesOf(option: unknown): readonly SeriesLike[] {
  if (typeof option !== 'object' || option === null) return [];
  const series = (option as Record<string, unknown>)['series'];
  if (Array.isArray(series)) return series as readonly SeriesLike[];
  return typeof series === 'object' && series !== null ? [series as SeriesLike] : [];
}

/**
 * The rows a dataset carries, in the shape the compiler wrote them.
 *
 * The first version of this function read `series[].data` and nothing else, which was wrong for
 * the compiler this repository ships: `compileToECharts` emits `dataset.source`, so every
 * compiled option reported "carries no data" and the provenance check that calls this would have
 * passed on a chart whose numbers came from nowhere. A record row is flattened in key order,
 * which is the order the dataset itself uses.
 */
function datasetRows(option: unknown): readonly (readonly unknown[])[] {
  if (typeof option !== 'object' || option === null) return [];
  const dataset = (option as Record<string, unknown>)['dataset'];
  const source = typeof dataset === 'object' && dataset !== null ? (dataset as Record<string, unknown>)['source'] : undefined;
  if (!Array.isArray(source)) return [];
  return source.map((row) => (Array.isArray(row) ? row : typeof row === 'object' && row !== null ? Object.values(row) : [row]));
}

/**
 * The data a compiled option carries, read back as rows.
 *
 * `dataset.source` first, then `series[].data`: the compiler may put the rows either place, and a
 * reader that only knew one of them would report an empty chart for a full one.
 */
export function dataFromOption(option: unknown): readonly (readonly unknown[])[] {
  const dataset = datasetRows(option);
  if (dataset.length > 0) return dataset;
  return seriesOf(option).map((series) => (Array.isArray(series.data) ? series.data : []));
}

/** Whether the option carries any value at all. */
export function optionCarriesData(option: unknown): boolean {
  return dataFromOption(option).some((row) => row.length > 0);
}
