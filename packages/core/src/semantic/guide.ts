/**
 * Render a semantic model as a compact guide for a language model.
 *
 * This is the bridge between the semantic layer and a prompt: the definitions
 * a reviewer approved are restated in the words a model can read, deterministically
 * and without touching any data values. Masked columns never appear.
 */
import type { DimensionDef, ExpressionMetric, MetricDef, Predicate, SegmentDef, SemanticModel, SimpleMetric } from './model.js';

function literals(value: string | number | boolean | readonly (string | number)[] | undefined): string {
  if (Array.isArray(value)) return `(${value.map((entry) => literals(entry as string | number)).join(', ')})`;
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  return String(value);
}

function predicateText(predicate: Predicate): string {
  if (predicate.kind === 'aggregate') {
    const difference = `${predicate.aggregation}(${predicate.column}) - ${predicate.against}`;
    const left = predicate.absolute === true ? `abs(${difference})` : `(${difference})`;
    return `${left} ${predicate.op === '!=' ? '<>' : predicate.op} ${literals(predicate.value)}`;
  }
  if (predicate.op === 'is null' || predicate.op === 'is not null') return `${predicate.column} ${predicate.op}`;
  if (predicate.op === 'in') return `${predicate.column} in ${literals(predicate.value)}`;
  return `${predicate.column} ${predicate.op === '!=' ? '<>' : predicate.op} ${literals(predicate.value)}`;
}

function simpleFormula(metric: SimpleMetric | ExpressionMetric): string {
  const value =
    metric.kind === 'simple'
      ? metric.column
      : `date_diff('${metric.expression.unit}', ${metric.expression.from}, ${metric.expression.to})`;
  const filter = metric.filter && metric.filter.length > 0 ? ` filter ${metric.filter.map(predicateText).join(' and ')}` : '';
  return `${metric.aggregation}(${value})${filter} on ${metric.table}`;
}

function dimensionText(dimension: DimensionDef): string {
  if (dimension.kind === 'time') {
    const grain = dimension.grain ?? 'day';
    return `- ${dimension.name} = date_trunc('${grain}', ${dimension.table}.${dimension.column}) (time)`;
  }
  return `- ${dimension.name} = ${dimension.table}.${dimension.column} (categorical)`;
}

function metricText(metric: MetricDef): string {
  const head = metric.aliases && metric.aliases.length > 0 ? `${metric.name} (aliases: ${metric.aliases.join(', ')})` : metric.name;
  const rationale = metric.rationale !== undefined && metric.rationale.trim().length > 0 ? `; rationale: ${metric.rationale}` : '';
  switch (metric.kind) {
    case 'simple':
    case 'expression': {
      const details = [`grain ${metric.grain.join(', ')}`, metric.additivity];
      const time = metric.timeDimension === undefined ? '' : ` ordered by ${metric.timeDimension}`;
      return `- ${head} = ${simpleFormula(metric)}; ${details.join('; ')}${time}${rationale}`;
    }
    case 'ratio':
      return `- ${head} = ${metric.numerator} / ${metric.denominator}${rationale}`;
    case 'derived':
      return `- ${head} = ${metric.expr}${rationale}`;
    case 'cumulative': {
      const width = metric.frame === 'trailing' ? `trailing ${String(metric.window ?? 0)}` : 'unbounded';
      return `- ${head} = cumulative ${metric.input} over ${metric.orderBy} (${width})${rationale}`;
    }
    case 'offset':
      return `- ${head} = offset ${String(metric.offset)} of ${metric.input} along ${metric.orderBy} (negative is earlier)${rationale}`;
    case 'share':
      return `- ${head} = share of ${metric.input}: ${metric.input} divided by its total across the query${rationale}`;
    case 'conversion':
      return `- ${head} = conversion on ${metric.table}: count where ${metric.numerator.map(predicateText).join(' and ')} / count where ${metric.denominator.map(predicateText).join(' and ')}${rationale}`;
  }
}

const RULES = [
  'Answer with the declared metrics and dimensions; never invent an aggregation, a join or a filter.',
  'A ratio or derived metric is computed from its components; do not recompute it with ad-hoc arithmetic.',
  'A semi-additive or cumulative metric is evaluated only through the compiler: its window is part of the definition.',
  'A filter value is a value: quote strings, keep numbers numeric, and use the declared dimension names.',
  'Use a declared segment instead of restating its filter.',
  'A time dimension may be re-grained per query with timeGrain: day, month, quarter or year.',
  'An offset metric is the value of its input shifted along its dimension: select that dimension, and read negative offsets as earlier periods and positive offsets as later ones.',
  'A share metric divides its input by that input\'s total across the query: select the dimension that distributes the share, and never recompute it from partial sums.',
];

function maskedColumn(column: string, masked: ReadonlySet<string>): boolean {
  if (masked.has(column)) return true;
  if (column.includes('.')) return false;
  for (const entry of masked) {
    if (entry.endsWith(`.${column}`)) return true;
  }
  return false;
}

function touchesMasked(predicate: Predicate, masked: ReadonlySet<string>): boolean {
  if (predicate.kind === 'aggregate') {
    return maskedColumn(predicate.column, masked) || maskedColumn(predicate.against, masked);
  }
  return maskedColumn(predicate.column, masked);
}

function visibleSegments(model: SemanticModel, masked: ReadonlySet<string>): readonly SegmentDef[] {
  return (model.segments ?? []).filter(
    (segment) => segment.predicates.length > 0 && !segment.predicates.some((predicate) => touchesMasked(predicate, masked)),
  );
}

export function renderSemanticGuide(model: SemanticModel): string {
  const lines: string[] = [];
  lines.push(`# Semantic model: ${model.name}`, '');
  lines.push('Tables:');
  for (const table of model.tables) {
    const columns = table.columns.filter((column) => column.masked !== true).map((column) => `${column.name}: ${column.type}`);
    lines.push(`- ${table.name} (${columns.join(', ')})`);
    if (table.rls !== undefined && table.rls.length > 0) {
      lines.push(`  rls: ${table.rls.map(predicateText).join(' and ')}`);
    }
  }
  lines.push('', 'Relationships:');
  if (model.relationships.length === 0) lines.push('- none');
  for (const relationship of model.relationships) {
    lines.push(`- ${relationship.from}.${relationship.on.from} -> ${relationship.to}.${relationship.on.to} (${relationship.cardinality})`);
  }
  const masked = new Set<string>();
  for (const table of model.tables) {
    for (const column of table.columns) {
      if (column.masked === true) masked.add(`${table.name}.${column.name}`);
    }
  }
  const dimensions = model.dimensions.filter((dimension) => !masked.has(`${dimension.table}.${dimension.column}`));
  lines.push('', 'Dimensions:');
  if (dimensions.length === 0) lines.push('- none');
  for (const dimension of dimensions) lines.push(dimensionText(dimension));
  const segments = visibleSegments(model, masked);
  if (segments.length > 0) {
    lines.push('', 'Segments:');
    for (const segment of segments) {
      const description = segment.description !== undefined && segment.description.trim().length > 0 ? ` (${segment.description})` : '';
      lines.push(`- ${segment.name} = ${segment.predicates.map(predicateText).join(' and ')}${description}`);
    }
  }
  lines.push('', 'Metrics:');
  if (model.metrics.length === 0) lines.push('- none');
  for (const metric of model.metrics) lines.push(metricText(metric));
  lines.push('', 'Rules:');
  for (const rule of RULES) lines.push(`- ${rule}`);
  return lines.join('\n');
}
