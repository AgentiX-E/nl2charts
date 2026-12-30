import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { DimensionDef, MetricDef, MetricQuery, QueryContext, ResolvedPredicate, SemanticModel } from '../model.js';
import { buildContext, joinPath } from '../model.js';
import { componentsOf } from '../plan.js';
import { targetCapabilities } from './capabilities.js';
import { DEFAULT_IRI_BASE, deriveGraphMapping } from './mapping.js';
import type { GraphMapping, MetricKind, QueryTarget, TargetCapabilities } from './types.js';

export interface TargetSupportOptions {
  readonly mapping?: GraphMapping;
  readonly iriBase?: string;
}

interface ExpandedMetric {
  readonly metric: MetricDef;
  readonly kind: MetricKind;
}

/**
 * The selected metrics plus every metric they expand through. A derived metric over a
 * cumulative one is still a window query, so the profile has to be checked on the whole set
 * and not only on the names the query typed.
 */
function expandMetrics(model: SemanticModel, selected: readonly MetricDef[]): ExpandedMetric[] {
  const out: ExpandedMetric[] = [];
  const visited = new Set<string>();
  const visit = (metric: MetricDef): void => {
    if (visited.has(metric.name)) return;
    visited.add(metric.name);
    out.push({ metric, kind: metric.kind });
    for (const component of componentsOf(model, metric)) visit(component.metric);
  };
  for (const metric of selected) visit(metric);
  return out;
}

function predicateTables(predicate: ResolvedPredicate, tables: Set<string>): void {
  tables.add(predicate.table);
  // A correlated aggregate predicate joins a related table the read itself does not name.
  if (predicate.aggregate !== undefined) {
    tables.add(predicate.aggregate.table);
    tables.add(predicate.aggregate.againstTable);
    for (const step of predicate.aggregate.steps) {
      tables.add(step.fromTable);
      tables.add(step.toTable);
    }
  }
}

/**
 * Every table a query would read: leaf metric tables, selected dimensions, filter tables
 * (including semi-join and aggregate-predicate paths) and the intermediate tables of the join
 * path from the first metric's table. A graph target needs a node identity for each of them.
 */
function referencedTables(model: SemanticModel, context: QueryContext, expanded: readonly ExpandedMetric[]): Set<string> {
  const tables = new Set<string>();
  for (const { metric } of expanded) {
    if (metric.kind === 'simple' || metric.kind === 'expression' || metric.kind === 'conversion') {
      tables.add(metric.table);
    }
  }
  for (const dimension of context.dimensions) tables.add(dimension.table);
  for (const predicate of context.predicates) predicateTables(predicate, tables);
  // The first inserted table is the first leaf metric's table; every metric chain ends in a
  // leaf, so the set is never empty here.
  const anchor = tables.values().next().value as string;
  for (const table of [...tables]) {
    if (table === anchor) continue;
    for (const step of joinPath(model, anchor, table)) {
      tables.add(step.fromTable);
      tables.add(step.toTable);
    }
  }
  return tables;
}

function assertMetricKinds(
  target: QueryTarget,
  capabilities: TargetCapabilities,
  expanded: readonly ExpandedMetric[],
): void {
  for (const { metric, kind } of expanded) {
    if (!capabilities.metricKinds.includes(kind)) {
      throw toNl2ChartsError(
        'NL2C_E_NOT_SUPPORTED',
        `target "${target}" cannot lower ${kind} metric "${metric.name}"`,
        undefined,
        { code: 'TARGET_UNSUPPORTED_METRIC', target, metric: metric.name, kind },
      );
    }
    // Median has no exact SPARQL or openCypher aggregate; SQL is the only target that spells it.
    if (capabilities.target !== 'sql' && (metric.kind === 'simple' || metric.kind === 'expression') && metric.aggregation === 'median') {
      throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `target "${target}" cannot lower the median aggregate of metric "${metric.name}"`, undefined, {
        code: 'TARGET_UNSUPPORTED_FEATURE',
        target,
        feature: 'medianAggregate',
        metric: metric.name,
      });
    }
  }
}

function assertFilteredAggregates(
  target: QueryTarget,
  capabilities: TargetCapabilities,
  context: QueryContext,
  expanded: readonly ExpandedMetric[],
): void {
  if (capabilities.filteredAggregate) return;
  if (context.metricFilters.size > 0) {
    throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `target "${target}" cannot express query.metricFilters`, undefined, {
      code: 'TARGET_UNSUPPORTED_FEATURE',
      target,
      feature: 'filteredAggregate',
      where: 'query.metricFilters',
    });
  }
  for (const { metric } of expanded) {
    if ((metric.kind === 'simple' || metric.kind === 'expression') && (metric.filter?.length ?? 0) > 0) {
      throw toNl2ChartsError(
        'NL2C_E_NOT_SUPPORTED',
        `target "${target}" cannot express the aggregate filter of metric "${metric.name}"`,
        undefined,
        { code: 'TARGET_UNSUPPORTED_FEATURE', target, feature: 'filteredAggregate', where: 'metric.filter', metric: metric.name },
      );
    }
  }
}

function assertDimensions(target: QueryTarget, capabilities: TargetCapabilities, dimensions: readonly DimensionDef[]): void {
  for (const dimension of dimensions) {
    if ('expr' in dimension && !capabilities.expressions) {
      throw toNl2ChartsError(
        'NL2C_E_NOT_SUPPORTED',
        `target "${target}" cannot express derived dimension "${dimension.name}"`,
        undefined,
        { code: 'TARGET_UNSUPPORTED_FEATURE', target, feature: 'derivedDimension', dimension: dimension.name },
      );
    }
    if (dimension.kind === 'time') {
      const grain = dimension.grain;
      if (grain !== undefined && !capabilities.timeGrains.includes(grain)) {
        throw toNl2ChartsError(
          'NL2C_E_NOT_SUPPORTED',
          `target "${target}" cannot truncate dimension "${dimension.name}" to ${grain}`,
          undefined,
          { code: 'TARGET_UNSUPPORTED_FEATURE', target, feature: 'timeGrain', dimension: dimension.name, grain },
        );
      }
    }
  }
}

/**
 * Refuse a query the target cannot express, before any plan is built.
 *
 * The detail codes are stable: `TARGET_UNSUPPORTED_METRIC` names the metric kind,
 * `TARGET_UNSUPPORTED_FEATURE` names the feature (filtered aggregate, inner grain, derived
 * dimension, time grain) and `MISSING_GRAPH_KEY` names the table without a node identity. A
 * refusal is always preferred to an approximation: a query lowered to something that means
 * slightly less is a wrong number, not a portability win.
 */
export function assertTargetSupports(
  model: SemanticModel,
  query: MetricQuery,
  target: QueryTarget,
  options: TargetSupportOptions = {},
): void {
  const capabilities = targetCapabilities(target);
  const context = buildContext(query, model);
  const expanded = expandMetrics(model, context.metrics);
  assertMetricKinds(target, capabilities, expanded);
  assertFilteredAggregates(target, capabilities, context, expanded);
  assertDimensions(target, capabilities, context.dimensions);
  if (!capabilities.window) {
    for (const { metric } of expanded) {
      if ((metric.kind === 'simple' || metric.kind === 'expression') && metric.additivity === 'semi_additive') {
        throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `target "${target}" cannot express the window a semi-additive metric "${metric.name}" needs`, undefined, {
          code: 'TARGET_UNSUPPORTED_FEATURE',
          target,
          feature: 'window',
          metric: metric.name,
        });
      }
    }
  }
  if (!capabilities.aggregatePredicates) {
    for (const predicate of context.predicates) {
      if (predicate.aggregate !== undefined) {
        throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `target "${target}" cannot express a correlated aggregate predicate on ${predicate.table}`, undefined, {
          code: 'TARGET_UNSUPPORTED_FEATURE',
          target,
          feature: 'aggregatePredicate',
          table: predicate.table,
        });
      }
    }
  }
  if (!capabilities.innerGrain && context.metricGrain.size > 0) {
    throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `target "${target}" cannot express metricGrain overrides`, undefined, {
      code: 'TARGET_UNSUPPORTED_FEATURE',
      target,
      feature: 'metricGrain',
    });
  }
  if (target === 'sql') return;
  const mapping = options.mapping ?? deriveGraphMapping(model, { iriBase: options.iriBase ?? DEFAULT_IRI_BASE });
  for (const table of referencedTables(model, context, expanded)) {
    const key = mapping.keys[table];
    if (key === undefined || key.length === 0) {
      throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `graph target "${target}" needs a key for table "${table}"`, undefined, {
        code: 'MISSING_GRAPH_KEY',
        target,
        table,
      });
    }
  }
}
