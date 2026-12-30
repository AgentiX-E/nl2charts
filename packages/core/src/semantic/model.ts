/**
 * Semantic model: tables, relationships, dimensions and metrics.
 *
 * The model is data, not code. Compilation never guesses: a missing metric, an
 * ambiguous column or a second join path is an error with candidates, because a
 * silent choice here becomes a wrong number in a chart.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { dimensionExprRefs, parseDimensionExpr } from './dimension-expr.js';
import type { DimensionExpr } from './dimension-expr.js';

export type ScalarType = 'string' | 'number' | 'date' | 'boolean';

export interface ColumnDef {
  readonly name: string;
  readonly type: ScalarType;
  /** Masked columns are not readable by the compiler at all (projection masking). */
  readonly masked?: boolean;
}

export type PredicateOp = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | 'is null' | 'is not null';
export type ComparisonOp = '=' | '!=' | '>' | '>=' | '<' | '<=';

export interface ColumnPredicate {
  readonly kind?: 'column';
  /** Either `column` or `table.column`. */
  readonly column: string;
  readonly op: PredicateOp;
  readonly value?: string | number | boolean | readonly (string | number)[];
}

/**
 * Compares a base row's column with an aggregate of its related rows — for example
 * the orders whose summed payments differ from the order total by more than a cent.
 * The predicate is evaluated per base row as a correlated scalar subquery, so the
 * related rows can never multiply the measure.
 */
export interface AggregatePredicate {
  readonly kind: 'aggregate';
  readonly aggregation: Aggregation;
  /** Qualified `table.column` on the related table to aggregate. */
  readonly column: string;
  /** `table.column` on the base table the aggregate is compared with. */
  readonly against: string;
  readonly op: ComparisonOp;
  readonly value: number;
  /** Compare the absolute difference instead of the signed one. */
  readonly absolute?: boolean;
}

export type Predicate = ColumnPredicate | AggregatePredicate;

export interface TableDef {
  readonly name: string;
  readonly columns: readonly ColumnDef[];
  /** Row-level security: injected into every read of this table. */
  readonly rls?: readonly ColumnPredicate[];
  /**
   * Identity of a row, used by graph targets to address a node (IRI or key property). SQL
   * ignores it. When absent, a graph target derives the key from relationships; when neither
   * supplies one, the graph target refuses the query rather than inventing an identity.
   */
  readonly key?: readonly string[];
}

export interface RelationshipDef {
  readonly from: string;
  readonly to: string;
  readonly on: { readonly from: string; readonly to: string };
  readonly cardinality: 'many_to_one' | 'one_to_many' | 'one_to_one';
}

export type TimeGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';

export type DimensionKind = 'categorical' | 'time';

interface DimensionBase {
  readonly name: string;
  readonly table: string;
  /** Time dimensions are truncated to this grain; a query may override it. */
  readonly grain?: TimeGrain;
}

/** A dimension that reads one column of its table. */
export interface ColumnDimension extends DimensionBase {
  readonly kind: DimensionKind;
  readonly column: string;
}

/**
 * A dimension computed from a row-level expression over columns of its table —
 * a bucket, a concatenated label or an arithmetic value. Expressions are
 * categorical: a time dimension needs a column and a grain.
 */
export interface DerivedDimension extends DimensionBase {
  readonly kind: 'categorical';
  readonly expr: string;
}

export type DimensionDef = ColumnDimension | DerivedDimension;

/**
 * Named, reusable filter. A query selects it by name and receives its predicates
 * in the same order a filter would have been written.
 */
export interface SegmentDef {
  readonly name: string;
  readonly description?: string;
  readonly predicates: readonly Predicate[];
}

export type Aggregation = 'sum' | 'count' | 'count_distinct' | 'min' | 'max' | 'avg' | 'median';
export type Additivity = 'additive' | 'semi_additive' | 'non_additive';

interface MetricBase {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly rationale?: string;
}

export interface SimpleMetric extends MetricBase {
  readonly kind: 'simple';
  readonly table: string;
  readonly aggregation: Aggregation;
  readonly column: string;
  /** Aggregation filter, rendered as `FILTER (WHERE …)`. */
  readonly filter?: readonly Predicate[];
  /** The grain of the table this measure lives on (for example `order_id`). */
  readonly grain: readonly string[];
  readonly additivity: Additivity;
  /**
   * The time dimension that establishes the snapshot order of a semi-additive
   * measure. Required for `semi_additive`, ignored for the other additivities.
   */
  readonly timeDimension?: string;
}

export type DurationUnit = 'hour' | 'day' | 'month' | 'year';

/**
 * A row-level value computed from columns of the metric's own table.
 * `date_diff` is `to - from` in `unit`; a row whose `to` is before `from` is negative.
 */
export type RowExpression = {
  readonly kind: 'date_diff';
  readonly unit: DurationUnit;
  readonly from: string;
  readonly to: string;
};

/**
 * A simple metric whose measure is a row-level expression rather than a column —
 * for example the average number of days between two dates on each row.
 */
export interface ExpressionMetric extends MetricBase {
  readonly kind: 'expression';
  readonly table: string;
  readonly aggregation: Aggregation;
  readonly expression: RowExpression;
  /** Aggregation filter, rendered as `FILTER (WHERE …)`. */
  readonly filter?: readonly Predicate[];
  readonly grain: readonly string[];
  readonly additivity: Additivity;
  /** Snapshot order dimension for a `semi_additive` expression metric. */
  readonly timeDimension?: string;
}

export interface RatioMetric extends MetricBase {
  readonly kind: 'ratio';
  readonly numerator: string;
  readonly denominator: string;
}

export interface DerivedMetric extends MetricBase {
  readonly kind: 'derived';
  /** Arithmetic over metric names: `revenue - tax`, `(a + b) / 2`. */
  readonly expr: string;
}

export interface CumulativeMetric extends MetricBase {
  readonly kind: 'cumulative';
  readonly input: string;
  /** Dimension the running total advances along. */
  readonly orderBy: string;
  readonly frame: 'unbounded' | 'trailing';
  /**
   * Frame width in rows for `trailing`: the window covers the current row and
   * the `window - 1` rows before it. Forbidden on `unbounded`, where it could
   * only be a width the compiler silently ignores.
   */
  readonly window?: number;
}

/**
 * The value of its input shifted along a selected time dimension: a negative
 * offset reads earlier periods and a positive offset later ones. An offset of
 * zero is refused because it would silently restate the input.
 */
export interface OffsetMetric extends MetricBase {
  readonly kind: 'offset';
  readonly input: string;
  /** The selected time dimension that orders the shift. */
  readonly orderBy: string;
  readonly offset: number;
}

/**
 * The input's value divided by that same input's total across every selected
 * dimension — a share of the whole for the dimension the query selects.
 */
export interface ShareMetric extends MetricBase {
  readonly kind: 'share';
  readonly input: string;
}

export type TimeShiftUnit = 'day' | 'week' | 'month' | 'quarter' | 'year';

/**
 * The input shifted along a selected time dimension by calendar units: the row
 * labelled period `t` carries the input's value of `t` shifted back by `amount`
 * units, so `amount: 1, unit: 'month'` reads the previous month. A missing
 * period yields NULL instead of the previous row the way a row offset would.
 */
export interface TimeShiftMetric extends MetricBase {
  readonly kind: 'time_shift';
  readonly input: string;
  /** The selected time dimension the shift advances along. */
  readonly dimension: string;
  /** Positive integer number of units; zero or negative is refused. */
  readonly amount: number;
  readonly unit: TimeShiftUnit;
}

export type RankFunction = 'rank' | 'dense_rank' | 'row_number';

/**
 * Ranks the query's groups within a partition of selected dimensions by the
 * input metric. It is a selected metric like any other, so a ranking filter is
 * a `having` predicate on it (`rank <= 2`).
 */
export interface RankMetric extends MetricBase {
  readonly kind: 'rank';
  readonly input: string;
  /** Selected dimensions forming each peer group; empty ranks across the whole query. */
  readonly partitionBy: readonly string[];
  readonly direction: 'asc' | 'desc';
  /** Ranking window function; defaults to `rank` (ties share a rank, leaving gaps). */
  readonly fn?: RankFunction;
}

export interface ConversionMetric extends MetricBase {
  readonly kind: 'conversion';
  readonly table: string;
  readonly numerator: readonly ColumnPredicate[];
  readonly denominator: readonly ColumnPredicate[];
  readonly grain: readonly string[];
}

export type MetricDef =
  | SimpleMetric
  | ExpressionMetric
  | RatioMetric
  | DerivedMetric
  | CumulativeMetric
  | OffsetMetric
  | ShareMetric
  | ConversionMetric
  | TimeShiftMetric
  | RankMetric;

export interface SemanticModel {
  readonly name: string;
  readonly tables: readonly TableDef[];
  readonly relationships: readonly RelationshipDef[];
  readonly dimensions: readonly DimensionDef[];
  readonly metrics: readonly MetricDef[];
  readonly segments?: readonly SegmentDef[];
}

export type HavingOp = '=' | '!=' | '>' | '>=' | '<' | '<=';

export interface OrderKey {
  /** A metric or dimension selected by the query. */
  readonly field: string;
  readonly direction?: 'asc' | 'desc';
}

/** A post-aggregation filter on one of the query's metrics. */
export interface HavingPredicate {
  readonly metric: string;
  readonly op: HavingOp;
  readonly value: number;
}

export interface MetricQuery {
  readonly metrics: readonly string[];
  readonly dimensions?: readonly string[];
  readonly filters?: readonly Predicate[];
  readonly having?: readonly HavingPredicate[];
  readonly orderBy?: readonly OrderKey[];
  readonly limit?: number;
  /** Named segments whose predicates are added to the filters. */
  readonly segments?: readonly string[];
  /** Per-query grain overrides, keyed by a selected time dimension. */
  readonly timeGrain?: Readonly<Record<string, TimeGrain>>;
  /**
   * Extra inner filters folded into a selected simple or expression metric's
   * aggregate (`FILTER (WHERE ...)`), keyed by the selected metric's name or
   * alias. They restrict that metric alone; row filters belong in `filters`.
   */
  readonly metricFilters?: Readonly<Record<string, readonly Predicate[]>>;
  /**
   * Inner grain override for a selected additive metric, keyed by the selected
   * metric's name or alias: the columns the measure is first aggregated by.
   */
  readonly metricGrain?: Readonly<Record<string, readonly string[]>>;
}

export interface ResolvedOrderKey {
  readonly field: string;
  readonly direction: 'asc' | 'desc';
}

export interface ResolvedHaving {
  readonly metric: string;
  readonly op: HavingOp;
  readonly value: number;
}

/**
 * A semi-join over the join path from the base table to the filtered table: the base
 * row survives when at least one related row along `steps` satisfies `predicate`.
 * Filters whose only path is one-to-many use this instead of a join so they can never
 * multiply the measure.
 */
export interface ExistsFilter {
  readonly steps: readonly JoinStep[];
  readonly predicate: ResolvedPredicate;
}

/** A correlated aggregate comparison resolved against the model's tables. */
export interface ResolvedAggregate {
  readonly aggregation: Aggregation;
  /** Related table and column being aggregated. */
  readonly table: string;
  readonly column: string;
  /** Base table and column the aggregate is compared with. */
  readonly againstTable: string;
  readonly against: string;
  /** Join path from the base table to the aggregated table. */
  readonly steps: readonly JoinStep[];
  readonly op: ComparisonOp;
  readonly value: number;
  readonly absolute: boolean;
}

export interface ResolvedPredicate {
  readonly table: string;
  readonly column: string;
  readonly op: PredicateOp;
  readonly value?: string | number | boolean | readonly (string | number)[];
  /** Present when the predicate is a semi-join rather than a comparison on the base read. */
  readonly exists?: ExistsFilter;
  /** Present when the predicate compares a base column with a related aggregate. */
  readonly aggregate?: ResolvedAggregate;
}

export interface QueryContext {
  readonly model: SemanticModel;
  readonly metrics: readonly MetricDef[];
  readonly dimensions: readonly DimensionDef[];
  readonly predicates: readonly ResolvedPredicate[];
  readonly orderBy: readonly ResolvedOrderKey[];
  readonly having: readonly ResolvedHaving[];
  readonly segments: readonly SegmentDef[];
  /** Query-time inner filters per selected measure metric, keyed by canonical metric name. */
  readonly metricFilters: ReadonlyMap<string, readonly Predicate[]>;
  /** Query-time inner grain overrides per selected additive metric, keyed by canonical metric name. */
  readonly metricGrain: ReadonlyMap<string, readonly string[]>;
}

export function tableOf(model: SemanticModel, name: string): TableDef {
  const table = model.tables.find((candidate) => candidate.name === name);
  if (!table) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown table "${name}"`, undefined, {
      code: 'UNKNOWN_TABLE',
      table: name,
    });
  }
  return table;
}

export function columnOf(model: SemanticModel, table: string, column: string): ColumnDef {
  const definition = tableOf(model, table);
  const found = definition.columns.find((candidate) => candidate.name === column);
  if (!found) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown column ${table}.${column}`, undefined, {
      code: 'UNKNOWN_COLUMN',
      table,
      column,
    });
  }
  if (found.masked === true) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `column ${table}.${column} is masked`, undefined, {
      code: 'MASKED_COLUMN',
      table,
      column,
    });
  }
  return found;
}

export interface JoinStep {
  readonly fromTable: string;
  readonly toTable: string;
  readonly fromColumn: string;
  readonly toColumn: string;
  readonly relationship: RelationshipDef;
}

function stepFrom(relationship: RelationshipDef, table: string): JoinStep {
  if (relationship.from === table) {
    return {
      fromTable: table,
      toTable: relationship.to,
      fromColumn: relationship.on.from,
      toColumn: relationship.on.to,
      relationship,
    };
  }
  return {
    fromTable: table,
    toTable: relationship.from,
    fromColumn: relationship.on.to,
    toColumn: relationship.on.from,
    relationship,
  };
}

function pathSignature(steps: readonly JoinStep[]): string {
  return steps.map((step) => `${step.fromTable}.${step.fromColumn}=${step.toTable}.${step.toColumn}`).join(' -> ');
}

/**
 * Shortest join path between two tables, traversed in the given direction.
 *
 * Breadth-first so the shortest path wins, and at most two paths per table per
 * level are kept: that is enough to detect an ambiguous shortest path without
 * enumerating paths in a cyclic graph. Ambiguity is an error with the candidate
 * paths, never a silent pick.
 */
export function joinPath(model: SemanticModel, from: string, to: string): JoinStep[] {
  if (from === to) return [];
  let frontier = new Map<string, JoinStep[][]>([[from, [[]]]]);
  const visited = new Set<string>([from]);
  let found: JoinStep[][] = [];
  while (frontier.size > 0 && found.length === 0) {
    const next = new Map<string, JoinStep[][]>();
    for (const [table, paths] of frontier) {
      for (const relationship of model.relationships) {
        if (relationship.from !== table && relationship.to !== table) continue;
        const neighbor = relationship.from === table ? relationship.to : relationship.from;
        if (visited.has(neighbor)) continue;
        const step = stepFrom(relationship, table);
        for (const path of paths) {
          const extended = [...path, step];
          const signature = pathSignature(extended);
          if (neighbor === to) {
            if (!found.some((existing) => pathSignature(existing) === signature)) found.push(extended);
          } else {
            const bucket = next.get(neighbor) ?? [];
            if (!bucket.some((existing) => pathSignature(existing) === signature)) bucket.push(extended);
            next.set(neighbor, bucket.slice(0, 2));
          }
        }
      }
    }
    if (found.length > 0) break;
    for (const table of next.keys()) visited.add(table);
    frontier = next;
  }
  if (found.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `no join path from ${from} to ${to}`, undefined, {
      code: 'NO_JOIN_PATH',
      from,
      to,
    });
  }
  if (found.length > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `join path from ${from} to ${to} is ambiguous`, undefined, {
      code: 'AMBIGUOUS_JOIN',
      from,
      to,
      candidates: found.map((path) => pathSignature(path)),
    });
  }
  return found[0] as JoinStep[];
}

/** Resolve `column` or `table.column` to exactly one table. */
export function resolveColumn(model: SemanticModel, reference: string): { table: string; column: string } {
  const parts = reference.split('.');
  const first = parts[0] as string;
  const second = parts[1];
  if (second !== undefined) {
    if (first === '') throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `bad column reference "${reference}"`, undefined, { code: 'UNKNOWN_COLUMN' });
    columnOf(model, first, second);
    return { table: first, column: second };
  }
  if (first === '') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'empty column reference', undefined, { code: 'UNKNOWN_COLUMN' });
  }
  const owners = model.tables.filter((table) => table.columns.some((column) => column.name === first));
  if (owners.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown column "${reference}"`, undefined, {
      code: 'UNKNOWN_COLUMN',
      column: reference,
    });
  }
  if (owners.length > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `column "${reference}" is ambiguous`, undefined, {
      code: 'AMBIGUOUS_COLUMN',
      column: reference,
      candidates: owners.map((table) => table.name),
    });
  }
  const owner = owners[0] as TableDef;
  columnOf(model, owner.name, first);
  return { table: owner.name, column: first };
}

export function metricOf(model: SemanticModel, name: string): MetricDef {
  const direct = model.metrics.find((metric) => metric.name === name);
  if (direct) return direct;
  const aliased = model.metrics.filter((metric) => metric.aliases?.includes(name) === true);
  if (aliased.length === 1) return aliased[0] as MetricDef;
  if (aliased.length > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric alias "${name}" is ambiguous`, undefined, {
      code: 'AMBIGUOUS_METRIC',
      candidates: aliased.map((metric) => metric.name),
    });
  }
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown metric "${name}"`, undefined, {
    code: 'UNKNOWN_METRIC',
    metric: name,
  });
}

/**
 * Parse and validate a derived dimension's expression against its table. Every
 * referenced column must exist and be readable; a masked column is refused here
 * so an expression can never leak it.
 */
export function dimensionExpression(model: SemanticModel, dimension: DerivedDimension): DimensionExpr {
  let ast: DimensionExpr;
  try {
    ast = parseDimensionExpr(dimension.expr);
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cannot parse dimension expression "${dimension.expr}"`, error, {
      code: 'BAD_DIMENSION_EXPRESSION',
      dimension: dimension.name,
    });
  }
  for (const column of dimensionExprRefs(ast)) columnOf(model, dimension.table, column);
  return ast;
}

/** Columns a dimension reads: its own column, or the refs of a derived expression. */
export function dimensionColumns(dimension: DimensionDef): readonly string[] {
  if ('column' in dimension) return [dimension.column];
  return dimensionExprRefs(parseDimensionExpr(dimension.expr));
}

export function dimensionOf(model: SemanticModel, name: string): DimensionDef {
  const dimension = model.dimensions.find((candidate) => candidate.name === name);
  if (!dimension) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown dimension "${name}"`, undefined, {
      code: 'UNKNOWN_DIMENSION',
      dimension: name,
    });
  }
  if ('column' in dimension) columnOf(model, dimension.table, dimension.column);
  else dimensionExpression(model, dimension);
  return dimension;
}

export function relationshipBetween(
  model: SemanticModel,
  from: string,
  to: string,
): RelationshipDef {
  const candidates = model.relationships.filter(
    (relationship) =>
      (relationship.from === from && relationship.to === to) ||
      (relationship.from === to && relationship.to === from),
  );
  if (candidates.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `no join path from ${from} to ${to}`, undefined, {
      code: 'NO_JOIN_PATH',
      from,
      to,
    });
  }
  if (candidates.length > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `join path from ${from} to ${to} is ambiguous`, undefined, {
      code: 'AMBIGUOUS_JOIN',
      from,
      to,
      candidates: candidates.map((relationship) => `${relationship.from}.${relationship.on.from}=${relationship.to}.${relationship.on.to}`),
    });
  }
  return candidates[0] as RelationshipDef;
}

const AGGREGATIONS = new Set<string>(['sum', 'count', 'count_distinct', 'min', 'max', 'avg', 'median']);
const COMPARISONS = new Set<string>(['=', '!=', '>', '>=', '<', '<=']);

export function resolvePredicate(model: SemanticModel, predicate: Predicate): ResolvedPredicate {
  if (predicate.kind === 'aggregate') {
    const validValue = typeof predicate.value === 'number' && Number.isFinite(predicate.value);
    if (!validValue || !COMPARISONS.has(predicate.op) || !AGGREGATIONS.has(predicate.aggregation)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'bad aggregate predicate', undefined, { code: 'BAD_PREDICATE' });
    }
    const target = resolveColumn(model, predicate.column);
    const base = resolveColumn(model, predicate.against);
    if (target.table === base.table) {
      throw toNl2ChartsError(
        'NL2C_E_INVALID_INPUT',
        `aggregate predicate needs a related table; ${target.table} is the compared table`,
        undefined,
        { code: 'BAD_PREDICATE', table: target.table },
      );
    }
    return {
      table: base.table,
      column: base.column,
      op: predicate.op,
      value: predicate.value,
      aggregate: {
        aggregation: predicate.aggregation,
        table: target.table,
        column: target.column,
        againstTable: base.table,
        against: base.column,
        steps: joinPath(model, base.table, target.table),
        op: predicate.op,
        value: predicate.value,
        absolute: predicate.absolute === true,
      },
    };
  }
  const resolved = resolveColumn(model, predicate.column);
  const output: ResolvedPredicate = { table: resolved.table, column: resolved.column, op: predicate.op };
  if (predicate.value !== undefined) return { ...output, value: predicate.value };
  return output;
}

const ORDER_DIRECTIONS = new Set(['asc', 'desc']);
const HAVING_OPS = new Set(['=', '!=', '>', '>=', '<', '<=']);

function metricByName(model: SemanticModel, name: string): MetricDef | undefined {
  const direct = model.metrics.find((metric) => metric.name === name);
  if (direct) return direct;
  const aliased = model.metrics.filter((metric) => metric.aliases?.includes(name) === true);
  if (aliased.length > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric alias "${name}" is ambiguous`, undefined, {
      code: 'AMBIGUOUS_METRIC',
      candidates: aliased.map((metric) => metric.name),
    });
  }
  return aliased[0];
}

function resolveOrderKey(
  model: SemanticModel,
  selectedMetrics: ReadonlySet<string>,
  selectedDimensions: ReadonlySet<string>,
  key: OrderKey,
): ResolvedOrderKey {
  const direction = key.direction ?? 'asc';
  if (!ORDER_DIRECTIONS.has(direction)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown order direction "${String(key.direction)}"`, undefined, {
      code: 'BAD_ORDER_DIRECTION',
      direction: key.direction,
    });
  }
  if (selectedDimensions.has(key.field)) return { field: key.field, direction };
  const metric = metricByName(model, key.field);
  if (metric === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `order field "${key.field}" is neither a selected dimension nor a metric`, undefined, {
      code: 'UNKNOWN_ORDER_FIELD',
      field: key.field,
    });
  }
  if (!selectedMetrics.has(metric.name)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `order field "${key.field}" is not selected by the query`, undefined, {
      code: 'ORDER_FIELD_NOT_SELECTED',
      field: key.field,
    });
  }
  return { field: metric.name, direction };
}

function resolveHaving(model: SemanticModel, selectedMetrics: ReadonlySet<string>, predicate: HavingPredicate): ResolvedHaving {
  if (!HAVING_OPS.has(predicate.op)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown having operator "${String(predicate.op)}"`, undefined, {
      code: 'BAD_HAVING_OP',
      op: predicate.op,
    });
  }
  if (typeof predicate.value !== 'number' || !Number.isFinite(predicate.value)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `having on "${predicate.metric}" needs a finite number`, undefined, {
      code: 'BAD_HAVING_VALUE',
      metric: predicate.metric,
    });
  }
  const metric = metricByName(model, predicate.metric);
  if (metric === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown metric "${predicate.metric}"`, undefined, {
      code: 'UNKNOWN_METRIC',
      metric: predicate.metric,
    });
  }
  if (!selectedMetrics.has(metric.name)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `having metric "${metric.name}" is not selected by the query`, undefined, {
      code: 'HAVING_METRIC_NOT_SELECTED',
      metric: metric.name,
    });
  }
  return { metric: metric.name, op: predicate.op, value: predicate.value };
}

const TIME_GRAINS = new Set<TimeGrain>(['day', 'week', 'month', 'quarter', 'year']);

function segmentOf(model: SemanticModel, name: string): SegmentDef {
  const segment = (model.segments ?? []).find((candidate) => candidate.name === name);
  if (!segment) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown segment "${name}"`, undefined, {
      code: 'UNKNOWN_SEGMENT',
      segment: name,
    });
  }
  return segment;
}

/**
 * Resolve query-time grain overrides onto the selected time dimensions.
 *
 * Every refusal names the offending dimension or value: a grain that silently
 * changed nothing would leave the caller believing a monthly column was quarterly.
 */
function applyTimeGrain(
  model: SemanticModel,
  dimensions: readonly DimensionDef[],
  selected: ReadonlySet<string>,
  overrides: Readonly<Record<string, TimeGrain>> | undefined,
): readonly DimensionDef[] {
  if (overrides === undefined) return dimensions;
  const resolved = new Map<string, TimeGrain>();
  for (const [name, grain] of Object.entries(overrides)) {
    if (!TIME_GRAINS.has(grain)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown time grain "${String(grain)}" for dimension "${name}"`, undefined, {
        code: 'BAD_TIME_GRAIN',
        dimension: name,
        grain,
      });
    }
    const dimension = model.dimensions.find((candidate) => candidate.name === name);
    if (!dimension) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown dimension "${name}"`, undefined, {
        code: 'UNKNOWN_DIMENSION',
        dimension: name,
      });
    }
    if (dimension.kind !== 'time') {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `dimension "${name}" is not a time dimension`, undefined, {
        code: 'NOT_TIME_DIMENSION',
        dimension: name,
      });
    }
    if (!selected.has(name)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `dimension "${name}" has a time grain but is not selected`, undefined, {
        code: 'TIME_GRAIN_NOT_SELECTED',
        dimension: name,
      });
    }
    resolved.set(name, grain);
  }
  return dimensions.map((dimension) => {
    const grain = resolved.get(dimension.name);
    return grain === undefined ? dimension : { ...dimension, grain };
  });
}

function selectedMetricForOverride(metrics: readonly MetricDef[], field: string, key: string): MetricDef {
  const match = metrics.find((metric) => metric.name === key || (metric.aliases?.includes(key) ?? false));
  if (match === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `${field} override "${key}" names a metric the query does not select`, undefined, {
      code: 'METRIC_OVERRIDE_NOT_SELECTED',
      metric: key,
    });
  }
  return match;
}

function measureOverrideMetric(
  metrics: readonly MetricDef[],
  field: string,
  key: string,
): SimpleMetric | ExpressionMetric {
  const metric = selectedMetricForOverride(metrics, field, key);
  if (metric.kind !== 'simple' && metric.kind !== 'expression') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `${field} override on "${metric.name}" needs a simple or expression metric`, undefined, {
      code: 'METRIC_OVERRIDE_UNSUPPORTED',
      metric: metric.name,
      kind: metric.kind,
    });
  }
  return metric;
}

function setOverride<T>(map: Map<string, T>, metric: MetricDef, field: string, value: T): void {
  if (map.has(metric.name)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `${field} names metric "${metric.name}" more than once`, undefined, {
      code: 'METRIC_OVERRIDE_UNSUPPORTED',
      metric: metric.name,
    });
  }
  map.set(metric.name, value);
}

function resolveMetricFilterOverrides(
  model: SemanticModel,
  metrics: readonly MetricDef[],
  overrides: Readonly<Record<string, readonly Predicate[]>> | undefined,
): ReadonlyMap<string, readonly Predicate[]> {
  const resolved = new Map<string, readonly Predicate[]>();
  for (const [key, predicates] of Object.entries(overrides ?? {})) {
    const metric = measureOverrideMetric(metrics, 'metricFilters', key);
    if (!Array.isArray(predicates) || !predicates.every((predicate) => typeof predicate === 'object' && predicate !== null && typeof (predicate as { column?: unknown }).column === 'string')) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metricFilters.${metric.name} must be a list of attribute predicates`, undefined, {
        code: 'BAD_PREDICATE',
        metric: metric.name,
      });
    }
    for (const predicate of predicates) resolvePredicate(model, predicate);
    setOverride(resolved, metric, 'metricFilters', [...predicates]);
  }
  return resolved;
}

function resolveMetricGrainOverrides(
  model: SemanticModel,
  metrics: readonly MetricDef[],
  overrides: Readonly<Record<string, readonly string[]>> | undefined,
): ReadonlyMap<string, readonly string[]> {
  const resolved = new Map<string, readonly string[]>();
  for (const [key, columns] of Object.entries(overrides ?? {})) {
    const metric = measureOverrideMetric(metrics, 'metricGrain', key);
    if (metric.additivity !== 'additive') {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metricGrain override on "${metric.name}" needs an additive metric`, undefined, {
        code: 'METRIC_OVERRIDE_UNSUPPORTED',
        metric: metric.name,
        additivity: metric.additivity,
      });
    }
    if (!Array.isArray(columns) || columns.length === 0 || !columns.every((column) => typeof column === 'string' && column.length > 0)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metricGrain.${metric.name} must be a non-empty list of column names`, undefined, {
        code: 'METRIC_OVERRIDE_UNSUPPORTED',
        metric: metric.name,
      });
    }
    for (const column of columns) columnOf(model, metric.table, column);
    setOverride(resolved, metric, 'metricGrain', [...new Set(columns)]);
  }
  return resolved;
}

export function buildContext(query: MetricQuery, model: SemanticModel): QueryContext {
  if (query.metrics.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a query needs at least one metric', undefined, {
      code: 'EMPTY_QUERY',
    });
  }
  const metrics = query.metrics.map((name) => metricOf(model, name));
  const baseDimensions = (query.dimensions ?? []).map((name) => dimensionOf(model, name));
  const selectedDimensions = new Set(baseDimensions.map((dimension) => dimension.name));
  const dimensions = applyTimeGrain(model, baseDimensions, selectedDimensions, query.timeGrain);
  const segments = (query.segments ?? []).map((name) => segmentOf(model, name));
  const predicates = [
    ...(query.filters ?? []).map((predicate) => resolvePredicate(model, predicate)),
    ...segments.flatMap((segment) => segment.predicates.map((predicate) => resolvePredicate(model, predicate))),
  ];
  const selectedMetrics = new Set(metrics.map((metric) => metric.name));
  const orderBy = (query.orderBy ?? []).map((key) => resolveOrderKey(model, selectedMetrics, selectedDimensions, key));
  const having = (query.having ?? []).map((predicate) => resolveHaving(model, selectedMetrics, predicate));
  const metricFilters = resolveMetricFilterOverrides(model, metrics, query.metricFilters);
  const metricGrain = resolveMetricGrainOverrides(model, metrics, query.metricGrain);
  return { model, metrics, dimensions, predicates, orderBy, having, segments, metricFilters, metricGrain };
}
