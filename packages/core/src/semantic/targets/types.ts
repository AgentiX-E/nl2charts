import type { MetricDef, TimeGrain } from '../model.js';
import type { SetOpKind } from '../plan.js';

/** The query language a semantic query compiles to. */
export type QueryTarget = 'sql' | 'sparql' | 'cypher';

export type MetricKind = MetricDef['kind'];

/**
 * What a target can express. The profile is data: a refusal is driven by this table, not by a
 * branch inside a renderer, so adding an engine or a capability is editing one object.
 */
export interface TargetCapabilities {
  readonly target: QueryTarget;
  readonly metricKinds: readonly MetricKind[];
  readonly joins: { readonly inner: boolean; readonly left: boolean; readonly semi: boolean };
  /** Aggregate `FILTER (WHERE ...)` — including `MetricQuery.metricFilters`. */
  readonly filteredAggregate: boolean;
  readonly having: boolean;
  /** Inner grain override (`MetricQuery.metricGrain`), which re-aggregates a subquery. */
  readonly innerGrain: boolean;
  readonly timeGrains: readonly TimeGrain[];
  readonly setOps: readonly SetOpKind[];
  /** Window metrics: `cumulative`, `offset`, `rank`, `time_shift`. */
  readonly window: boolean;
  /** A filter comparing a base column with an aggregate of related rows. SQL only. */
  readonly aggregatePredicates: boolean;
  /** Row-expression metrics (`date_diff`) and derived dimensions (column expressions). */
  readonly expressions: boolean;
}

/**
 * The deterministic table-to-graph naming map for the graph targets.
 *
 * Every name is derived once, from the model, by `deriveGraphMapping`; a renderer reads the
 * map and never invents a spelling. The RDF forms are built from `iriBase`:
 * class IRI `{iriBase}{classOf[table]}`, property IRI `{iriBase}{table}#{propertyOf[table][column]}`,
 * relationship IRI `{iriBase}rel/{relationshipId}`. The property-graph forms are the bare
 * names: label `classOf[table]`, node property `propertyOf[table][column]`, edge type
 * `relationshipOf[relationshipId]`.
 */
export interface GraphMapping {
  /** Normalised IRI base, ending in `/` or `#`. */
  readonly iriBase: string;
  /** Table name -> key columns. A table without a key is absent; a graph target refuses it. */
  readonly keys: Readonly<Record<string, readonly string[]>>;
  readonly classOf: Readonly<Record<string, string>>;
  readonly propertyOf: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Relationship id -> Cypher edge type. */
  readonly relationshipOf: Readonly<Record<string, string>>;
  /** Relationship id -> RDF object property IRI. */
  readonly relationshipIriOf: Readonly<Record<string, string>>;
}
