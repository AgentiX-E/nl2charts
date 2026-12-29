/**
 * Stage pipelines: a metric expands into a declarative list of plan operations
 * instead of a switch over metric kinds that assembles plan nodes by hand.
 *
 * The pipeline is data. A single interpreter folds it through the builder, so
 * node numbering — and therefore the rendered SQL — stays deterministic, and a
 * new metric kind is a pipeline rather than a new branch in the planner.
 */
import type { ExprAst } from './expr.js';
import type { HavingOp, ResolvedPredicate, SemanticModel } from './model.js';
import type { AggregateSpec, GroupExpr, PlanNode, SetOpKind, WindowSpec } from './plan.js';

export interface JoinPair {
  readonly left: string;
  readonly right: string;
}

/** The initial read of a pipeline. */
export interface ReadSource {
  readonly kind: 'read';
  readonly table: string;
  readonly predicates: readonly ResolvedPredicate[];
  readonly prefix?: string;
}

/** A post-aggregation filter on a metric column. */
export interface StageFilter {
  readonly column: string;
  readonly op: HavingOp;
  readonly value: number;
}

export interface StageSortKey {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
}

export interface StageColumn {
  readonly alias: string;
  readonly source: string;
}

/**
 * One relation-to-relation step. `join` continues from an arbitrary pipeline
 * (a child metric), while `joinRead` reads and joins a related table in one
 * step so the read node is allocated at exactly the position it would have
 * been written by hand.
 */
export type Stage =
  | { readonly kind: 'aggregate'; readonly groupBy: readonly GroupExpr[]; readonly aggregates: readonly AggregateSpec[] }
  | { readonly kind: 'window'; readonly alias: string; readonly spec: WindowSpec }
  | { readonly kind: 'derive'; readonly alias: string; readonly expr: ExprAst }
  | { readonly kind: 'join'; readonly right: Pipeline; readonly pairs: readonly JoinPair[]; readonly joinType: 'left' | 'inner' }
  | { readonly kind: 'joinRead'; readonly table: string; readonly predicates: readonly ResolvedPredicate[]; readonly prefix: string; readonly pairs: readonly JoinPair[]; readonly joinType: 'left' | 'inner' }
  | { readonly kind: 'setOp'; readonly op: SetOpKind; readonly all: boolean; readonly right: Pipeline }
  | { readonly kind: 'filter'; readonly predicates: readonly StageFilter[] }
  | { readonly kind: 'project'; readonly columns: readonly StageColumn[] }
  | { readonly kind: 'sort'; readonly keys: readonly StageSortKey[] }
  | { readonly kind: 'limit'; readonly count: number };

/**
 * A pipeline starts from a table read or from the relation another pipeline
 * produced, then applies its stages left to right.
 */
export interface Pipeline {
  readonly source: ReadSource | Pipeline;
  readonly stages: readonly Stage[];
}

/** The subset of the plan builder a pipeline needs. */
export interface StageBuilder {
  read(model: SemanticModel, table: string, predicates: readonly ResolvedPredicate[], prefix?: string): PlanNode;
  aggregate(input: PlanNode, groupBy: readonly GroupExpr[], aggregates: readonly AggregateSpec[]): PlanNode;
  window(input: PlanNode, alias: string, spec: WindowSpec): PlanNode;
  compute(input: PlanNode, alias: string, expr: ExprAst): PlanNode;
  join(left: PlanNode, right: PlanNode, pairs: readonly JoinPair[], joinType?: 'left' | 'inner'): PlanNode;
  setOp(left: PlanNode, right: PlanNode, op: SetOpKind, all: boolean): PlanNode;
  project(input: PlanNode, columns: readonly StageColumn[]): PlanNode;
  filter(input: PlanNode, predicates: readonly StageFilter[]): PlanNode;
  sort(input: PlanNode, keys: readonly StageSortKey[]): PlanNode;
  limit(input: PlanNode, count: number): PlanNode;
}

export interface StageRuntime {
  readonly builder: StageBuilder;
  readonly model: SemanticModel;
}

function isReadSource(source: ReadSource | Pipeline): source is ReadSource {
  return 'kind' in source && source.kind === 'read';
}

/**
 * Apply one stage to a relation. Joins run their right-hand pipeline at the
 * point the stage is applied, which keeps node allocation order stable.
 */
export function applyStage(runtime: StageRuntime, node: PlanNode, stage: Stage): PlanNode {
  const { builder, model } = runtime;
  switch (stage.kind) {
    case 'aggregate':
      return builder.aggregate(node, stage.groupBy, stage.aggregates);
    case 'window':
      return builder.window(node, stage.alias, stage.spec);
    case 'derive':
      return builder.compute(node, stage.alias, stage.expr);
    case 'join':
      return builder.join(node, runPipeline(runtime, stage.right), stage.pairs, stage.joinType);
    case 'joinRead': {
      const right = builder.read(model, stage.table, stage.predicates, stage.prefix);
      return builder.join(node, right, stage.pairs, stage.joinType);
    }
    case 'setOp':
      return builder.setOp(node, runPipeline(runtime, stage.right), stage.op, stage.all);
    case 'filter':
      return builder.filter(node, stage.predicates);
    case 'project':
      return builder.project(node, stage.columns);
    case 'sort':
      return builder.sort(node, stage.keys);
    case 'limit':
      return builder.limit(node, stage.count);
  }
}

/** Fold a pipeline into one plan node. */
export function runPipeline(runtime: StageRuntime, pipeline: Pipeline): PlanNode {
  const start = isReadSource(pipeline.source)
    ? runtime.builder.read(runtime.model, pipeline.source.table, pipeline.source.predicates, pipeline.source.prefix)
    : runPipeline(runtime, pipeline.source);
  let node = start;
  for (const stage of pipeline.stages) node = applyStage(runtime, node, stage);
  return node;
}
