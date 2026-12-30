/**
 * The deterministic edit algebra over a semantic query.
 *
 * Every edit is a pure transformation of a `MetricQuery`; names are resolved through the model's
 * own helpers so an unknown metric, dimension, column or predicate fails with the compiler's code
 * rather than being silently dropped. The resulting query is still compiled by `compileQuery`,
 * which remains the only authority on what the query means.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { MetricQuery, Predicate, SemanticModel, TimeGrain } from '../semantic/model.js';
import { dimensionOf, metricOf, resolveColumn, resolvePredicate } from '../semantic/model.js';
import type { MetricQueryEdit } from './types.js';
import { conversationRefusal } from './codes.js';

const TIME_GRAINS: readonly TimeGrain[] = ['day', 'week', 'month', 'quarter', 'year'];

function canonicalMetric(model: SemanticModel, name: string): string {
  return metricOf(model, name).name;
}

function canonicalDimension(model: SemanticModel, name: string): string {
  return dimensionOf(model, name).name;
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

/** The base column a predicate compares, after resolution. */
function predicateColumn(model: SemanticModel, predicate: Predicate): string {
  const resolved = resolvePredicate(model, predicate);
  if (resolved.aggregate !== undefined) {
    return `${resolved.aggregate.againstTable}.${resolved.aggregate.against}`;
  }
  return `${resolved.table}.${resolved.column}`;
}


function selectedMetricsOf(model: SemanticModel, names: readonly string[]): Set<string> {
  return new Set(names.map((name) => metricOf(model, name).name));
}

function selectedDimensionsOf(names: readonly string[] | undefined): Set<string> {
  return new Set(names ?? []);
}

function metricMatches(model: SemanticModel, name: string): readonly string[] {
  const direct = model.metrics.find((metric) => metric.name === name);
  if (direct !== undefined) return [direct.name];
  return model.metrics
    .filter((metric) => metric.aliases?.includes(name) === true)
    .map((metric) => metric.name);
}

/**
 * Drop references the edit made stale: an order key or having predicate on a metric that was
 * removed, a time grain on an unselected dimension, or an override keyed to an unselected
 * metric. An unknown name that was already invalid is left in place so the compiler still names it.
 */
function pruneStale(model: SemanticModel, query: MetricQuery): MetricQuery {
  const metrics = selectedMetricsOf(model, query.metrics);
  const dimensions = selectedDimensionsOf(query.dimensions);
  const next: { -readonly [K in keyof MetricQuery]: MetricQuery[K] } = { ...query };
  if (query.having !== undefined) {
    const having = query.having.filter((predicate) => {
      const matches = metricMatches(model, predicate.metric);
      return matches.length === 0 || matches.some((name) => metrics.has(name));
    });
    if (having.length === 0) delete next.having;
    else next.having = having;
  }
  if (query.orderBy !== undefined) {
    const orderBy = query.orderBy.filter((key) => {
      if (dimensions.has(key.field)) return true;
      if (model.dimensions.some((dimension) => dimension.name === key.field)) return false;
      const matches = metricMatches(model, key.field);
      return matches.length === 0 || matches.some((name) => metrics.has(name));
    });
    if (orderBy.length === 0) delete next.orderBy;
    else next.orderBy = orderBy;
  }
  if (query.timeGrain !== undefined) {
    const timeGrain: Record<string, TimeGrain> = {};
    for (const [name, grain] of Object.entries(query.timeGrain)) {
      const known = model.dimensions.find((dimension) => dimension.name === name);
      if (known === undefined || dimensions.has(name)) timeGrain[name] = grain;
    }
    if (Object.keys(timeGrain).length === 0) delete next.timeGrain;
    else next.timeGrain = timeGrain;
  }
  for (const field of ['metricFilters', 'metricGrain'] as const) {
    const value = query[field];
    if (value === undefined) continue;
    const kept: Record<string, never> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      const matches = metricMatches(model, key);
      if (matches.length === 0 || matches.some((name) => metrics.has(name))) {
        (kept as Record<string, unknown>)[key] = entry;
        count += 1;
      }
    }
    if (count === 0) delete next[field];
    else next[field] = kept;
  }
  return next;
}

function checkLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 0) {
    throw conversationRefusal('EDIT_NOT_APPLICABLE', `limit must be a non-negative integer, got ${String(limit)}`, { limit });
  }
  return limit;
}

/** Resolve an order field the way `buildContext` does, returning its canonical form. */
function resolveOrderField(model: SemanticModel, query: MetricQuery, field: string): string {
  const dimensions = selectedDimensionsOf(query.dimensions);
  if (dimensions.has(field)) return field;
  const matches = metricMatches(model, field);
  if (matches.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `order field "${field}" is neither a selected dimension nor a metric`, undefined, {
      code: 'UNKNOWN_ORDER_FIELD',
      field,
    });
  }
  if (matches.length > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `metric alias "${field}" is ambiguous`, undefined, {
      code: 'AMBIGUOUS_METRIC',
      candidates: matches,
    });
  }
  const canonical = matches[0] as string;
  if (!selectedMetricsOf(model, query.metrics).has(canonical)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `order field "${field}" is not selected by the query`, undefined, {
      code: 'ORDER_FIELD_NOT_SELECTED',
      field,
    });
  }
  return canonical;
}

function applyOne(query: MetricQuery, edit: MetricQueryEdit, model: SemanticModel): MetricQuery {
  switch (edit.kind) {
    case 'setMetric': {
      const metric = canonicalMetric(model, edit.metric);
      return pruneStale(model, { ...query, metrics: [metric] });
    }
    case 'addMetric': {
      const metric = canonicalMetric(model, edit.metric);
      return pruneStale(model, { ...query, metrics: unique([...query.metrics, metric]) });
    }
    case 'removeMetric': {
      const metric = canonicalMetric(model, edit.metric);
      const metrics = query.metrics.filter((name) => canonicalMetric(model, name) !== metric);
      if (metrics.length === 0) {
        throw conversationRefusal('EDIT_NOT_APPLICABLE', `cannot remove the last metric "${metric}"`, { metric });
      }
      return pruneStale(model, { ...query, metrics });
    }
    case 'groupBy': {
      const dimensions = unique(edit.dimensions.map((name) => canonicalDimension(model, name)));
      return pruneStale(model, { ...query, dimensions });
    }
    case 'addDimension': {
      const dimension = canonicalDimension(model, edit.dimension);
      return pruneStale(model, { ...query, dimensions: unique([...(query.dimensions ?? []), dimension]) });
    }
    case 'removeDimension': {
      const dimension = canonicalDimension(model, edit.dimension);
      const dimensions = (query.dimensions ?? []).filter((name) => name !== dimension);
      return pruneStale(model, { ...query, dimensions });
    }
    case 'filter': {
      resolvePredicate(model, edit.predicate);
      const column = predicateColumn(model, edit.predicate);
      const retained = edit.replace === true
        ? (query.filters ?? []).filter((candidate) => predicateColumn(model, candidate) !== column)
        : [...(query.filters ?? [])];
      return { ...query, filters: [...retained, edit.predicate] };
    }
    case 'removeFilter': {
      const target = resolveColumn(model, edit.column);
      const full = `${target.table}.${target.column}`;
      const filters = (query.filters ?? []).filter((candidate) => predicateColumn(model, candidate) !== full);
      if (filters.length === 0) {
        const next = { ...query };
        delete next.filters;
        return next;
      }
      return { ...query, filters };
    }
    case 'timeGrain': {
      const dimension = dimensionOf(model, edit.dimension);
      if (dimension.kind !== 'time') {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `dimension "${dimension.name}" is not a time dimension`, undefined, {
          code: 'NOT_TIME_DIMENSION',
          dimension: dimension.name,
        });
      }
      if (!TIME_GRAINS.includes(edit.grain)) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown time grain "${String(edit.grain)}" for dimension "${dimension.name}"`, undefined, {
          code: 'BAD_TIME_GRAIN',
          dimension: dimension.name,
          grain: edit.grain,
        });
      }
      const dimensions = unique([...(query.dimensions ?? []), dimension.name]);
      return {
        ...query,
        dimensions,
        timeGrain: { ...(query.timeGrain ?? {}), [dimension.name]: edit.grain },
      };
    }
    case 'orderBy': {
      const field = resolveOrderField(model, query, edit.field);
      const direction = edit.direction ?? 'asc';
      if (direction !== 'asc' && direction !== 'desc') {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown order direction "${String(direction)}"`, undefined, {
          code: 'BAD_ORDER_DIRECTION',
          direction,
        });
      }
      return { ...query, orderBy: [{ field, direction }] };
    }
    case 'limit':
      return { ...query, limit: checkLimit(edit.limit) };
  }
}

/** Apply one edit. Every name is resolved against the model; unknown names throw the compiler's code. */
export function applyEdit(query: MetricQuery, edit: MetricQueryEdit, model: SemanticModel): MetricQuery {
  return applyOne(query, edit, model);
}

/** Apply an ordered list of edits, left to right. */
export function applyEdits(query: MetricQuery, edits: readonly MetricQueryEdit[], model: SemanticModel): MetricQuery {
  let next = query;
  for (const edit of edits) next = applyOne(next, edit, model);
  return next;
}
