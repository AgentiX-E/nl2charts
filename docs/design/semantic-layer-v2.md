# Semantic layer v2 — design and delivery plan

Status: accepted for round 438. This document is the contract for the semantic-layer
upgrade; the guide chapters (`docs/guide/06-semantic-layer.md`,
`docs/guide/08-semantic-compiler.md`) describe the shipped behaviour.

## 1. Why this round exists

The compiler already covers five metric kinds, grain-first aggregation, an optimizer,
row-level security and masking. A maturity audit against the leaders in the field —
Cube's semantic layer and the paired benchmark published with it, the AWS
"context ladder" governance fixture, and the metric-definition model of dbt
MetricFlow — found six concrete gaps that decide whether a semantic model can describe
a real warehouse or only a toy one:

| # | Gap | Evidence | Impact |
| --- | --- | --- | --- |
| 1 | Remote dimensions resolve one hop only; no join path search | `model.ts:relationshipBetween` is a direct-edge lookup | Any model deeper than one relationship (`order_items → orders → customers → regions`) fails with `NO_JOIN_PATH` |
| 2 | Joined tables share one flat column namespace | `plan.ts:join` drops right-side columns whose names already exist | **Silent wrong result**: a remote dimension whose column name also exists on the fact table reads the fact column. Verified on the fixture: `revenue by customer_region` grouped by `orders.region` instead of `customers.region` |
| 3 | Reference conflicts are unresolved by design | `ratio`/`derived`/`cumulative` force every referenced metric to be `simple` | A ratio of two ratios, or a derived metric over a ratio, is refused; cubes and metrics routinely nest |
| 4 | `frame: 'trailing'` is accepted and ignored | `plan.ts` always renders `unbounded preceding … current row` | A trailing 7-period measure silently becomes year-to-date |
| 5 | `semi_additive` is aggregated as `sum` | `plan.ts:chainForSimple` | A balance or inventory measure is summed across time — the classic double-count |
| 6 | No model-to-prompt bridge | The pipeline takes a `knowledge` string but nothing renders a semantic model into one | The measured advantage of a semantic layer over raw DDL (+17–23pp in Cube's paired benchmark) cannot reach the product path |

A seventh, smaller gap: the MCP surface can compile a metric query given a model, but
an agent has no tool to inspect the model itself.

## 2. Design

All changes stay inside `packages/core/src/semantic` plus one MCP tool; no package
boundary moves, no new dependency.

### 2.1 Join graph: `joinPath(model, from, to): JoinStep[]`

- BFS over the undirected relationship graph. Shortest paths win; when two or more
  shortest paths exist the result is `AMBIGUOUS_JOIN` with one candidate string per path
  (the existing single-hop contract, generalised). No path is `NO_JOIN_PATH`.
- Each `JoinStep` is oriented along the traversal: `{ fromTable, toTable, fromColumn,
  toColumn, relationship }`. `relationshipBetween` stays the direct-edge primitive so
  callers that only ever ask one hop keep their contract.
- Planning joins every table on the union of required shortest paths **once**, in path
  order, sharing intermediates (`segment` and `region_group` share `customers`).
- Filtered tables keep the existing rule: a query filter on a joined table turns that
  join into an inner join and propagates inward along the rest of its path.

### 2.2 Qualified join columns

`read` plan nodes carry an explicit `columns: { column, alias }[]` projection. Reads
added for joins are aliased with a table prefix (`customers__region`); the base read
keeps bare names so existing SQL and tests are unchanged. Downstream groups, joins and
dimension sources reference the alias. A collision is now impossible unless two tables
in one model literally encode the same prefixed name, and the read CTE still filters on
the base column names.

### 2.3 Recursive metric dependencies

`buildMetricChain` becomes `chainForMetric(env, name, alias, stack)`:

- Every metric kind can reference any metric kind for `ratio` numerator/denominator and
  `derived` expression references.
- Each chain receives an alias scoped to its parent (`aov__n`, `aov__d`,
  `net_revenue__r0`), so nested chains cannot collide in a join. Top-level derived
  components keep the documented `__c0`, `__c1` aliases.
- A dependency cycle throws `METRIC_CYCLE` with the path in `details.path`.
- `cumulative.input` stays restricted to a simple metric: the running sum of an already
  divided ratio has no agreed meaning, and guessing one is how wrong numbers are born.
  The restriction reports `METRIC_KIND_MISMATCH`, as before.
- `componentsOf` returns direct dependencies of any kind (previously simple only), which
  keeps the exported introspection API honest for nested definitions.

### 2.4 Cumulative frames

`CumulativeMetric.window` is the frame width in rows.

- `frame: 'unbounded'` renders `rows between unbounded preceding and current row` and
  **rejects** a `window` (`BAD_WINDOW_SIZE`): a declared width that is silently ignored
  is the bug this field exists to remove.
- `frame: 'trailing'` requires an integer `window >= 1` (`MISSING_WINDOW_SIZE` /
  `BAD_WINDOW_SIZE`) and renders `rows between window - 1 preceding and current row`.

### 2.5 Semi-additive snapshots

A `semi_additive` simple metric declares `timeDimension`, a time dimension on the same
table. Semantics adopted (the snapshot/as-of rule that BI engines implement):

> Within one timestamp the metric aggregates with its own aggregation across entities.
> Across time the value at the latest timestamp of each requested period wins; the
> value for a coarser period or for no time dimension is the last snapshot in it.

Plan shape (no new node kind needed):

1. `aggregate` per raw timestamp and requested dimensions with the metric aggregation;
2. `window` `last_value(v) over (partition by requested dims order by time rows between
   unbounded preceding and unbounded following)`;
3. `aggregate` by the requested dimensions taking `max` of the windowed value (every
   row in a partition now carries the last value, so `max` is exact and NULL-preserving
   at the value level).

Missing or non-time/wrong-table `timeDimension` is `MISSING_TIME_DIMENSION` /
`BAD_TIME_DIMENSION`. The correctness of this shape is proved against DuckDB on the
fixture, including a `month` query (last day's balance of each month) and a non-time
rollup (last balance overall).

### 2.6 Model → prompt bridge: `renderSemanticGuide(model)`

A deterministic, English, markdown rendering of a model: tables with readable columns
(masked columns omitted), relationships, dimensions with grains, metrics with their
formula, grain, filter, additivity and rationale, and a short rules block. It is safe
for prompts (no data values), stable (same model → same string), and independent of any
LLM. `PromptOptions.knowledge` and the MCP `describe_model` tool consume it.

### 2.7 MCP: `describe_model`

A third semantic tool (`MODEL` only) returns `{ guide, metrics, dimensions }` so an
agent can plan a metric query without guessing names. The tool list, schema and
dispatch remain built from one table.

## 3. Error code additions

| `details.code` | Meaning |
| --- | --- |
| `METRIC_CYCLE` | metric definitions reference each other in a cycle |
| `MISSING_WINDOW_SIZE` | trailing cumulative metric without a frame width |
| `BAD_WINDOW_SIZE` | non-integer/non-positive width, or a width on an unbounded frame |
| `MISSING_TIME_DIMENSION` | semi-additive metric without `timeDimension` |
| `BAD_TIME_DIMENSION` | `timeDimension` is not a time dimension on the metric's table |

## 4. Verification plan (TDD)

1. Unit tests first in `packages/core/test/semantic-unit.test.ts` and
   `semantic-branches.test.ts`: join paths (one hop, two hops, shared intermediate,
   diamond ambiguity, disconnected), qualified remote columns, nested ratio/derived,
   cycle, cumulative trailing/unbounded widths, semi-additive errors and SQL shape,
   guide rendering (masked columns absent, deterministic, every metric kind), optimizer
   signature with aliases.
2. Execution equivalence in `packages/node/test/semantic.test.ts` (DuckDB, real engine):
   two-hop `region_group` matches gold; `customer_region` differs from `region` and
   matches gold; nested derived/ratio matches gold; trailing 2-period cumulative
   matches gold; semi-additive balance by month and overall match gold.
3. MCP tests: `describe_model` payload and the exact tool list.
4. Coverage: every package dimension ≥95%, plus `gate:exports --update` for the new
   exports and the installation receipt count in `docs/guide/02-installation.md`.
5. Docs: guide 08 (limits/errors/join paths/columns/frames), guide 06 (semi-additive),
   this design note. Chinese counterparts in `nl2charts-docs`.

## 5. Quantifying the gain

The deterministic gain is measured by the semantic ablation (`bench:semantic`): optimizer
equivalence on the full query matrix and the fan-out trap ratio. The epistemic gain —
does the semantic layer make a model answer complex questions better — is measured by a
paired benchmark on the fixture database:

- arms: `schema` (DDL columns only), `guide` (schema + `renderSemanticGuide`), and
  `compiler` (the model emits a metric query JSON compiled by this package);
- questions: natural-language questions covering simple aggregates, ratios, derived
  metrics, cumulative/trailing, semi-additive snapshots, filters, two-hop dimensions;
- scoring: execution-match against gold SQL on DuckDB, paired exact McNemar, token and
  cost ledger per arm;
- provider: DeepSeek on the GitHub Runner, embeddings never required by this harness.

The harness is written to run offline with a scripted provider in tests, and against
the real endpoint only when dispatched. No key enters the repository.
