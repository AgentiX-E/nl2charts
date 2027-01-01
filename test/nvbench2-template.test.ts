import { describe, expect, it } from 'vitest';
import { chartTemplateOf, isTemplateChart } from '../eval/nvbench2/core/template.js';
import type { ChartDraft, SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales', 'profit', 'date'],
  types: { region: 'category', product: 'category', sales: 'quantitative', profit: 'quantitative', date: 'temporal' },
};

describe('chart template grammar', () => {
  it('accepts every legal gold shape and names its template', () => {
    const shapes: Array<[ChartDraft, string]> = [
      [{ mark: 'arc', encoding: { color: { field: 'region' }, theta: { aggregate: 'count' } } }, 'arc'],
      [{ mark: 'arc', encoding: { color: { field: 'region', sort: '-theta' }, theta: { field: 'sales', aggregate: 'mean' } } }, 'arc'],
      [{ mark: 'arc', encoding: { color: { field: 'product' }, theta: { field: 'profit' } } }, 'arc'],
      [{ mark: 'rect', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { field: 'product' }, color: { aggregate: 'count' } } }, 'rect'],
      [{ mark: 'rect', encoding: { x: { field: 'date', timeUnit: 'year' }, y: { field: 'sales', bin: { maxbins: 10 } }, color: { aggregate: 'count' } } }, 'rect'],
      [{ mark: 'boxplot', encoding: { x: { field: 'region' }, y: { field: 'sales' } } }, 'boxplot'],
      [{ mark: 'point', encoding: { x: { field: 'sales' }, y: { field: 'profit' } } }, 'point'],
      [{ mark: 'point', encoding: { x: { field: 'sales' }, y: { field: 'profit' }, color: { field: 'region' }, size: { field: 'sales', aggregate: 'mean' } } }, 'point'],
      [{ mark: 'point', encoding: { x: { field: 'sales' }, y: { field: 'profit' }, size: { aggregate: 'count' } } }, 'point'],
      [{ mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } }, 'xy'],
      [{ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' }, color: { field: 'product' } } }, 'xy'],
      [{ mark: 'bar', encoding: { x: { field: 'date', timeUnit: 'year' }, y: { field: 'sales' } } }, 'xy'],
      [{ mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'product' } } }, 'xy'],
    ];
    for (const [chart, template] of shapes) {
      expect(chartTemplateOf(chart, SCHEMA)).toBe(template);
      expect(isTemplateChart(chart, SCHEMA)).toBe(true);
    }
    // A list field takes its first entry, as the judge does.
    expect(isTemplateChart({ mark: 'line', encoding: { x: { field: ['region'] }, y: { aggregate: 'count' } } }, SCHEMA)).toBe(true);
  });

  it('rejects charts without an encoding record or with an unknown mark', () => {
    expect(isTemplateChart({ mark: 'bar' }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'bar', encoding: ['region'] }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'pie', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
  });

  it('rejects arc charts with the wrong channels, types or aggregates', () => {
    expect(isTemplateChart({ mark: 'arc', encoding: { color: { field: 'region' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'arc', encoding: { theta: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'arc', encoding: { color: { field: 'sales' }, theta: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'arc', encoding: { color: { field: 'region' }, theta: { aggregate: 'count' }, x: { field: 'region' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'arc', encoding: { color: { field: 'region' }, theta: { field: 'region' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'arc', encoding: { color: { field: 'region' }, theta: { field: 'sales', aggregate: 'count' } } }, SCHEMA)).toBe(false);
  });

  it('rejects rect charts unless both axes are raw fields and colour is a count', () => {
    const base = { x: { field: 'region' }, y: { field: 'product' }, color: { aggregate: 'count' } };
    expect(isTemplateChart({ mark: 'rect', encoding: { ...base, color: { field: 'product' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'rect', encoding: { ...base, x: { field: 'region', aggregate: 'mean' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'rect', encoding: { ...base, y: { field: 'product', aggregate: 'mean' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'rect', encoding: { ...base, size: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'rect', encoding: { ...base, color: { aggregate: 'count', field: 'product' } } }, SCHEMA)).toBe(false);
  });

  it('rejects boxplot charts with aggregates, colours or a missing axis', () => {
    expect(isTemplateChart({ mark: 'boxplot', encoding: { x: { field: 'region' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'boxplot', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'boxplot', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { field: 'product' } } }, SCHEMA)).toBe(false);
  });

  it('rejects point charts with aggregates, wrong types or unknown channels', () => {
    const base = { x: { field: 'sales' }, y: { field: 'profit' } };
    expect(isTemplateChart({ mark: 'point', encoding: { ...base, y: { field: 'profit', aggregate: 'sum' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'point', encoding: { ...base, color: { field: 'sales' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'point', encoding: { ...base, size: { field: 'sales' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'point', encoding: { ...base, size: { field: 'region', aggregate: 'sum' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'point', encoding: { ...base, theta: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'point', encoding: { ...base, shape: { field: 'region' } } }, SCHEMA)).toBe(false);
  });

  it('rejects xy charts with theta/size, aggregated axes, wrong colour types or unknown channels', () => {
    const base = { x: { field: 'region' }, y: { aggregate: 'count' } };
    expect(isTemplateChart({ mark: 'bar', encoding: { x: { field: 'sales', aggregate: 'mean' }, y: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'line', encoding: { ...base, y: { field: 'sales' }, size: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'bar', encoding: { ...base, color: { field: 'sales' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'bar', encoding: { ...base, y: { field: 'region', aggregate: 'sum' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'line', encoding: { ...base, shape: { field: 'region' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'line', encoding: { x: { field: 'ghost' }, y: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
    expect(isTemplateChart({ mark: 'line', encoding: { x: { sort: 'ascending' }, y: { aggregate: 'count' } } }, SCHEMA)).toBe(false);
  });
});
