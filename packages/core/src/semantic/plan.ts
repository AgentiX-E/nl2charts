import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type {
  Aggregation,
  ColumnDimension,
  ConversionMetric,
  CumulativeMetric,
  DerivedDimension,
  DerivedMetric,
  DimensionDef,
  DurationUnit,
  ExpressionMetric,
  HavingOp,
  MetricDef,
  OffsetMetric,
  Predicate,
  QueryContext,
  RankFunction,
  RankMetric,
  RatioMetric,
  ResolvedPredicate,
  SemanticModel,
  ShareMetric,
  SimpleMetric,
  TimeShiftMetric,
  TimeShiftUnit,
} from './model.js';
import { columnOf, dimensionExpression, dimensionOf, joinPath, metricOf, resolvePredicate, tableOf } from './model.js';
import type { JoinStep } from './model.js';
import { parseMetricExpr, refsOf } from './expr.js';
import type { ExprAst, MetricExprAst } from './expr.js';
import { renderDimensionExpr } from './dimension-expr.js';
import { runPipeline } from './stage.js';
import type { JoinPair, Pipeline, ReadSource, Stage, StageRuntime } from './stage.js';

export interface GroupExpr {
  readonly alias: string;
  readonly expr: string;
}

/**
 * The per-row value an aggregate folds: a column of its input, or a date
 * difference between two of them.
 */
export type Measure =
  | { readonly kind: 'column'; readonly column: string }
  | { readonly kind: 'date_diff'; readonly unit: DurationUnit; readonly from: string; readonly to: string };

export type AggregateSpec =
  | {
      readonly type: 'agg';
      readonly alias: string;
      readonly fn: Aggregation;
      readonly measure: Measure;
      readonly filter?: readonly ResolvedPredicate[];
    }
  | { readonly type: 'sum'; readonly alias: string; readonly source: string };

export interface ReadColumn {
  readonly column: string;
  readonly alias: string;
}

export type WindowFunction =
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'count'
  | 'first_value'
  | 'last_value'
  | 'lag'
  | 'lead'
  | 'row_number'
  | 'rank'
  | 'dense_rank';

export interface WindowOrder {
  readonly column: string;
  readonly direction?: 'asc' | 'desc';
}

export type WindowFrameBound =
  | 'unbounded preceding'
  | 'current row'
  | 'unbounded following'
  | { readonly preceding: number }
  | { readonly following: number };

export interface WindowFrame {
  readonly mode: 'rows' | 'range';
  readonly start: WindowFrameBound;
  readonly end: WindowFrameBound;
}

/**
 * A window function over a plan relation. `column` is the value argument; it is
 * required by every function except the ranking functions. `offset` belongs to
 * `lag`/`lead` only. The spec is data so the renderer, not each metric kind,
 * decides the SQL spelling.
 */
export interface WindowSpec {
  readonly fn: WindowFunction;
  readonly column?: string;
  readonly offset?: number;
  readonly partitionBy?: readonly string[];
  readonly orderBy?: readonly WindowOrder[];
  readonly frame?: WindowFrame;
}

export type SetOpKind = 'union' | 'intersect' | 'except';

export type PlanNode =
  | {
      readonly kind: 'read';
      readonly id: string;
      readonly table: string;
      readonly predicates: readonly ResolvedPredicate[];
      readonly outputs: readonly string[];
      /** Present when a joined read renames its columns to keep them out of the base namespace. */
      readonly columns?: readonly ReadColumn[];
    }
  | { readonly kind: 'aggregate'; readonly id: string; readonly input: PlanNode; readonly groupBy: readonly GroupExpr[]; readonly aggregates: readonly AggregateSpec[]; readonly outputs: readonly string[] }
  | { readonly kind: 'join'; readonly id: string; readonly left: PlanNode; readonly right: PlanNode; readonly pairs: readonly { readonly left: string; readonly right: string }[]; readonly joinType: 'left' | 'inner'; readonly outputs: readonly string[] }
  | { readonly kind: 'compute'; readonly id: string; readonly input: PlanNode; readonly alias: string; readonly expr: ExprAst; readonly outputs: readonly string[] }
  | { readonly kind: 'window'; readonly id: string; readonly input: PlanNode; readonly alias: string; readonly spec: WindowSpec; readonly outputs: readonly string[] }
  | { readonly kind: 'setOp'; readonly id: string; readonly op: SetOpKind; readonly all: boolean; readonly left: PlanNode; readonly right: PlanNode; readonly outputs: readonly string[] }
  | { readonly kind: 'project'; readonly id: string; readonly input: PlanNode; readonly columns: readonly { readonly alias: string; readonly source: string }[]; readonly outputs: readonly string[] }
  | { readonly kind: 'filter'; readonly id: string; readonly input: PlanNode; readonly predicates: readonly { readonly column: string; readonly op: HavingOp; readonly value: number }[]; readonly outputs: readonly string[] }
  | { readonly kind: 'sort'; readonly id: string; readonly input: PlanNode; readonly keys: readonly { readonly column: string; readonly direction: 'asc' | 'desc' }[]; readonly outputs: readonly string[] }
  | { readonly kind: 'limit'; readonly id: string; readonly input: PlanNode; readonly count: number; readonly outputs: readonly string[] };

export interface Plan {
  readonly root: PlanNode;
  readonly columns: readonly string[];
  readonly nodeCount: number;
}

export interface PlanQuery {
  readonly metrics: readonly string[];
  readonly dimensions?: readonly string[];
  readonly filters?: readonly { readonly column: string; readonly op: ResolvedPredicate['op']; readonly value?: ResolvedPredicate['value'] }[];
  readonly limit?: number;
}

class Builder {
  private counter = 0;

  nextId(): string {
    this.counter += 1;
    return `n${this.counter}`;
  }

  get size(): number {
    return this.counter;
  }

  read(model: SemanticModel, table: string, predicates: readonly ResolvedPredicate[], prefix = ''): PlanNode {
    const definition = tableOf(model, table);
    // `predicatesFor` filters the query context by table before every read, so a predicate whose
    // `table` differs from this one cannot arrive here. A check for that case would be a branch no
    // input can reach; the column check below is the reachable one that still matters.
    for (const predicate of predicates) {
      if (predicate.exists === undefined) columnOf(model, table, predicate.column);
    }
    const columns = definition.columns
      .filter((column) => column.masked !== true)
      .map((column) => ({ column: column.name, alias: `${prefix}${column.name}` }));
    return { kind: 'read', id: this.nextId(), table, predicates, outputs: columns.map((column) => column.alias), columns };
  }

  aggregate(input: PlanNode, groupBy: readonly GroupExpr[], aggregates: readonly AggregateSpec[]): PlanNode {
    return {
      kind: 'aggregate',
      id: this.nextId(),
      input,
      groupBy,
      aggregates,
      outputs: [...groupBy.map((group) => group.alias), ...aggregates.map((aggregate) => aggregate.alias)],
    };
  }

  join(left: PlanNode, right: PlanNode, pairs: readonly { left: string; right: string }[], joinType: 'left' | 'inner' = 'left'): PlanNode {
    const outputs = [...left.outputs, ...right.outputs.filter((column) => !left.outputs.includes(column))];
    return { kind: 'join', id: this.nextId(), left, right, pairs, joinType, outputs };
  }

  compute(input: PlanNode, alias: string, expr: ExprAst): PlanNode {
    return { kind: 'compute', id: this.nextId(), input, alias, expr, outputs: [...input.outputs, alias] };
  }

  window(input: PlanNode, alias: string, spec: WindowSpec): PlanNode {
    return { kind: 'window', id: this.nextId(), input, alias, spec, outputs: [...input.outputs, alias] };
  }

  setOp(left: PlanNode, right: PlanNode, op: SetOpKind, all: boolean): PlanNode {
    return { kind: 'setOp', id: this.nextId(), op, all, left, right, outputs: left.outputs };
  }

  project(input: PlanNode, columns: readonly { alias: string; source: string }[]): PlanNode {
    return { kind: 'project', id: this.nextId(), input, columns, outputs: columns.map((column) => column.alias) };
  }

  sort(input: PlanNode, keys: readonly { readonly column: string; readonly direction: 'asc' | 'desc' }[]): PlanNode {
    return { kind: 'sort', id: this.nextId(), input, keys, outputs: input.outputs };
  }

  filter(input: PlanNode, predicates: readonly { readonly column: string; readonly op: HavingOp; readonly value: number }[]): PlanNode {
    return { kind: 'filter', id: this.nextId(), input, predicates, outputs: input.outputs };
  }

  limit(input: PlanNode, count: number): PlanNode {
    return { kind: 'limit', id: this.nextId(), input, count, outputs: input.outputs };
  }
}

interface Component {
  readonly metric: MetricDef;
  readonly alias: string;
}

/** What a pipeline expansion reads from the query: its context and dimensions. */
interface PipelineEnv {
  readonly ctx: QueryContext;
  readonly dimensions: readonly DimensionDef[];
}

/** Bundle handed to one metric kind's expander. */
interface MacroContext {
  readonly env: PipelineEnv;
  readonly alias: string;
  readonly nested: readonly string[];
  readonly topLevel: boolean;
}

function simpleOf(model: SemanticModel, name: string): SimpleMetric {
  const metric = metricOf(model, name);
  if (metric.kind !== 'simple') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric "${name}" must be a simple metric here`, undefined, {
      code: 'METRIC_KIND_MISMATCH',
      metric: name,
      kind: metric.kind,
    });
  }
  return metric;
}

function measureMetricOf(model: SemanticModel, name: string): MeasureMetric {
  const metric = metricOf(model, name);
  if (metric.kind !== 'simple' && metric.kind !== 'expression') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric "${name}" must be a simple or expression metric here`, undefined, {
      code: 'METRIC_KIND_MISMATCH',
      metric: name,
      kind: metric.kind,
    });
  }
  return metric;
}

/**
 * Direct dependencies of a metric, without evaluating it. Nested kinds are
 * accepted, because a derived metric over a ratio has real dependencies that a
 * caller inspecting the definition needs to see.
 */
export function componentsOf(model: SemanticModel, metric: MetricDef): Component[] {
  switch (metric.kind) {
    case 'simple':
    case 'expression':
    case 'conversion':
      return [];
    case 'ratio':
      return [
        { metric: metricOf(model, metric.numerator), alias: '__num' },
        { metric: metricOf(model, metric.denominator), alias: '__den' },
      ];
    case 'derived': {
      let ast: ExprAst;
      try {
        ast = parseMetricExpr(metric.expr);
      } catch (error) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cannot parse metric expression "${metric.expr}"`, error, {
          code: 'BAD_EXPRESSION',
          metric: metric.name,
        });
      }
      const names = refsOf(ast);
      if (names.length === 0) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric expression "${metric.expr}" references no metric`, undefined, {
          code: 'NO_METRIC_REFS',
          metric: metric.name,
        });
      }
      const seen = new Set<string>();
      const output: Component[] = [];
      for (const name of names) {
        const dependency = metricOf(model, name);
        if (seen.has(dependency.name)) continue;
        seen.add(dependency.name);
        output.push({ metric: dependency, alias: `__c${output.length}` });
      }
      return output;
    }
    case 'cumulative':
    case 'offset':
    case 'share':
    case 'time_shift':
    case 'rank':
      return [{ metric: metricOf(model, metric.input), alias: '__c0' }];
  }
}

/**
 * A filter whose only path from `table` is one-to-many becomes a semi-join on the read:
 * the row survives when at least one related row matches, so the measure is never
 * multiplied the way a join would multiply it.
 */
function semiJoin(table: string, steps: readonly JoinStep[], predicate: ResolvedPredicate): ResolvedPredicate {
  return {
    table,
    column: predicate.column,
    op: predicate.op,
    ...(predicate.value === undefined ? {} : { value: predicate.value }),
    exists: { steps, predicate },
  };
}

function predicatesFor(ctx: QueryContext, table: string): ResolvedPredicate[] {
  const definition = tableOf(ctx.model, table);
  const rls = (definition.rls ?? []).map((predicate) => {
    const column = predicate.column.includes('.') ? (predicate.column.split('.')[1] as string) : predicate.column;
    columnOf(ctx.model, table, column);
    return { table, column, op: predicate.op, ...(predicate.value === undefined ? {} : { value: predicate.value }) };
  });
  return [...rls, ...ctx.predicates.filter((predicate) => predicate.table === table)];
}

function aggregateFilter(
  table: string,
  predicates: readonly { column: string; op: ResolvedPredicate['op']; value?: ResolvedPredicate['value'] }[],
): ResolvedPredicate[] {
  return predicates.map((predicate) => {
    const column = predicate.column.includes('.') ? (predicate.column.split('.')[1] as string) : predicate.column;
    return { table, column, op: predicate.op, ...(predicate.value === undefined ? {} : { value: predicate.value }) };
  });
}

function columnGroup(alias: string, column: string): GroupExpr {
  return { alias, expr: `"${column}"` };
}

/** Joined reads carry their table name in the alias so a remote column cannot collide with a local one. */
function prefixOf(table: string): string {
  return `${table}__`;
}

function quoteColumn(column: string): string {
  return `"${column.replace(/"/g, '""')}"`;
}

/**
 * Group a derived dimension at the read/join level: local columns are bare and
 * related table columns carry their table prefix.
 */
function derivedSourceGroup(model: SemanticModel, dimension: DerivedDimension, nameOf: (column: string) => string): GroupExpr {
  return { alias: dimension.name, expr: renderDimensionExpr(dimensionExpression(model, dimension), nameOf) };
}

/** Group expression for a dimension over the relation that holds its table's columns. */
function sourceGroup(model: SemanticModel, baseTable: string, dimension: DimensionDef): GroupExpr {
  const nameOf = (column: string): string => (dimension.table === baseTable ? column : `${prefixOf(dimension.table)}${column}`);
  if ('expr' in dimension) return derivedSourceGroup(model, dimension, (column) => quoteColumn(nameOf(column)));
  const source = nameOf(dimension.column);
  if (dimension.kind === 'time' && dimension.grain !== undefined) {
    return { alias: dimension.name, expr: `date_trunc('${dimension.grain}', "${source}")` };
  }
  return { alias: dimension.name, expr: `"${source}"` };
}

/**
 * Group expression after the grain-first aggregate: local dimensions already
 * carry their name as a column, while related tables are joined afterwards and
 * still expose prefixed columns.
 */
function rolledGroup(model: SemanticModel, baseTable: string, dimension: DimensionDef): GroupExpr {
  if (dimension.table === baseTable) return { alias: dimension.name, expr: `"${dimension.name}"` };
  if ('expr' in dimension) {
    return derivedSourceGroup(model, dimension, (column) => quoteColumn(`${prefixOf(dimension.table)}${column}`));
  }
  return { alias: dimension.name, expr: `"${prefixOf(dimension.table)}${dimension.column}"` };
}

/**
 * Whether traversing this step can produce more than one row per source row.
 * A filter on such a table cannot be applied by joining after aggregation without
 * multiplying the measure, so it is refused instead of silently inflating a number.
 */
function stepMultiplies(step: JoinStep): boolean {
  const relationship = step.relationship;
  if (relationship.cardinality === 'many_to_one') return step.toTable === relationship.from;
  if (relationship.cardinality === 'one_to_many') return step.toTable === relationship.to;
  return false;
}

/**
 * Split a metric's own filters into local predicates and predicates on related tables.
 * A related-table filter pulls that table in through its join path; a path that would
 * multiply the metric's rows is refused instead of inflating the aggregate.
 */
function resolveMetricFilters(
  model: SemanticModel,
  table: string,
  predicates: readonly Predicate[] | undefined,
): {
  readonly local: ResolvedPredicate[];
  readonly remote: Map<string, ResolvedPredicate[]>;
  readonly exists: ResolvedPredicate[];
  readonly correlated: ResolvedPredicate[];
} {
  const local: ResolvedPredicate[] = [];
  const remote = new Map<string, ResolvedPredicate[]>();
  const exists: ResolvedPredicate[] = [];
  const correlated: ResolvedPredicate[] = [];
  for (const predicate of predicates ?? []) {
    const resolved = resolvePredicate(model, predicate);
    if (resolved.aggregate !== undefined) {
      if (resolved.table !== table) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `aggregate filter of ${table} compares ${resolved.table}`, undefined, {
          code: 'BAD_PREDICATE',
          table,
        });
      }
      correlated.push(resolved);
      continue;
    }
    if (resolved.table === table) {
      local.push(resolved);
      continue;
    }
    const path = joinPath(model, table, resolved.table);
    if (path.some((step) => stepMultiplies(step))) {
      exists.push(semiJoin(table, path, resolved));
      continue;
    }
    const bucket = remote.get(resolved.table) ?? [];
    bucket.push(resolved);
    remote.set(resolved.table, bucket);
  }
  return { local, remote, exists, correlated };
}

/** Remote tables a predicate names, refusing paths that would multiply the base table. */
function predicateRemoteTables(model: SemanticModel, baseTable: string, predicates: readonly ResolvedPredicate[]): string[] {
  const tables = new Set<string>();
  for (const predicate of predicates) {
    if (predicate.table === baseTable || predicate.exists !== undefined) continue;
    if (joinPath(model, baseTable, predicate.table).some((step) => stepMultiplies(step))) continue;
    tables.add(predicate.table);
  }
  return [...tables];
}

/**
 * Predicates for a metric's own base read: local filters plus a semi-join for every
 * filter whose only path from the table is one-to-many.
 */
function readPredicatesFor(ctx: QueryContext, table: string): ResolvedPredicate[] {
  const local = predicatesFor(ctx, table);
  const exists: ResolvedPredicate[] = [];
  for (const predicate of ctx.predicates) {
    if (predicate.table === table) continue;
    if (predicate.aggregate !== undefined) {
      throw toNl2ChartsError(
        'NL2C_E_INVALID_INPUT',
        `an aggregate predicate on ${predicate.table} needs a metric based on ${predicate.table}`,
        undefined,
        { code: 'BAD_PREDICATE', table: predicate.table },
      );
    }
    const path = joinPath(ctx.model, table, predicate.table);
    if (path.some((step) => stepMultiplies(step))) exists.push(semiJoin(table, path, predicate));
  }
  return [...local, ...exists];
}

/**
 * Join every remote table needed by `remoteTables` onto `node`, sharing
 * intermediates. The base table is the only table whose columns keep bare
 * names; every joined table exposes `${table}__${column}`.
 */
interface JoinExtras {
  /** Extra predicates a related table must carry when it is joined, such as metric filters. */
  readonly predicates?: ReadonlyMap<string, readonly ResolvedPredicate[]>;
  /** Related tables whose join must be inner because a filter restricts them. */
  readonly inner?: ReadonlySet<string>;
}

/** Join steps for related tables, computed once so the stage list is data. */
function remoteJoinStages(ctx: QueryContext, baseTable: string, remoteTables: readonly string[], extras: JoinExtras = {}): Stage[] {
  if (remoteTables.length === 0) return [];
  const steps: JoinStep[] = [];
  const seen = new Set<string>();
  for (const remote of remoteTables) {
    for (const step of joinPath(ctx.model, baseTable, remote)) {
      const key = `${step.fromTable}.${step.fromColumn}=${step.toTable}.${step.toColumn}`;
      if (seen.has(key)) continue;
      seen.add(key);
      steps.push(step);
    }
  }
  const innerTables = new Set<string>();
  const stages: Stage[] = [];
  for (const step of steps) {
    const extraPredicates = extras.predicates?.get(step.toTable) ?? [];
    const inner =
      extras.inner?.has(step.toTable) === true ||
      ctx.predicates.some((predicate) => predicate.table === step.toTable) ||
      innerTables.has(step.fromTable);
    const leftKey = step.fromTable === baseTable ? step.fromColumn : `${prefixOf(step.fromTable)}${step.fromColumn}`;
    stages.push({
      kind: 'joinRead',
      table: step.toTable,
      predicates: [...predicatesFor(ctx, step.toTable), ...extraPredicates],
      prefix: prefixOf(step.toTable),
      pairs: [{ left: leftKey, right: `${prefixOf(step.toTable)}${step.toColumn}` }],
      joinType: inner ? 'inner' : 'left',
    });
    if (inner) innerTables.add(step.toTable);
  }
  return stages;
}

/**
 * Join the remote tables a dimension list and the query's filters need, and
 * hand back each selected dimension's group expression over the joined read.
 */
function attachStages(ctx: QueryContext, table: string, dimensions: readonly DimensionDef[]): { readonly groups: Map<string, GroupExpr>; readonly stages: Stage[] } {
  const remoteTables = [
    ...new Set([
      ...dimensions.filter((dimension) => dimension.table !== table).map((dimension) => dimension.table),
      ...predicateRemoteTables(ctx.model, table, ctx.predicates),
    ]),
  ];
  const groups = new Map<string, GroupExpr>();
  for (const dimension of dimensions) groups.set(dimension.name, sourceGroup(ctx.model, table, dimension));
  return { groups, stages: remoteJoinStages(ctx, table, remoteTables) };
}

type MeasureMetric = SimpleMetric | ExpressionMetric;

const DURATION_UNITS = new Set<DurationUnit>(['hour', 'day', 'month', 'year']);

/** The per-row value a simple or expression metric folds, validated against the model. */
function measureOf(model: SemanticModel, metric: MeasureMetric): Measure {
  if (metric.kind === 'simple') return { kind: 'column', column: metric.column };
  const { expression } = metric;
  if (!DURATION_UNITS.has(expression.unit)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `duration unit "${String(expression.unit)}" of metric "${metric.name}" is not supported`, undefined, {
      code: 'BAD_EXPRESSION',
      metric: metric.name,
      unit: expression.unit,
    });
  }
  for (const column of [expression.from, expression.to]) {
    const definition = columnOf(model, metric.table, column);
    if (definition.type !== 'date') {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `duration of metric "${metric.name}" needs date columns; ${metric.table}.${column} is ${definition.type}`, undefined, {
        code: 'BAD_EXPRESSION',
        metric: metric.name,
        column,
      });
    }
  }
  return { kind: 'date_diff', unit: expression.unit, from: expression.from, to: expression.to };
}

function frameOf(metric: CumulativeMetric): WindowFrame {
  if (metric.frame === 'unbounded') {
    if (metric.window !== undefined) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unbounded cumulative metric "${metric.name}" must not declare a window`, undefined, {
        code: 'BAD_WINDOW_SIZE',
        metric: metric.name,
        window: metric.window,
      });
    }
    return { mode: 'rows', start: 'unbounded preceding', end: 'current row' };
  }
  const width = metric.window;
  if (width === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `trailing cumulative metric "${metric.name}" needs a window`, undefined, {
      code: 'MISSING_WINDOW_SIZE',
      metric: metric.name,
    });
  }
  if (!Number.isInteger(width) || width < 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cumulative window for "${metric.name}" must be a positive integer`, undefined, {
      code: 'BAD_WINDOW_SIZE',
      metric: metric.name,
      window: width,
    });
  }
  return { mode: 'rows', start: { preceding: width - 1 }, end: 'current row' };
}

function dimensionPairs(dimensions: readonly DimensionDef[]): JoinPair[] {
  return dimensions.map((dimension) => ({ left: dimension.name, right: dimension.name }));
}

/** Project a relation to its selected dimensions plus one metric alias. */
function projectStage(dimensions: readonly DimensionDef[], alias: string): Stage {
  return {
    kind: 'project',
    columns: [
      ...dimensions.map((dimension) => ({ alias: dimension.name, source: dimension.name })),
      { alias, source: alias },
    ],
  };
}

function semiAdditiveTimeDimension(model: SemanticModel, metric: MeasureMetric): ColumnDimension {
  if (metric.timeDimension === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `semi-additive metric "${metric.name}" needs a time dimension`, undefined, {
      code: 'MISSING_TIME_DIMENSION',
      metric: metric.name,
    });
  }
  const timeDimension = dimensionOf(model, metric.timeDimension);
  if (!('column' in timeDimension) || timeDimension.kind !== 'time' || timeDimension.table !== metric.table) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `time dimension "${metric.timeDimension}" cannot order metric "${metric.name}"`, undefined, {
      code: 'BAD_TIME_DIMENSION',
      metric: metric.name,
      dimension: metric.timeDimension,
    });
  }
  return timeDimension;
}

function expandMeasure(env: PipelineEnv, metric: MeasureMetric, alias: string): Pipeline {
  const { ctx, dimensions } = env;
  const table = metric.table;
  const measure = measureOf(ctx.model, metric);
  const metricFilters = resolveMetricFilters(ctx.model, table, [...(metric.filter ?? []), ...(ctx.metricFilters.get(metric.name) ?? [])]);
  const read: ReadSource = {
    kind: 'read',
    table,
    predicates: [...readPredicatesFor(ctx, table), ...metricFilters.exists, ...metricFilters.correlated],
  };
  const metricFilterStages =
    metricFilters.remote.size === 0
      ? []
      : remoteJoinStages(ctx, table, [...metricFilters.remote.keys()], {
          predicates: metricFilters.remote,
          inner: new Set(metricFilters.remote.keys()),
        });
  const filter = metricFilters.local.length === 0 ? undefined : metricFilters.local;
  const aggregation: AggregateSpec = { type: 'agg', alias, fn: metric.aggregation, measure, ...(filter === undefined ? {} : { filter }) };

  if (metric.additivity === 'semi_additive') {
    const timeDimension = semiAdditiveTimeDimension(ctx.model, metric);
    const attach = attachStages(ctx, table, dimensions);
    const periodAlias = `${alias}__period`;
    const timeAlias = '__semi_time';
    const snapshotAlias = `${alias}__snapshot`;
    return {
      source: read,
      stages: [
        ...metricFilterStages,
        ...attach.stages,
        {
          kind: 'aggregate',
          groupBy: [columnGroup(timeAlias, timeDimension.column), ...dimensions.map((dimension) => attach.groups.get(dimension.name) as GroupExpr)],
          aggregates: [{ ...aggregation, alias: periodAlias }],
        },
        {
          kind: 'window',
          alias: snapshotAlias,
          spec: {
            fn: 'last_value',
            column: periodAlias,
            partitionBy: dimensions.map((dimension) => dimension.name),
            orderBy: [{ column: timeAlias }],
            frame: { mode: 'rows', start: 'unbounded preceding', end: 'unbounded following' },
          },
        },
        {
          kind: 'aggregate',
          groupBy: dimensions.map((dimension) => columnGroup(dimension.name, dimension.name)),
          aggregates: [{ type: 'agg', alias, fn: 'max', measure: { kind: 'column', column: snapshotAlias } }],
        },
        projectStage(dimensions, alias),
      ],
    };
  }

  if (metric.additivity === 'non_additive') {
    const attach = attachStages(ctx, table, dimensions);
    return {
      source: read,
      stages: [
        ...metricFilterStages,
        ...attach.stages,
        {
          kind: 'aggregate',
          groupBy: dimensions.map((dimension) => attach.groups.get(dimension.name) as GroupExpr),
          aggregates: [aggregation],
        },
        projectStage(dimensions, alias),
      ],
    };
  }

  const remoteTables = [
    ...new Set([
      ...dimensions.filter((dimension) => dimension.table !== table).map((dimension) => dimension.table),
      ...predicateRemoteTables(ctx.model, table, ctx.predicates),
    ]),
  ];
  const local = dimensions.filter((dimension) => dimension.table === table);
  const firstKeys = remoteTables.map((remote) => (joinPath(ctx.model, table, remote)[0] as JoinStep).fromColumn);
  const grain = ctx.metricGrain.get(metric.name) ?? metric.grain;
  const groupBy = [
    ...[...new Set([...grain, ...firstKeys])].map((column) => columnGroup(column, column)),
    ...local.map((dimension) => sourceGroup(ctx.model, table, dimension)),
  ];
  return {
    source: read,
    stages: [
      ...metricFilterStages,
      { kind: 'aggregate', groupBy, aggregates: [aggregation] },
      ...remoteJoinStages(ctx, table, remoteTables),
      {
        kind: 'aggregate',
        groupBy: dimensions.map((dimension) => rolledGroup(ctx.model, table, dimension)),
        aggregates: [{ type: 'sum', alias, source: alias }],
      },
      projectStage(dimensions, alias),
    ],
  };
}

function expandRatio(context: MacroContext, metric: RatioMetric): Pipeline {
  const { env, alias, nested } = context;
  const numerator = `${alias}__n`;
  const denominator = `${alias}__d`;
  return {
    source: metricPipeline(env, metric.numerator, numerator, nested, false),
    stages: [
      { kind: 'join', right: metricPipeline(env, metric.denominator, denominator, nested, false), pairs: dimensionPairs(env.dimensions), joinType: 'left' },
      {
        kind: 'derive',
        alias,
        expr: { type: 'binary', op: '/', left: { type: 'ref', name: numerator }, right: { type: 'ref', name: denominator } },
      },
      projectStage(env.dimensions, alias),
    ],
  };
}

function expandDerived(context: MacroContext, metric: DerivedMetric): Pipeline {
  const { env, alias, nested, topLevel } = context;
  let ast: MetricExprAst;
  try {
    ast = parseMetricExpr(metric.expr);
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cannot parse metric expression "${metric.expr}"`, error, {
      code: 'BAD_EXPRESSION',
      metric: metric.name,
    });
  }
  const names = refsOf(ast);
  if (names.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric expression "${metric.expr}" references no metric`, undefined, {
      code: 'NO_METRIC_REFS',
      metric: metric.name,
    });
  }
  const entries: { name: string; alias: string }[] = [];
  const mapping = new Map<string, string>();
  for (const ref of names) {
    const dependency = metricOf(env.ctx.model, ref);
    let entry = entries.find((candidate) => candidate.name === dependency.name);
    if (!entry) {
      entry = { name: dependency.name, alias: topLevel ? `__c${entries.length}` : `${alias}__r${entries.length}` };
      entries.push(entry);
    }
    mapping.set(ref, entry.alias);
  }
  const first = entries[0] as { name: string; alias: string };
  let pipeline = metricPipeline(env, first.name, first.alias, nested, false);
  for (const entry of entries.slice(1)) {
    pipeline = {
      source: pipeline,
      stages: [
        {
          kind: 'join',
          right: metricPipeline(env, entry.name, entry.alias, nested, false),
          pairs: dimensionPairs(env.dimensions),
          joinType: 'left',
        },
      ],
    };
  }
  return {
    source: pipeline,
    stages: [{ kind: 'derive', alias, expr: rewrite(ast, mapping) }, projectStage(env.dimensions, alias)],
  };
}

function expandCumulative(context: MacroContext, metric: CumulativeMetric): Pipeline {
  const { env, alias } = context;
  const { ctx, dimensions } = env;
  if (!dimensions.some((dimension) => dimension.name === metric.orderBy)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cumulative metric "${metric.name}" requires dimension "${metric.orderBy}"`, undefined, {
      code: 'MISSING_WINDOW_ORDER',
      metric: metric.name,
      dimension: metric.orderBy,
    });
  }
  const frame = frameOf(metric);
  const inputAlias = `${alias}__in`;
  return {
    source: expandMeasure(env, simpleOf(ctx.model, metric.input), inputAlias),
    stages: [
      {
        kind: 'window',
        alias,
        spec: {
          fn: 'sum',
          column: inputAlias,
          partitionBy: dimensions.filter((dimension) => dimension.name !== metric.orderBy).map((dimension) => dimension.name),
          orderBy: [{ column: metric.orderBy }],
          frame,
        },
      },
      projectStage(dimensions, alias),
    ],
  };
}

function expandOffset(context: MacroContext, metric: OffsetMetric): Pipeline {
  const { env, alias } = context;
  const { ctx, dimensions } = env;
  if (!dimensions.some((dimension) => dimension.name === metric.orderBy)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `offset metric "${metric.name}" requires dimension "${metric.orderBy}"`, undefined, {
      code: 'MISSING_WINDOW_ORDER',
      metric: metric.name,
      dimension: metric.orderBy,
    });
  }
  if (!Number.isInteger(metric.offset) || metric.offset === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `offset metric "${metric.name}" needs a non-zero integer offset`, undefined, {
      code: 'BAD_OFFSET',
      metric: metric.name,
      offset: metric.offset,
    });
  }
  const inputAlias = `${alias}__in`;
  return {
    source: expandMeasure(env, measureMetricOf(ctx.model, metric.input), inputAlias),
    stages: [
      {
        kind: 'window',
        alias,
        spec: {
          fn: metric.offset < 0 ? 'lag' : 'lead',
          column: inputAlias,
          offset: Math.abs(metric.offset),
          partitionBy: dimensions.filter((dimension) => dimension.name !== metric.orderBy).map((dimension) => dimension.name),
          orderBy: [{ column: metric.orderBy }],
        },
      },
      projectStage(dimensions, alias),
    ],
  };
}

function expandShare(context: MacroContext, metric: ShareMetric): Pipeline {
  const { env, alias } = context;
  const { ctx, dimensions } = env;
  const inputAlias = `${alias}__in`;
  const totalAlias = `${alias}__total`;
  return {
    source: expandMeasure(env, measureMetricOf(ctx.model, metric.input), inputAlias),
    stages: [
      { kind: 'window', alias: totalAlias, spec: { fn: 'sum', column: inputAlias } },
      {
        kind: 'derive',
        alias,
        expr: { type: 'binary', op: '/', left: { type: 'ref', name: inputAlias }, right: { type: 'ref', name: totalAlias } },
      },
      projectStage(dimensions, alias),
    ],
  };
}

function expandConversion(context: MacroContext, metric: ConversionMetric): Pipeline {
  const { env, alias } = context;
  const { ctx, dimensions } = env;
  const table = metric.table;
  const attach = attachStages(ctx, table, dimensions);
  const numerator = `${alias}__n`;
  const denominator = `${alias}__d`;
  // An empty predicate list means "every row", not a `FILTER (WHERE )` with no condition.
  const numeratorPredicates = aggregateFilter(table, metric.numerator);
  const denominatorPredicates = aggregateFilter(table, metric.denominator);
  return {
    source: { kind: 'read', table, predicates: readPredicatesFor(ctx, table) },
    stages: [
      ...attach.stages,
      {
        kind: 'aggregate',
        groupBy: dimensions.map((dimension) => attach.groups.get(dimension.name) as GroupExpr),
        aggregates: [
          {
            type: 'agg',
            alias: numerator,
            fn: 'count',
            measure: { kind: 'column', column: '*' },
            ...(numeratorPredicates.length === 0 ? {} : { filter: numeratorPredicates }),
          },
          {
            type: 'agg',
            alias: denominator,
            fn: 'count',
            measure: { kind: 'column', column: '*' },
            ...(denominatorPredicates.length === 0 ? {} : { filter: denominatorPredicates }),
          },
        ],
      },
      {
        kind: 'derive',
        alias,
        expr: { type: 'binary', op: '/', left: { type: 'ref', name: numerator }, right: { type: 'ref', name: denominator } },
      },
      projectStage(dimensions, alias),
    ],
  };
}

const TIME_SHIFT_UNITS = new Set<TimeShiftUnit>(['day', 'week', 'month', 'quarter', 'year']);
const RANK_FUNCTIONS = new Set<RankFunction>(['rank', 'dense_rank', 'row_number']);

/**
 * A calendar shift: the input is aggregated over the query's dimensions, then
 * its time dimension is moved forward by the shift and the row is relabelled.
 * A column labelled `t` therefore carries the input of `t - shift`; a period
 * with no earlier data is NULL, unlike a row offset that would read the last
 * period that happened to exist.
 */
function expandTimeShift(context: MacroContext, metric: TimeShiftMetric): Pipeline {
  const { env, alias } = context;
  const { dimensions } = env;
  const dimension = dimensions.find((candidate) => candidate.name === metric.dimension);
  if (dimension === undefined || dimension.kind !== 'time') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `time_shift metric "${metric.name}" requires a selected time dimension "${metric.dimension}"`, undefined, {
      code: 'BAD_TIME_SHIFT',
      metric: metric.name,
      dimension: metric.dimension,
    });
  }
  if (!TIME_SHIFT_UNITS.has(metric.unit)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `time_shift metric "${metric.name}" has unknown unit "${String(metric.unit)}"`, undefined, {
      code: 'BAD_TIME_SHIFT',
      metric: metric.name,
      unit: metric.unit,
    });
  }
  if (!Number.isInteger(metric.amount) || metric.amount < 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `time_shift metric "${metric.name}" needs a positive integer amount`, undefined, {
      code: 'BAD_TIME_SHIFT',
      metric: metric.name,
      amount: metric.amount,
    });
  }
  const inputAlias = `${alias}__in`;
  const shiftedAlias = `${alias}__shifted`;
  return {
    source: metricPipeline(env, metric.input, inputAlias, context.nested, false),
    stages: [
      {
        kind: 'derive',
        alias: shiftedAlias,
        expr: { type: 'date_shift', name: metric.dimension, amount: metric.amount, unit: metric.unit },
      },
      {
        kind: 'project',
        columns: [
          ...dimensions.map((entry) => ({ alias: entry.name, source: entry.name === metric.dimension ? shiftedAlias : entry.name })),
          { alias, source: inputAlias },
        ],
      },
    ],
  };
}

/** A ranking over the query's groups, partitioned by selected dimensions. */
function expandRank(context: MacroContext, metric: RankMetric): Pipeline {
  const { env, alias } = context;
  const { dimensions } = env;
  const fn = metric.fn ?? 'rank';
  if (!RANK_FUNCTIONS.has(fn)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `rank metric "${metric.name}" has unknown function "${String(fn)}"`, undefined, {
      code: 'BAD_RANK',
      metric: metric.name,
      fn,
    });
  }
  if (metric.direction !== 'asc' && metric.direction !== 'desc') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `rank metric "${metric.name}" needs direction asc or desc`, undefined, {
      code: 'BAD_RANK',
      metric: metric.name,
      direction: metric.direction,
    });
  }
  for (const name of metric.partitionBy) {
    if (!dimensions.some((dimension) => dimension.name === name)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `rank metric "${metric.name}" partitions by unselected dimension "${name}"`, undefined, {
        code: 'BAD_RANK',
        metric: metric.name,
        dimension: name,
      });
    }
  }
  const inputAlias = `${alias}__in`;
  return {
    source: metricPipeline(env, metric.input, inputAlias, context.nested, false),
    stages: [
      {
        kind: 'window',
        alias,
        spec: {
          fn,
          partitionBy: metric.partitionBy,
          orderBy: [{ column: inputAlias, direction: metric.direction }],
        },
      },
      projectStage(dimensions, alias),
    ],
  };
}

type MetricOfKind<K extends MetricDef['kind']> = Extract<MetricDef, { readonly kind: K }>;
type MetricExpander<K extends MetricDef['kind']> = (context: MacroContext, metric: MetricOfKind<K>) => Pipeline;

/** One expander per metric kind: each returns a pipeline, never plan nodes. */
const METRIC_EXPANDERS: { readonly [K in MetricDef['kind']]: MetricExpander<K> } = {
  simple: (context, metric) => expandMeasure(context.env, metric, context.alias),
  expression: (context, metric) => expandMeasure(context.env, metric, context.alias),
  ratio: expandRatio,
  derived: expandDerived,
  cumulative: expandCumulative,
  offset: expandOffset,
  share: expandShare,
  conversion: expandConversion,
  time_shift: expandTimeShift,
  rank: expandRank,
};

function expandMetric(context: MacroContext, metric: MetricDef): Pipeline {
  const expander = METRIC_EXPANDERS[metric.kind] as (context: MacroContext, metric: MetricDef) => Pipeline;
  return expander(context, metric);
}

function metricPipeline(env: PipelineEnv, name: string, alias: string, nested: readonly string[], topLevel: boolean): Pipeline {
  const metric = metricOf(env.ctx.model, name);
  if (nested.includes(metric.name)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric "${metric.name}" depends on itself`, undefined, {
      code: 'METRIC_CYCLE',
      metric: metric.name,
      path: [...nested, metric.name],
    });
  }
  return expandMetric({ env, alias, nested: [...nested, metric.name], topLevel }, metric);
}

function rewrite(ast: MetricExprAst, mapping: ReadonlyMap<string, string>): MetricExprAst {
  if (ast.type === 'ref') {
    return { type: 'ref', name: mapping.get(ast.name) as string };
  }
  if (ast.type === 'number') return ast;
  return { type: 'binary', op: ast.op, left: rewrite(ast.left, mapping), right: rewrite(ast.right, mapping) };
}

/**
 * A stage runtime backed by the plan builder, so an exported pipeline can be
 * folded against a model without reimplementing the builder.
 */
export function createStageRuntime(model: SemanticModel): StageRuntime {
  return { builder: new Builder(), model };
}

export function buildPlan(query: PlanQuery, ctx: QueryContext): Plan {
  const builder = new Builder();
  const runtime: StageRuntime = { builder, model: ctx.model };
  const env: PipelineEnv = { ctx, dimensions: ctx.dimensions };
  const dimensions = ctx.dimensions;
  const nodes = ctx.metrics.map((metric) => runPipeline(runtime, metricPipeline(env, metric.name, metric.name, [], true)));
  let node = nodes[0] as PlanNode;
  for (const next of nodes.slice(1)) node = builder.join(node, next, dimensionPairs(dimensions), 'left');

  const columns = [...dimensions.map((dimension) => dimension.name), ...ctx.metrics.map((metric) => metric.name)];
  const projected = builder.project(node, columns.map((column) => ({ alias: column, source: column })));
  const filtered = ctx.having.length === 0
    ? projected
    : builder.filter(projected, ctx.having.map((predicate) => ({ column: predicate.metric, op: predicate.op, value: predicate.value })));
  const keys = ctx.orderBy.length > 0
    ? ctx.orderBy
    : query.limit === undefined
      ? []
      : columns.map((column) => ({ field: column, direction: 'asc' as const }));
  const sorted = keys.length === 0
    ? filtered
    : builder.sort(filtered, keys.map((key) => ({ column: key.field, direction: key.direction })));
  const limited = query.limit === undefined ? sorted : builder.limit(sorted, query.limit);
  return { root: limited, columns, nodeCount: builder.size };
}

export { predicatesFor };
