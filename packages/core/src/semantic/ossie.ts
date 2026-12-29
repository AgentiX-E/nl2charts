/**
 * Apache Ossie 0.1.1 interchange adapter.
 *
 * Ossie standardises definition, not evaluation: it has no grain, additivity,
 * filter, window or snapshot semantics. The standard fields therefore carry
 * everything an Ossie consumer can read — datasets, fields, relationships and
 * dialect expressions — and the evaluation semantics travel in `x-nl2charts-*`
 * payloads inside `custom_extensions`, the only extension slot the 0.1.1 schema
 * allows. Importing a metric that arrives without that payload is refused
 * rather than guessed, because a wrong grain is a silently wrong number.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type {
  Aggregation,
  ColumnDef,
  ColumnPredicate,
  DimensionDef,
  ExpressionMetric,
  MetricDef,
  Predicate,
  RelationshipDef,
  ResolvedPredicate,
  SegmentDef,
  SemanticModel,
  SimpleMetric,
  TableDef,
} from './model.js';
import { dimensionColumns, dimensionExpression, dimensionOf, joinPath, metricOf, resolvePredicate } from './model.js';
import type { MetricExprAst } from './expr.js';
import { parseMetricExpr, refsOf } from './expr.js';
import { renderDimensionExpr } from './dimension-expr.js';
import { renderPredicate } from './render.js';

export const OSSIE_VERSION = '0.1.1';

/** Marker key inside the extension payload; its value is the payload version. */
export const NL2CHARTS_EXTENSION = 'x-nl2charts-schema';

const PAYLOAD_VERSION = 1;
const EXTENSION_VENDOR = 'COMMON';

export type OssieDialect = 'ANSI_SQL' | 'SNOWFLAKE' | 'MDX' | 'TABLEAU' | 'DATABRICKS' | 'MAQL';

export interface OssieDialectExpression {
  readonly dialect: OssieDialect;
  readonly expression: string;
}

export interface OssieExpression {
  readonly dialects: readonly OssieDialectExpression[];
}

export type OssieAIContext = string | Readonly<Record<string, unknown>>;

export interface OssieCustomExtension {
  readonly vendor_name: string;
  readonly data: string;
}

export interface OssieField {
  readonly name: string;
  readonly expression: OssieExpression;
  readonly dimension?: { readonly is_time: boolean };
  readonly label?: string;
  readonly description?: string;
  readonly ai_context?: OssieAIContext;
  readonly custom_extensions?: readonly OssieCustomExtension[];
}

export interface OssieDataset {
  readonly name: string;
  readonly source: string;
  readonly primary_key?: readonly string[];
  readonly unique_keys?: readonly (readonly string[])[];
  readonly description?: string;
  readonly ai_context?: OssieAIContext;
  readonly fields?: readonly OssieField[];
  readonly custom_extensions?: readonly OssieCustomExtension[];
}

export interface OssieRelationship {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly from_columns: readonly string[];
  readonly to_columns: readonly string[];
  readonly custom_extensions?: readonly OssieCustomExtension[];
}

export interface OssieMetric {
  readonly name: string;
  readonly expression: OssieExpression;
  readonly description?: string;
  readonly ai_context?: OssieAIContext;
  readonly custom_extensions?: readonly OssieCustomExtension[];
}

/** One model definition, as stored under `semantic_model` in an Ossie document. */
export interface OssieSemanticModel {
  readonly name: string;
  readonly description?: string;
  readonly ai_context?: OssieAIContext;
  readonly datasets: readonly OssieDataset[];
  readonly relationships?: readonly OssieRelationship[];
  readonly metrics?: readonly OssieMetric[];
  readonly custom_extensions?: readonly OssieCustomExtension[];
}

/** The 0.1.1 document envelope: a version and one or more semantic models. */
export interface OssieDocument {
  readonly version: string;
  readonly dialects?: readonly OssieDialect[];
  readonly vendors?: readonly string[];
  readonly semantic_model: readonly OssieSemanticModel[];
}

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function customExtension(payload: Readonly<Record<string, unknown>>): readonly OssieCustomExtension[] {
  return [{ vendor_name: EXTENSION_VENDOR, data: JSON.stringify({ [NL2CHARTS_EXTENSION]: PAYLOAD_VERSION, ...payload }) }];
}

/** Our payload from an extension list, ignoring other vendors and foreign data. */
function extensionPayload(extensions: readonly OssieCustomExtension[] | undefined): Readonly<Record<string, unknown>> | undefined {
  for (const extension of extensions ?? []) {
    if (extension.vendor_name !== EXTENSION_VENDOR) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(extension.data);
    } catch {
      continue;
    }
    if (typeof parsed === 'object' && parsed !== null && (parsed as Record<string, unknown>)[NL2CHARTS_EXTENSION] !== undefined) {
      return parsed as Record<string, unknown>;
    }
  }
  return undefined;
}

function invalid(message: string, details: Readonly<Record<string, unknown>>): never {
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', message, undefined, { code: 'BAD_OSSIE_DOCUMENT', ...details });
}

// ---------------------------------------------------------------------------
// Export: internal model -> Ossie
// ---------------------------------------------------------------------------

function toField(column: ColumnDef): OssieField {
  return {
    name: column.name,
    expression: { dialects: [{ dialect: 'ANSI_SQL', expression: quote(column.name) }] },
    custom_extensions: customExtension({ 'x-nl2charts-type': column.type }),
  };
}

function toDataset(table: TableDef, dimensions: readonly DimensionDef[]): OssieDataset {
  const timeColumns = new Set(
    dimensions.flatMap((dimension) =>
      dimension.table === table.name && dimension.kind === 'time' && 'column' in dimension ? [dimension.column] : [],
    ),
  );
  const fields = table.columns
    .filter((column) => column.masked !== true)
    .map((column) => {
      const field = toField(column);
      return timeColumns.has(column.name) ? { ...field, dimension: { is_time: true } } : field;
    });
  const payload = table.rls === undefined || table.rls.length === 0 ? {} : { 'x-nl2charts-rls': table.rls };
  return {
    name: table.name,
    source: table.name,
    fields,
    ...(Object.keys(payload).length === 0 ? {} : { custom_extensions: customExtension(payload) }),
  };
}

function toRelationship(relationship: RelationshipDef): OssieRelationship {
  // Ossie defines `from` as the many side, so a one-to-many declaration flips.
  const flipped = relationship.cardinality === 'one_to_many';
  return {
    name: `${relationship.from}__${relationship.to}`,
    from: flipped ? relationship.to : relationship.from,
    to: flipped ? relationship.from : relationship.to,
    from_columns: [flipped ? relationship.on.to : relationship.on.from],
    to_columns: [flipped ? relationship.on.from : relationship.on.to],
    custom_extensions: customExtension({ 'x-nl2charts-cardinality': relationship.cardinality }),
  };
}

function aggregateCall(aggregation: Aggregation, value: string): string {
  if (aggregation === 'count_distinct') return `COUNT(DISTINCT ${value})`;
  if (aggregation === 'count' && value === '*') return 'COUNT(*)';
  return `${aggregation.toUpperCase()}(${value})`;
}

/** A related-table predicate becomes an EXISTS subquery, which is equivalent and never multiplies. */
function predicateFormula(model: SemanticModel, table: string, predicates: readonly Predicate[] | undefined): string {
  const parts: string[] = [];
  for (const predicate of predicates ?? []) {
    const resolved: ResolvedPredicate = resolvePredicate(model, predicate);
    if (resolved.aggregate !== undefined || resolved.table === table) {
      parts.push(renderPredicate(resolved));
    } else {
      parts.push(renderPredicate({ ...resolved, exists: { steps: joinPath(model, table, resolved.table), predicate: resolved } }));
    }
  }
  return parts.join(' AND ');
}

function filterClause(model: SemanticModel, table: string, predicates: readonly Predicate[] | undefined): string {
  const sql = predicateFormula(model, table, predicates);
  return sql === '' ? '' : ` FILTER (WHERE ${sql})`;
}

/** Conversion predicates address their column unqualified, exactly as the planner reads them. */
function conversionFilterClause(table: string, predicates: readonly ColumnPredicate[]): string {
  const sql = predicates
    .map((predicate) =>
      renderPredicate({
        table,
        column: predicate.column.includes('.') ? (predicate.column.split('.')[1] as string) : predicate.column,
        op: predicate.op,
        ...(predicate.value === undefined ? {} : { value: predicate.value }),
      }),
    )
    .join(' AND ');
  return sql === '' ? '' : ` FILTER (WHERE ${sql})`;
}

function rowMeasure(metric: SimpleMetric | ExpressionMetric): string {
  if (metric.kind === 'simple') return metric.column === '*' ? '*' : quote(metric.column);
  const { unit, from, to } = metric.expression;
  return `date_diff('${unit}', ${quote(from)}, ${quote(to)})`;
}

function renderFormulaExpr(ast: MetricExprAst, mapping: ReadonlyMap<string, string>): string {
  if (ast.type === 'ref') return mapping.get(ast.name) as string;
  if (ast.type === 'number') return String(ast.value);
  const left = renderFormulaExpr(ast.left, mapping);
  const right = renderFormulaExpr(ast.right, mapping);
  if (ast.op === '/') return `(${left} / NULLIF(${right}, 0))`;
  return `(${left} ${ast.op} ${right})`;
}

function derivedFormula(model: SemanticModel, metric: MetricDef & { readonly kind: 'derived' }, stack: readonly string[]): string {
  let ast: MetricExprAst;
  try {
    ast = parseMetricExpr(metric.expr);
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cannot parse metric expression "${metric.expr}"`, error, {
      code: 'BAD_EXPRESSION',
      metric: metric.name,
    });
  }
  const mapping = new Map<string, string>();
  for (const name of refsOf(ast)) {
    mapping.set(name, formulaOf(model, metricOf(model, name), stack));
  }
  return renderFormulaExpr(ast, mapping);
}

/** A dimension as it appears in an ANSI SQL formula. */
function dimensionFormula(model: SemanticModel, dimension: DimensionDef): string {
  if ('column' in dimension) return quote(dimension.column);
  return renderDimensionExpr(dimensionExpression(model, dimension), quote);
}

function formulaOf(model: SemanticModel, metric: MetricDef, stack: readonly string[]): string {
  if (stack.includes(metric.name)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric "${metric.name}" depends on itself`, undefined, {
      code: 'METRIC_CYCLE',
      metric: metric.name,
      path: [...stack, metric.name],
    });
  }
  const nested = [...stack, metric.name];
  switch (metric.kind) {
    case 'simple':
    case 'expression':
      return `${aggregateCall(metric.aggregation, rowMeasure(metric))}${filterClause(model, metric.table, metric.filter)}`;
    case 'ratio': {
      const numerator = formulaOf(model, metricOf(model, metric.numerator), nested);
      const denominator = formulaOf(model, metricOf(model, metric.denominator), nested);
      return `(${numerator} / NULLIF(${denominator}, 0))`;
    }
    case 'derived':
      return derivedFormula(model, metric, nested);
    case 'cumulative': {
      const column = dimensionFormula(model, dimensionOf(model, metric.orderBy));
      const frame = metric.frame === 'unbounded'
        ? 'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW'
        : `ROWS BETWEEN ${(metric.window as number) - 1} PRECEDING AND CURRENT ROW`;
      return `SUM(${formulaOf(model, metricOf(model, metric.input), nested)}) OVER (ORDER BY ${column} ${frame})`;
    }
    case 'offset': {
      const column = dimensionFormula(model, dimensionOf(model, metric.orderBy));
      const shift = `${metric.offset < 0 ? 'LAG' : 'LEAD'}(${formulaOf(model, metricOf(model, metric.input), nested)}, ${Math.abs(metric.offset)})`;
      return `${shift} OVER (ORDER BY ${column})`;
    }
    case 'share': {
      const input = formulaOf(model, metricOf(model, metric.input), nested);
      return `(${input} / NULLIF(SUM(${input}) OVER (), 0))`;
    }
    case 'conversion': {
      const numerator = `COUNT(*)${conversionFilterClause(metric.table, metric.numerator)}`;
      const denominator = `COUNT(*)${conversionFilterClause(metric.table, metric.denominator)}`;
      return `(${numerator} / NULLIF(${denominator}, 0))`;
    }
    case 'time_shift': {
      // Ossie models definition, not evaluation: the call names the shift and the exact
      // definition travels unchanged in x-nl2charts-definition.
      const input = formulaOf(model, metricOf(model, metric.input), nested);
      const dimension = dimensionFormula(model, dimensionOf(model, metric.dimension));
      return `TIME_SHIFT(${input}, ${dimension}, ${String(metric.amount)}, ${metric.unit})`;
    }
    case 'rank': {
      const fn = metric.fn ?? 'rank';
      const partition = metric.partitionBy.map((name) => dimensionFormula(model, dimensionOf(model, name)));
      const order = `${formulaOf(model, metricOf(model, metric.input), nested)} ${metric.direction.toUpperCase()}`;
      const clause = `${partition.length === 0 ? '' : `PARTITION BY ${partition.join(', ')} `}ORDER BY ${order}`;
      return `${fn.toUpperCase()}() OVER (${clause})`;
    }
  }
}

function toMetric(model: SemanticModel, metric: MetricDef): OssieMetric {
  const { name, ...definition } = metric;
  return {
    name,
    expression: { dialects: [{ dialect: 'ANSI_SQL', expression: formulaOf(model, metric, []) }] },
    ...(metric.rationale === undefined ? {} : { description: metric.rationale }),
    ...(metric.aliases === undefined || metric.aliases.length === 0 ? {} : { ai_context: { synonyms: [...metric.aliases] } }),
    custom_extensions: customExtension({ 'x-nl2charts-definition': definition }),
  };
}

/**
 * Dimensions over readable columns only: a masked column must not leak through
 * its dimension, whether read directly or through a derived expression. An
 * expression that cannot be parsed is withheld for the same reason.
 */
function exportableDimensions(model: SemanticModel): readonly DimensionDef[] {
  return model.dimensions.filter((dimension) => {
    const table = model.tables.find((candidate) => candidate.name === dimension.table);
    if (table === undefined) return false;
    let columns: readonly string[];
    if ('column' in dimension) columns = [dimension.column];
    else {
      try {
        columns = dimensionColumns(dimension);
      } catch {
        return false;
      }
    }
    return columns.length > 0 && columns.every((name) => {
      const column = table.columns.find((candidate) => candidate.name === name);
      return column !== undefined && column.masked !== true;
    });
  });
}

function toSemanticModel(model: SemanticModel): OssieSemanticModel {
  const dimensions = exportableDimensions(model);
  const payload: Record<string, unknown> = { 'x-nl2charts-dimensions': dimensions };
  if (model.segments !== undefined && model.segments.length > 0) payload['x-nl2charts-segments'] = model.segments;
  return {
    name: model.name,
    datasets: model.tables.map((table) => toDataset(table, dimensions)),
    relationships: model.relationships.map(toRelationship),
    metrics: model.metrics.map((metric) => toMetric(model, metric)),
    custom_extensions: customExtension(payload),
  };
}

/** Serialise a model as an Apache Ossie 0.1.1 document. Masked columns are never exported. */
export function toOssie(model: SemanticModel): OssieDocument {
  return { version: OSSIE_VERSION, dialects: ['ANSI_SQL'], semantic_model: [toSemanticModel(model)] };
}

// ---------------------------------------------------------------------------
// Import: Ossie -> internal model
// ---------------------------------------------------------------------------

function dialectExpression(expression: OssieExpression): string {
  const ansi = expression.dialects.find((entry) => entry.dialect === 'ANSI_SQL');
  const chosen = ansi ?? expression.dialects[0];
  return chosen === undefined ? '' : chosen.expression;
}

function columnFromExpression(expression: string, field: string): string {
  const trimmed = expression.trim();
  const quoted = /^"((?:[^"]|"")*)"$/.exec(trimmed);
  if (quoted !== null) return (quoted[1] as string).replace(/""/g, '"');
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return trimmed;
  return invalid(`Ossie field "${field}" does not name a column`, { field, expression });
}

const COLUMN_TYPES = new Set(['string', 'number', 'date', 'boolean']);

function fieldColumn(field: OssieField): string {
  return columnFromExpression(dialectExpression(field.expression), field.name);
}

function fieldType(field: OssieField): ColumnDef['type'] {
  const stored = extensionPayload(field.custom_extensions)?.['x-nl2charts-type'];
  return typeof stored === 'string' && COLUMN_TYPES.has(stored) ? (stored as ColumnDef['type']) : 'string';
}

function fromDataset(dataset: OssieDataset): TableDef {
  const seen = new Set<string>();
  const columns: ColumnDef[] = [];
  for (const field of dataset.fields ?? []) {
    const name = fieldColumn(field);
    if (seen.has(name)) continue;
    seen.add(name);
    columns.push({ name, type: fieldType(field) });
  }
  const storedRls = extensionPayload(dataset.custom_extensions)?.['x-nl2charts-rls'];
  const rls = Array.isArray(storedRls) && storedRls.length > 0 ? { rls: storedRls as readonly ColumnPredicate[] } : {};
  return { name: dataset.name, columns, ...rls };
}

function storedDimensions(payload: Readonly<Record<string, unknown>> | undefined): readonly DimensionDef[] | undefined {
  const stored = payload?.['x-nl2charts-dimensions'];
  if (!Array.isArray(stored)) return undefined;
  return stored as readonly DimensionDef[];
}

function fieldDimensions(datasets: readonly OssieDataset[]): DimensionDef[] {
  const output: DimensionDef[] = [];
  for (const dataset of datasets) {
    for (const field of dataset.fields ?? []) {
      if (field.dimension === undefined) continue;
      output.push({
        name: field.name,
        table: dataset.name,
        column: fieldColumn(field),
        kind: field.dimension.is_time ? 'time' : 'categorical',
      });
    }
  }
  return output;
}

function fromRelationship(relationship: OssieRelationship): RelationshipDef {
  const stored = extensionPayload(relationship.custom_extensions)?.['x-nl2charts-cardinality'];
  const cardinality: RelationshipDef['cardinality'] =
    stored === 'one_to_many' || stored === 'one_to_one' ? stored : 'many_to_one';
  const fromColumn = relationship.from_columns.length === 1 ? relationship.from_columns[0] : undefined;
  const toColumn = relationship.to_columns.length === 1 ? relationship.to_columns[0] : undefined;
  if (fromColumn === undefined || toColumn === undefined) {
    return invalid(`Ossie relationship "${relationship.name}" needs single-column keys`, { relationship: relationship.name });
  }
  if (cardinality === 'one_to_many') {
    return { from: relationship.to, to: relationship.from, on: { from: toColumn, to: fromColumn }, cardinality };
  }
  return { from: relationship.from, to: relationship.to, on: { from: fromColumn, to: toColumn }, cardinality };
}

function fromMetric(metric: OssieMetric): MetricDef {
  const definition = extensionPayload(metric.custom_extensions)?.['x-nl2charts-definition'];
  if (typeof definition !== 'object' || definition === null) {
    return invalid(
      `Ossie metric "${metric.name}" carries no nl2charts definition; grain, filter and additivity cannot be recovered from an Ossie expression`,
      { code: 'UNSUPPORTED_OSSIE_METRIC', metric: metric.name },
    );
  }
  return { ...(definition as Record<string, unknown>), name: metric.name } as unknown as MetricDef;
}

/** Parse an Ossie 0.1.1 document back into an internal semantic model. */
export function fromOssie(document: OssieDocument): SemanticModel {
  if (document.version !== OSSIE_VERSION) {
    return invalid(`unsupported Ossie version "${document.version}"; this adapter reads ${OSSIE_VERSION}`, {
      version: document.version,
    });
  }
  const [inner] = document.semantic_model;
  if (document.semantic_model.length !== 1 || inner === undefined) {
    return invalid('an Ossie document must carry exactly one semantic model to import', {
      models: document.semantic_model.length,
    });
  }
  const payload = extensionPayload(inner.custom_extensions);
  const segments = payload?.['x-nl2charts-segments'];
  return {
    name: inner.name,
    tables: inner.datasets.map(fromDataset),
    relationships: (inner.relationships ?? []).map(fromRelationship),
    dimensions: storedDimensions(payload) ?? fieldDimensions(inner.datasets),
    metrics: (inner.metrics ?? []).map(fromMetric),
    ...(Array.isArray(segments) && segments.length > 0 ? { segments: segments as readonly SegmentDef[] } : {}),
  };
}
