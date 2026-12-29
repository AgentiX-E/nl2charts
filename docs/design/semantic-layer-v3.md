# Semantic layer v3: query-time grains and named segments

Round 440. The v2 layer (round 438) added join paths, recursive metric dependencies, cumulative
windows, semi-additive snapshots, a model-to-prompt guide and a paired benchmark; round 439 added
explicit ordering and post-aggregation `having`. This design closes the next two gaps a business
question hits before the compiler can answer it, and widens the paired benchmark so the remaining
differences between arms are measurable rather than asserted.

## Gaps being closed

| # | Gap | Why it matters for a complex question |
| --- | --- | --- |
| 1 | A time dimension's grain is fixed at model definition time | "revenue by quarter" on a model whose `month` dimension is declared monthly cannot be expressed, so the caller either lies about the dimension or drops to raw SQL |
| 2 | Named business filters have no name | "completed orders" is re-typed as a predicate on every query; different queries drift to different spellings and the guide cannot tell a model that the definition exists |
| 3 | The paired benchmark has 20 questions | At 20 questions a 5pp difference is not distinguishable (guide vs compiler p = 1.0); capability claims need a wider, tiered set |

## Design

### Query-time time grain

`DimensionDef.grain` stays the default grain. `MetricQuery` gains

```ts
readonly timeGrain?: Readonly<Record<string, TimeGrain>>;
```

where `TimeGrain = 'day' | 'month' | 'quarter' | 'year'` (the union already used by
`DimensionDef.grain`, now exported). `buildContext` resolves the override onto the resolved
`DimensionDef`, so every downstream stage — plan grouping, cumulative partition, semi-additive
period bucketing — reads one grain and needs no change.

Validation, in this order, each with its own code:

| Condition | Code |
| --- | --- |
| grain is not one of the four values | `BAD_TIME_GRAIN` |
| key is not a declared dimension | `UNKNOWN_DIMENSION` |
| dimension is categorical | `NOT_TIME_DIMENSION` |
| dimension is not selected in `dimensions` | `TIME_GRAIN_NOT_SELECTED` |

The last one is deliberate: a grain override with no column in the result would silently change
nothing, so it is refused rather than ignored.

### Named segments

```ts
export interface SegmentDef {
  readonly name: string;
  readonly description?: string;
  readonly predicates: readonly Predicate[];
}
```

`SemanticModel` gains `segments?: readonly SegmentDef[]` and `MetricQuery` gains
`segments?: readonly string[]`. `buildContext` looks each name up (no aliases) — unknown names
fail with `UNKNOWN_SEGMENT` — and appends each segment's resolved predicates to the query's
predicate list after the explicit filters. Because the append happens before plan construction,
segments inherit everything predicates already do: remote tables named only by a segment pull in
their join path, RLS still applies, and masked columns are refused by `resolvePredicate`.

`renderSemanticGuide` gains a `Segments:` section (`- name = predicate and predicate
(description)`) and two rules: use a segment instead of restating a named filter, and state that
time dimensions can be re-grained per query with `timeGrain`. Segments whose predicates touch a
masked column are omitted from the guide.

### Benchmark widening

The paired benchmark grows from 20 to 40 questions across eleven tiers by adding:

- `temporal`: query-time grain (`quarter`, `year`) on the monthly dimension, standalone and
  within a cumulative metric;
- `segment`: named segments alone, combined with an explicit filter, and on a remote table;
- `snapshot`: semi-additive balances by month, by region and overall;
- `nested`: ratio/derived combinations that reference multi-hop dimensions.

The harness stays deterministic and offline-testable: every gold query must equal its compiled
metric query on the DuckDB fixture before a run is dispatched.

## Validation plan

1. Unit tests first (`packages/core/test/semantic-unit.test.ts`): SQL fragments for a re-grained
   dimension and a cumulative partition, every error code above, segment predicate ordering, a
   segment that pulls in a remote table, guide rendering and masked-segment omission.
2. Execution tests (`packages/node/test/semantic.test.ts`): quarterly and yearly revenue,
   segment-filtered revenue, a remote-table segment, and snapshot balances against hand-written
   SQL on the DuckDB fixture.
3. Benchmark tests (`test/eval-semantic-bench.test.ts`): 40 questions, every gold matched, new
   tiers present, `timeGrain`/`segments` parsing round-trips.
4. Runner measurement: `semantic-bench.yml`, `deepseek-chat`, three arms, exact McNemar.
