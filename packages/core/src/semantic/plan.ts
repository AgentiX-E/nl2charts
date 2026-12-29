import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Aggregation, CumulativeMetric, DimensionDef, DurationUnit, ExpressionMetric, HavingOp, MetricDef, Predicate, QueryContext, ResolvedPredicate, SemanticModel, SimpleMetric } from './model.js';
import { columnOf, dimensionOf, joinPath, metricOf, resolvePredicate, tableOf } from './model.js';
import type { JoinStep } from './model.js';
import { parseMetricExpr, refsOf } from './expr.js';
import type { ExprAst } from './expr.js';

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

interface Chain {
  readonly node: PlanNode;
  readonly columns: readonly string[];
}

interface Component {
  readonly metric: MetricDef;
  readonly alias: string;
}

interface ChainEnv {
  readonly builder: Builder;
  readonly ctx: QueryContext;
  readonly dimensions: readonly DimensionDef[];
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

function dimensionGroup(dimension: DimensionDef, source: string): GroupExpr {
  if (dimension.kind === 'time' && dimension.grain !== undefined) {
    return { alias: dimension.name, expr: `date_trunc('${dimension.grain}', "${source}")` };
  }
  return { alias: dimension.name, expr: `"${source}"` };
}

/** Joined reads carry their table name in the alias so a remote column cannot collide with a local one. */
function prefixOf(table: string): string {
  return `${table}__`;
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

function joinRemoteTables(
  builder: Builder,
  ctx: QueryContext,
  baseTable: string,
  node: PlanNode,
  remoteTables: readonly string[],
  extras: JoinExtras = {},
): PlanNode {
  if (remoteTables.length === 0) return node;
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
  for (const step of steps) {
    const extraPredicates = extras.predicates?.get(step.toTable) ?? [];
    const right = builder.read(
      ctx.model,
      step.toTable,
      [...predicatesFor(ctx, step.toTable), ...extraPredicates],
      prefixOf(step.toTable),
    );
    const leftKey = step.fromTable === baseTable ? step.fromColumn : `${prefixOf(step.fromTable)}${step.fromColumn}`;
    const rightKey = `${prefixOf(step.toTable)}${step.toColumn}`;
    const inner =
      extras.inner?.has(step.toTable) === true ||
      ctx.predicates.some((predicate) => predicate.table === step.toTable) ||
      innerTables.has(step.fromTable);
    node = builder.join(node, right, [{ left: leftKey, right: rightKey }], inner ? 'inner' : 'left');
    if (inner) innerTables.add(step.toTable);
  }
  return node;
}

/** Join remote dimension tables onto a per-grain node. */
function attachDimensions(
  builder: Builder,
  ctx: QueryContext,
  table: string,
  node: PlanNode,
  dimensions: readonly DimensionDef[],
): { node: PlanNode; sources: Map<string, string> } {
  const sources = new Map<string, string>();
  for (const dimension of dimensions.filter((candidate) => candidate.table === table)) {
    sources.set(dimension.name, dimension.column);
  }
  const remoteTables = [
    ...new Set([
      ...dimensions.filter((dimension) => dimension.table !== table).map((dimension) => dimension.table),
      ...predicateRemoteTables(ctx.model, table, ctx.predicates),
    ]),
  ];
  node = joinRemoteTables(builder, ctx, table, node, remoteTables);
  for (const dimension of dimensions.filter((candidate) => candidate.table !== table)) {
    sources.set(dimension.name, `${prefixOf(dimension.table)}${dimension.column}`);
  }
  return { node, sources };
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

function chainForSemiAdditive(
  env: ChainEnv,
  metric: MeasureMetric,
  alias: string,
  read: PlanNode,
  measure: Measure,
  filter: ResolvedPredicate[] | undefined,
): Chain {
  const { builder, ctx, dimensions } = env;
  if (metric.timeDimension === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `semi-additive metric "${metric.name}" needs a time dimension`, undefined, {
      code: 'MISSING_TIME_DIMENSION',
      metric: metric.name,
    });
  }
  const timeDimension = dimensionOf(ctx.model, metric.timeDimension);
  if (timeDimension.kind !== 'time' || timeDimension.table !== metric.table) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `time dimension "${metric.timeDimension}" cannot order metric "${metric.name}"`, undefined, {
      code: 'BAD_TIME_DIMENSION',
      metric: metric.name,
      dimension: metric.timeDimension,
    });
  }
  const attached = attachDimensions(builder, ctx, metric.table, read, dimensions);
  const periodAlias = `${alias}__period`;
  const timeAlias = '__semi_time';
  const stage = builder.aggregate(
    attached.node,
    [columnGroup(timeAlias, timeDimension.column), ...dimensions.map((dimension) => dimensionGroup(dimension, attached.sources.get(dimension.name) as string))],
    [{ type: 'agg', alias: periodAlias, fn: metric.aggregation, measure, ...(filter === undefined ? {} : { filter }) }],
  );
  const snapshotAlias = `${alias}__snapshot`;
  const windowed = builder.window(stage, snapshotAlias, {
    fn: 'last_value',
    column: periodAlias,
    partitionBy: dimensions.map((dimension) => dimension.name),
    orderBy: [{ column: timeAlias }],
    frame: { mode: 'rows', start: 'unbounded preceding', end: 'unbounded following' },
  });
  const restored = builder.aggregate(
    windowed,
    dimensions.map((dimension) => columnGroup(dimension.name, dimension.name)),
    [{ type: 'agg', alias, fn: 'max', measure: { kind: 'column', column: snapshotAlias } }],
  );
  const dimensionAliases = dimensions.map((dimension) => dimension.name);
  return {
    node: builder.project(restored, [...dimensionAliases.map((name) => ({ alias: name, source: name })), { alias, source: alias }]),
    columns: [...dimensionAliases, alias],
  };
}

function chainForMeasure(env: ChainEnv, metric: MeasureMetric, alias: string): Chain {
  const { builder, ctx, dimensions } = env;
  const table = metric.table;
  const measure = measureOf(ctx.model, metric);
  const metricFilters = resolveMetricFilters(ctx.model, table, metric.filter);
  const readNode = builder.read(ctx.model, table, [
    ...readPredicatesFor(ctx, table),
    ...metricFilters.exists,
    ...metricFilters.correlated,
  ]);
  const read =
    metricFilters.remote.size === 0
      ? readNode
      : joinRemoteTables(builder, ctx, table, readNode, [...metricFilters.remote.keys()], {
          predicates: metricFilters.remote,
          inner: new Set(metricFilters.remote.keys()),
        });
  const filter = metricFilters.local.length === 0 ? undefined : metricFilters.local;
  const dimensionAliases = dimensions.map((dimension) => dimension.name);

  if (metric.additivity === 'semi_additive') return chainForSemiAdditive(env, metric, alias, read, measure, filter);

  if (metric.additivity === 'non_additive') {
    const attached = attachDimensions(builder, ctx, table, read, dimensions);
    const aggregated = builder.aggregate(
      attached.node,
      dimensions.map((dimension) => dimensionGroup(dimension, attached.sources.get(dimension.name) as string)),
      [{ type: 'agg', alias, fn: metric.aggregation, measure, ...(filter === undefined ? {} : { filter }) }],
    );
    return { node: builder.project(aggregated, [...dimensionAliases.map((name) => ({ alias: name, source: name })), { alias, source: alias }]), columns: [...dimensionAliases, alias] };
  }

  const remoteTables = [
    ...new Set([
      ...dimensions.filter((dimension) => dimension.table !== table).map((dimension) => dimension.table),
      ...predicateRemoteTables(ctx.model, table, ctx.predicates),
    ]),
  ];
  const local = dimensions.filter((dimension) => dimension.table === table);
  const firstKeys = remoteTables.map((remote) => (joinPath(ctx.model, table, remote)[0] as JoinStep).fromColumn);
  const groupBy = [
    ...[...new Set([...metric.grain, ...firstKeys])].map((column) => columnGroup(column, column)),
    ...local.map((dimension) => dimensionGroup(dimension, dimension.column)),
  ];
  let node = builder.aggregate(read, groupBy, [
    { type: 'agg', alias, fn: metric.aggregation, measure, ...(filter === undefined ? {} : { filter }) },
  ]);
  node = joinRemoteTables(builder, ctx, table, node, remoteTables);
  const sources = new Map<string, string>(local.map((dimension) => [dimension.name, dimension.name]));
  for (const dimension of dimensions.filter((candidate) => candidate.table !== table)) {
    sources.set(dimension.name, `${prefixOf(dimension.table)}${dimension.column}`);
  }
  const rolled = builder.aggregate(
    node,
    dimensions.map((dimension) => columnGroup(dimension.name, sources.get(dimension.name) as string)),
    [{ type: 'sum', alias, source: alias }],
  );
  return { node: builder.project(rolled, [...dimensionAliases.map((name) => ({ alias: name, source: name })), { alias, source: alias }]), columns: [...dimensionAliases, alias] };
}

function joinChains(builder: Builder, left: Chain, right: Chain, dimensions: readonly DimensionDef[]): Chain {
  const pairs = dimensions.map((dimension) => ({ left: dimension.name, right: dimension.name }));
  const node = builder.join(left.node, right.node, pairs);
  return { node, columns: [...left.columns, ...right.columns.filter((column) => !left.columns.includes(column))] };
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

function chainForMetric(
  env: ChainEnv,
  name: string,
  alias: string,
  stack: readonly string[],
  topLevel: boolean,
): Chain {
  const { builder, ctx, dimensions } = env;
  const metric = metricOf(ctx.model, name);
  if (stack.includes(metric.name)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric "${metric.name}" depends on itself`, undefined, {
      code: 'METRIC_CYCLE',
      metric: metric.name,
      path: [...stack, metric.name],
    });
  }
  const nested = [...stack, metric.name];
  const dimensionNames = dimensions.map((dimension) => dimension.name);
  const finish = (node: PlanNode): Chain => ({
    node: builder.project(node, [...dimensionNames.map((dimension) => ({ alias: dimension, source: dimension })), { alias, source: alias }]),
    columns: [...dimensionNames, alias],
  });

  if (metric.kind === 'simple' || metric.kind === 'expression') return chainForMeasure(env, metric, alias);

  if (metric.kind === 'ratio') {
    const left = chainForMetric(env, metric.numerator, `${alias}__n`, nested, false);
    const right = chainForMetric(env, metric.denominator, `${alias}__d`, nested, false);
    const joined = joinChains(builder, left, right, dimensions);
    const computed = builder.compute(joined.node, alias, {
      type: 'binary',
      op: '/',
      left: { type: 'ref', name: `${alias}__n` },
      right: { type: 'ref', name: `${alias}__d` },
    });
    return finish(computed);
  }

  if (metric.kind === 'derived') {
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
    const entries: { name: string; alias: string }[] = [];
    const mapping = new Map<string, string>();
    for (const ref of names) {
      const dependency = metricOf(ctx.model, ref);
      let entry = entries.find((candidate) => candidate.name === dependency.name);
      if (!entry) {
        entry = { name: dependency.name, alias: topLevel ? `__c${entries.length}` : `${alias}__r${entries.length}` };
        entries.push(entry);
      }
      mapping.set(ref, entry.alias);
    }
    const first = entries[0] as { name: string; alias: string };
    let chain = chainForMetric(env, first.name, first.alias, nested, false);
    for (const entry of entries.slice(1)) {
      chain = joinChains(builder, chain, chainForMetric(env, entry.name, entry.alias, nested, false), dimensions);
    }
    const computed = builder.compute(chain.node, alias, rewrite(ast, mapping));
    return finish(computed);
  }

  if (metric.kind === 'cumulative') {
    if (!dimensions.some((dimension) => dimension.name === metric.orderBy)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `cumulative metric "${metric.name}" requires dimension "${metric.orderBy}"`, undefined, {
        code: 'MISSING_WINDOW_ORDER',
        metric: metric.name,
        dimension: metric.orderBy,
      });
    }
    const frame = frameOf(metric);
    const input = simpleOf(ctx.model, metric.input);
    const inputAlias = `${alias}__in`;
    const base = chainForMeasure(env, input, inputAlias);
    const partition = dimensionNames.filter((name) => name !== metric.orderBy);
    const windowed = builder.window(base.node, alias, {
      fn: 'sum',
      column: inputAlias,
      partitionBy: partition,
      orderBy: [{ column: metric.orderBy }],
      frame,
    });
    return finish(windowed);
  }

  if (metric.kind === 'offset') {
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
    const base = chainForMeasure(env, measureMetricOf(ctx.model, metric.input), `${alias}__in`);
    const partition = dimensionNames.filter((name) => name !== metric.orderBy);
    const windowed = builder.window(base.node, alias, {
      fn: metric.offset < 0 ? 'lag' : 'lead',
      column: `${alias}__in`,
      offset: Math.abs(metric.offset),
      partitionBy: partition,
      orderBy: [{ column: metric.orderBy }],
    });
    return finish(windowed);
  }

  if (metric.kind === 'share') {
    const inputAlias = `${alias}__in`;
    const totalAlias = `${alias}__total`;
    const base = chainForMeasure(env, measureMetricOf(ctx.model, metric.input), inputAlias);
    const total = builder.window(base.node, totalAlias, { fn: 'sum', column: inputAlias });
    const computed = builder.compute(total, alias, {
      type: 'binary',
      op: '/',
      left: { type: 'ref', name: inputAlias },
      right: { type: 'ref', name: totalAlias },
    });
    return finish(computed);
  }

  const table = metric.table;
  const read = builder.read(ctx.model, table, readPredicatesFor(ctx, table));
  const attached = attachDimensions(builder, ctx, table, read, dimensions);
  const numerator = `${alias}__n`;
  const denominator = `${alias}__d`;
  const aggregated = builder.aggregate(
    attached.node,
    dimensions.map((dimension) => dimensionGroup(dimension, attached.sources.get(dimension.name) as string)),
    [
      { type: 'agg', alias: numerator, fn: 'count', measure: { kind: 'column', column: '*' }, filter: aggregateFilter(table, metric.numerator) },
      { type: 'agg', alias: denominator, fn: 'count', measure: { kind: 'column', column: '*' }, filter: aggregateFilter(table, metric.denominator) },
    ],
  );
  const computed = builder.compute(aggregated, alias, {
    type: 'binary',
    op: '/',
    left: { type: 'ref', name: numerator },
    right: { type: 'ref', name: denominator },
  });
  return finish(computed);
}

function rewrite(ast: ExprAst, mapping: ReadonlyMap<string, string>): ExprAst {
  if (ast.type === 'ref') {
    return { type: 'ref', name: mapping.get(ast.name) as string };
  }
  if (ast.type === 'number') return ast;
  return { type: 'binary', op: ast.op, left: rewrite(ast.left, mapping), right: rewrite(ast.right, mapping) };
}

export function buildPlan(query: PlanQuery, ctx: QueryContext): Plan {
  const env: ChainEnv = { builder: new Builder(), ctx, dimensions: ctx.dimensions };
  const dimensions = ctx.dimensions;
  const chains = ctx.metrics.map((metric) => chainForMetric(env, metric.name, metric.name, [], true));
  let chain = chains[0] as Chain;
  for (const next of chains.slice(1)) chain = joinChains(env.builder, chain, next, dimensions);

  const columns = [...dimensions.map((dimension) => dimension.name), ...ctx.metrics.map((metric) => metric.name)];
  const projected = env.builder.project(chain.node, columns.map((column) => ({ alias: column, source: column })));
  const filtered = ctx.having.length === 0
    ? projected
    : env.builder.filter(projected, ctx.having.map((predicate) => ({ column: predicate.metric, op: predicate.op, value: predicate.value })));
  const keys = ctx.orderBy.length > 0
    ? ctx.orderBy
    : query.limit === undefined
      ? []
      : columns.map((column) => ({ field: column, direction: 'asc' as const }));
  const sorted = keys.length === 0
    ? filtered
    : env.builder.sort(filtered, keys.map((key) => ({ column: key.field, direction: key.direction })));
  const limited = query.limit === undefined ? sorted : env.builder.limit(sorted, query.limit);
  return { root: limited, columns, nodeCount: env.builder.size };
}

export { predicatesFor };
