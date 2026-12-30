import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { MetricKind, QueryTarget, TargetCapabilities } from './types.js';

const SQL_METRIC_KINDS: readonly MetricKind[] = [
  'simple',
  'expression',
  'ratio',
  'derived',
  'cumulative',
  'offset',
  'share',
  'conversion',
  'time_shift',
  'rank',
];

/**
 * The kinds both graph targets lower in v1: aggregates, arithmetic over them, share of a
 * total, and conversion (a ratio of two predicate counts). Window kinds, row expressions and
 * filtered aggregates are outside the profile and refused by name.
 */
const GRAPH_METRIC_KINDS: readonly MetricKind[] = ['simple', 'ratio', 'derived', 'share', 'conversion'];

const SQL: TargetCapabilities = {
  target: 'sql',
  metricKinds: SQL_METRIC_KINDS,
  joins: { inner: true, left: true, semi: true },
  filteredAggregate: true,
  having: true,
  innerGrain: true,
  timeGrains: ['day', 'week', 'month', 'quarter', 'year'],
  setOps: ['union', 'intersect', 'except'],
  window: true,
  aggregatePredicates: true,
  expressions: true,
};

/**
 * SPARQL 1.1 has no window functions, no `FILTER` over an aggregate, no row-level date
 * arithmetic, and no `INTERSECT`/`EXCEPT`; time truncation is expressible only for day, month
 * and year. Refusing the rest is the profile's job.
 */
const SPARQL: TargetCapabilities = {
  target: 'sparql',
  metricKinds: GRAPH_METRIC_KINDS,
  joins: { inner: true, left: true, semi: true },
  filteredAggregate: false,
  having: true,
  innerGrain: false,
  timeGrains: ['day', 'month', 'year'],
  setOps: ['union'],
  window: false,
  aggregatePredicates: false,
  expressions: false,
};

/**
 * openCypher on the engines this repository ships has no window functions and no native
 * aggregate filter; day, month and year truncation is in the engine function table. The list
 * is per-target data so an engine that adds week or quarter changes one array.
 */
const CYPHER: TargetCapabilities = {
  target: 'cypher',
  metricKinds: GRAPH_METRIC_KINDS,
  joins: { inner: true, left: true, semi: true },
  filteredAggregate: false,
  having: true,
  innerGrain: false,
  timeGrains: ['day', 'month', 'year'],
  setOps: ['union'],
  window: false,
  aggregatePredicates: false,
  expressions: false,
};

const PROFILES: Readonly<Record<QueryTarget, TargetCapabilities>> = { sql: SQL, sparql: SPARQL, cypher: CYPHER };

/** The capability profile of a target. An unknown target is refused, not defaulted. */
export function targetCapabilities(target: QueryTarget): TargetCapabilities {
  const profile = PROFILES[target];
  if (profile === undefined) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `unknown query target "${String(target)}"`, undefined, {
      code: 'UNKNOWN_TARGET',
      target,
    });
  }
  return profile;
}
