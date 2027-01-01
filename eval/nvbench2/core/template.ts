/**
 * Chart-grammar templates: the structural shapes the nvBench 2.0 corpus uses.
 *
 * A chart in this corpus is one of five templates, and a chart outside every template cannot
 * match a gold answer. All 2,321 dev gold charts fit one of them exactly:
 *
 * - `arc`: `color` names a category field and `theta` is a count, an aggregated quantitative
 *   field, or a raw quantitative field;
 * - `rect`: `x` and `y` name raw fields and `color` is the cell count;
 * - `boxplot`: `x` and `y` name raw fields, with no colour, size or aggregate;
 * - `point`: raw `x`/`y`, optional category `color`, optional `size` count or quantitative
 *   aggregate;
 * - `xy` (bar and line): raw `x` and a count, aggregated or raw `y`, optional category `color`.
 *
 * Round 524 (the composed pool) uses this grammar as a candidate prior: a generated edit that
 * leaves the grammar is dropped before it takes a slot or a training row. Model-authored charts
 * are never judged by it, because the pool must always keep what the model wrote.
 */
import { aggregateOfSpec, encodingOf, fieldOfSpec } from './signature.js';
import type { ChartDraft, SchemaView } from './types.js';

/** The five chart templates, in validation order. */
export const CHART_TEMPLATE_NAMES = ['arc', 'rect', 'boxplot', 'point', 'xy'] as const;

export type ChartTemplateName = (typeof CHART_TEMPLATE_NAMES)[number];

/** Whether a field spec names a known schema column of the requested type (when one is given). */
function fieldOfType(spec: unknown, schema: SchemaView, type?: 'category' | 'quantitative'): string | undefined {
  const field = fieldOfSpec(spec);
  if (field === undefined) return undefined;
  const declared = schema.types[field];
  if (declared === undefined) return undefined;
  if (type !== undefined && declared !== type) return undefined;
  return field;
}

/** A raw field spec: a known column with no aggregate. */
function raw(spec: unknown, schema: SchemaView, type?: 'category' | 'quantitative'): boolean {
  return aggregateOfSpec(spec) === undefined && fieldOfType(spec, schema, type) !== undefined;
}

/** An aggregated field spec over a known quantitative column. */
function aggregated(spec: unknown, schema: SchemaView): boolean {
  const aggregate = aggregateOfSpec(spec);
  return aggregate !== undefined && aggregate !== 'count' && fieldOfType(spec, schema, 'quantitative') !== undefined;
}

/** A fieldless count spec. */
function counted(spec: unknown): boolean {
  return aggregateOfSpec(spec) === 'count' && fieldOfSpec(spec) === undefined;
}

/** A raw category field, the only colour encoding outside a rect heat map. */
function colourField(spec: unknown, schema: SchemaView): boolean {
  return raw(spec, schema, 'category');
}

/** The template name of a chart, or `undefined` when it falls outside the corpus grammar. */
export function chartTemplateOf(chart: ChartDraft, schema: SchemaView): ChartTemplateName | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const channels = Object.keys(encoding);
  const mark = chart['mark'];
  const x = encoding['x'];
  const y = encoding['y'];
  const theta = encoding['theta'];
  const color = encoding['color'];
  const size = encoding['size'];
  if (mark === 'arc') {
    return channels.length === 2 && color !== undefined && theta !== undefined
      && colourField(color, schema)
      && (counted(theta) || aggregated(theta, schema) || raw(theta, schema, 'quantitative'))
      ? 'arc'
      : undefined;
  }
  if (mark === 'rect') {
    return channels.length === 3 && x !== undefined && y !== undefined && color !== undefined
      && raw(x, schema) && raw(y, schema) && counted(color)
      ? 'rect'
      : undefined;
  }
  if (mark === 'boxplot') {
    return channels.length === 2 && x !== undefined && y !== undefined && raw(x, schema) && raw(y, schema)
      ? 'boxplot'
      : undefined;
  }
  if (mark === 'point') {
    const legal = channels.every((channel) => channel === 'x' || channel === 'y' || channel === 'color' || channel === 'size');
    return legal && x !== undefined && y !== undefined && theta === undefined && raw(x, schema) && raw(y, schema)
      && (color === undefined || colourField(color, schema))
      && (size === undefined || counted(size) || aggregated(size, schema))
      ? 'point'
      : undefined;
  }
  if (mark === 'bar' || mark === 'line') {
    const legal = channels.every((channel) => channel === 'x' || channel === 'y' || channel === 'color');
    return legal && x !== undefined && y !== undefined && theta === undefined && size === undefined
      && raw(x, schema) && (counted(y) || aggregated(y, schema) || raw(y, schema))
      && (color === undefined || colourField(color, schema))
      ? 'xy'
      : undefined;
  }
  return undefined;
}

/** Whether a chart fits one of the five corpus templates. */
export function isTemplateChart(chart: ChartDraft, schema: SchemaView): boolean {
  return chartTemplateOf(chart, schema) !== undefined;
}
