import type { MetricQuery, SemanticModel } from './model.js';
import { buildContext } from './model.js';
import type { Plan, PlanNode } from './plan.js';
import { buildPlan } from './plan.js';
import { optimizePlan } from './optimize.js';
import { lowerPlan, renderSqlPlan } from './render.js';
import type { SqlPlan } from './render.js';

export interface CompileOptions {
  /** Turning this off must not change the rows, only the SQL. */
  readonly optimize?: boolean;
}

export interface CompiledQuery {
  readonly sql: string;
  readonly columns: readonly string[];
  readonly plan: Plan;
  readonly optimizedPlan: PlanNode;
  readonly sqlPlan: SqlPlan;
}

/**
 * Four stages: Plan -> Optimize -> Lower -> Render.
 * The returned SQL is the only artefact a caller executes; the plan is exposed
 * so an explanation can be rendered without parsing SQL back.
 */
export function compileQuery(query: MetricQuery, model: SemanticModel, options: CompileOptions = {}): CompiledQuery {
  const context = buildContext(query, model);
  const plan = buildPlan(query, context);
  const optimizedPlan = options.optimize === false ? plan.root : optimizePlan(plan.root);
  const sqlPlan = lowerPlan(optimizedPlan, plan.columns);
  return { sql: renderSqlPlan(sqlPlan), columns: plan.columns, plan, optimizedPlan, sqlPlan };
}

/** Return the optimized dataflow plan (the "how was this number computed" view). */
export function explainQuery(query: MetricQuery, model: SemanticModel): PlanNode {
  return compileQuery(query, model).optimizedPlan;
}
