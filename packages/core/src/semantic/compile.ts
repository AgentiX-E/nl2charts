import { createCallbackRuntime, isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Dimensions, ObservabilityOptions, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import type { MetricQuery, SemanticModel } from './model.js';
import { buildContext } from './model.js';
import type { Plan, PlanNode } from './plan.js';
import { buildPlan } from './plan.js';
import { optimizePlan } from './optimize.js';
import { lowerPlan, renderSqlPlan } from './render.js';
import type { SqlPlan } from './render.js';
import { assertTargetSupports } from './targets/assert.js';
import { DEFAULT_IRI_BASE, deriveGraphMapping } from './targets/mapping.js';
import { renderSparqlPlan } from './targets/sparql.js';
import { renderCypherPlan } from './targets/cypher.js';
import type { GraphMapping, QueryTarget } from './targets/types.js';

export interface CompileOptions {
  /** Turning this off must not change the rows, only the SQL. */
  readonly optimize?: boolean;
  /** Output language; `'sql'` when omitted, which keeps every existing call byte-identical. */
  readonly target?: QueryTarget;
  /** Graph naming map for `sparql`/`cypher`; derived from the model when omitted. */
  readonly mapping?: GraphMapping;
  /** Shorthand for the derived mapping's IRI base. */
  readonly iriBase?: string;
  /** Optional observability for the synchronous semantic-compile surface. */
  readonly observability?: ObservabilityOptions;
  /** Optional observation callbacks (sync only) for the semantic-compile surface. */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions attached to this compile's events and nodes. */
  readonly dimensions?: Dimensions;
}

export interface CompileSqlOptions extends CompileOptions {
  readonly target?: 'sql';
}

export interface CompileGraphOptions extends CompileOptions {
  readonly target: 'sparql' | 'cypher';
}

interface CompiledBase {
  readonly target: QueryTarget;
  /** Canonical statement for the target; equal to `sql` for the SQL target. */
  readonly statement: string;
  readonly columns: readonly string[];
  readonly plan: Plan;
  readonly optimizedPlan: PlanNode;
}

export interface CompiledSqlQuery extends CompiledBase {
  readonly target: 'sql';
  /** Kept so every existing caller and snapshot compiles unchanged. */
  readonly sql: string;
  readonly sqlPlan: SqlPlan;
}

export interface CompiledGraphQuery extends CompiledBase {
  readonly target: 'sparql' | 'cypher';
  readonly mapping: GraphMapping;
}

export type CompiledQuery = CompiledSqlQuery | CompiledGraphQuery;

/**
 * Four stages for SQL — Plan, Optimize, Lower, Render — and the same plan for a graph target:
 * the capability profile is checked first, so a query the target cannot express is refused by
 * name before anything is built. The SQL target's output is unchanged.
 */
export function compileQuery(query: MetricQuery, model: SemanticModel, options?: CompileSqlOptions): CompiledSqlQuery;
export function compileQuery(query: MetricQuery, model: SemanticModel, options: CompileGraphOptions): CompiledGraphQuery;
export function compileQuery(query: MetricQuery, model: SemanticModel, options?: CompileOptions): CompiledQuery;
export function compileQuery(query: MetricQuery, model: SemanticModel, options: CompileOptions = {}): CompiledQuery {
  const runtime = createCallbackRuntime({
    ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    ...(options.dimensions === undefined ? {} : { dimensions: options.dimensions }),
    surface: 'semantic_compile',
  });
  const target: QueryTarget = options.target ?? 'sql';
  const trace = runtime.startTrace('semantic_compile', { attrs: { 'nl2charts.target': target } });
  const compileNode = runtime.startNode('semantic.compile', {
    target,
    metricCount: model.metrics.length,
  });
  const reportValidation = (ok: boolean, reason?: string): void => {
    const node = runtime.startNode('validate', { validator: 'semantic.query', target: 'semantic_query' });
    runtime.validation({
      stage: 'validate',
      validator: 'semantic.query',
      target: 'semantic_query',
      ok,
      ...(reason === undefined ? {} : { reason }),
    });
    node.end({
      payload: { ok, ...(reason === undefined ? {} : { reason }) },
      status: ok ? 'ok' : 'skipped',
    });
  };
  const run = (): CompiledQuery => {
  if (target === 'sql') {
    const context = buildContext(query, model);
    const plan = buildPlan(query, context);
    const optimizedPlan = options.optimize === false ? plan.root : optimizePlan(plan.root);
    const sqlPlan = lowerPlan(optimizedPlan, plan.columns);
    const sql = renderSqlPlan(sqlPlan);
    return { target: 'sql', statement: sql, sql, columns: plan.columns, plan, optimizedPlan, sqlPlan };
  }
  assertTargetSupports(model, query, target, options);
  const mapping = options.mapping ?? deriveGraphMapping(model, { iriBase: options.iriBase ?? DEFAULT_IRI_BASE });
  const context = buildContext(query, model);
  const plan = buildPlan(query, context);
  const optimizedPlan = options.optimize === false ? plan.root : optimizePlan(plan.root);
  if (target === 'sparql') {
    const statement = renderSparqlPlan(optimizedPlan, plan.columns, model, mapping);
    return { target: 'sparql', statement, columns: plan.columns, plan, optimizedPlan, mapping };
  }
  const statement = renderCypherPlan(optimizedPlan, plan.columns, model, mapping);
  return { target: 'cypher', statement, columns: plan.columns, plan, optimizedPlan, mapping };
  };
  try {
    const compiled = run();
    reportValidation(true);
    compileNode.end({ payload: { ok: true, statementChars: compiled.statement.length } });
    runtime.finishTrace(trace, { status: 'ok' });
    return compiled;
  } catch (error) {
    const code = isNl2ChartsError(error) ? error.code : undefined;
    reportValidation(false, code ?? 'compile-failed');
    compileNode.end({
      payload: { ok: false },
      status: 'error',
      ...(code === undefined ? {} : { errorCode: code }),
    });
    runtime.finishTrace(trace, { status: 'refused', ...(code === undefined ? {} : { errorCode: code }) });
    throw error;
  }
}

/** Return the optimized dataflow plan (the "how was this number computed" view). */
export function explainQuery(query: MetricQuery, model: SemanticModel): PlanNode {
  return compileQuery(query, model).optimizedPlan;
}
