# Compiling metrics to SQL

This chapter is about turning a reviewed metric definition into SQL you can
execute. It assumes the model from [the semantic layer chapter](06-semantic-layer.md).

## Why not string templates

A template like `select {dim}, sum({measure}) from {table}` is correct until the
first ratio, the first cumulative total, or the first one-to-many join. Then the
template grows `if` branches, and each branch is a place where a number can be
quietly wrong. The compiler instead builds a small graph of semantic operations
and rewrites that graph.

```
MetricQuery
   │ Plan       resolve metrics, dimensions, joins, grain
   ▼
DataflowPlan
   │ Optimize   deduplicate reads, collapse projections, merge limits
   ▼
DataflowPlan'
   │ Lower      one CTE per node, dialect-neutral
   ▼
SqlPlan
   │ Render     quoted SQL
   ▼
SQL
```

```ts
import { compileQuery, explainQuery } from '@agentix-e/nl2charts-core/semantic';

const compiled = compileQuery({ metrics: ['aov'], dimensions: ['region'] }, model);
compiled.sql;          // the statement
compiled.optimizedPlan; // the graph, for "how was this number computed"
compiled.sqlPlan;      // the CTEs
```

`explainQuery()` returns the same plan without rendering SQL.

The plan is a graph of ten node kinds: `read`, `aggregate`, `join`, `compute`,
`window`, `setOp`, `project`, `filter`, `sort` and `limit`. A `window` node carries
a structured `WindowSpec` — function, optional column and offset, partition, order
and frame — and the exported `renderWindowSpec` turns it into SQL, refusing a
function/argument mismatch with `BAD_WINDOW_SPEC` instead of emitting SQL the
engine would reject or, worse, silently reinterpret. A `setOp` node combines two
plans of the same width with `union`, `intersect` or `except`, with or without
`all`; a width mismatch is refused with `SET_OP_ARITY`.

### Stage pipelines

Each of the ten metric kinds expands into one declarative `Pipeline`: a source
(a table read or another pipeline) plus a list of `Stage` values — `aggregate`,
`window`, `derive`, `join`, `joinRead`, `setOp`, `filter`, `project`, `sort`,
`limit`. `runPipeline(runtime, pipeline)` folds the stages through the builder,
and `createStageRuntime(model)` returns the builder-backed runtime so a pipeline
can be run without re-implementing the builder. Stages are data: node ids are
allocated in application order, which is why the SQL for every metric kind is
byte-identical to the hand-assembled plan it replaced.

## The model in one screen

```ts
const model: SemanticModel = {
  name: 'sales',
  tables: [{
    name: 'orders',
    columns: [
      { name: 'order_id', type: 'number' },
      { name: 'order_date', type: 'date' },
      { name: 'region', type: 'string' },
      { name: 'amount', type: 'number' },
      { name: 'status', type: 'string' },
    ],
    rls: [{ column: 'region', op: '=', value: 'north' }],   // injected everywhere
  }],
  relationships: [
    { from: 'orders', to: 'customers', on: { from: 'customer_id', to: 'customer_id' }, cardinality: 'many_to_one' },
  ],
  dimensions: [
    { name: 'region', table: 'orders', column: 'region', kind: 'categorical' },
    { name: 'month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
  ],
  metrics: [{
    kind: 'simple',
    name: 'revenue',
    table: 'orders',
    aggregation: 'sum',
    column: 'amount',
    filter: [{ column: 'status', op: '=', value: 'completed' }],
    grain: ['order_id'],          // the grain the measure lives on
    additivity: 'additive',
    rationale: 'completed orders only',
  }],
};
```

## Ten metric types

| Kind | Compiles to | Trap it avoids |
| --- | --- | --- |
| `simple` | one aggregate, optional `FILTER (WHERE …)` | a filter written as a `WHERE` that drops other aggregates |
| `ratio` | numerator and denominator aggregated separately, then divided | `avg(a/b)` instead of `sum(a)/sum(b)` |
| `derived` | arithmetic over components (`revenue - tax`) | computing on unaggregated rows |
| `cumulative` | window `sum(...) over (order by month rows between unbounded preceding and current row)` — or `rows between window - 1 preceding and current row` for a trailing frame | a self-join that double counts, or a trailing window that silently becomes year-to-date |
| `conversion` | two conditional counts, then divided | counting the denominator after filtering the numerator |
| `expression` | one aggregate over a row-level `date_diff` (`avg(date_diff('day', "a", "b"))`) | computing a duration in prose, or dividing two aggregates |
| `offset` | `lag(x, n) over (partition by … order by month)` for a negative offset, `lead(x, n)` for a positive one | a self-join that misaligns periods, or a growth ratio divided by zero |
| `share` | the input divided by `sum(x) over ()` — its total across every selected dimension | a share computed against a partial sum, or rounded in a way that hides a zero denominator |
| `time_shift` | an inner pipeline shifted by `INTERVAL n unit` on a selected time dimension, left-joined back on the shifted label | a `lag` that reads the previous *existing* row instead of the previous calendar period |
| `rank` | `fn() over (partition by … order by input direction)` in a window stage, selected as an ordinary measure and filtered with `having` | hand-written ranking SQL that drifts from the metric it ranks |

A `simple` or `expression` metric aggregates with one of `sum`, `count`, `count_distinct`,
`min`, `max`, `avg` or `median`; `median` compiles to `median(x)` and is usually `non_additive`.

`ratio` is worth an example. `sum(amount) / count(order_id)` and
`avg(amount)` are equal only when every group has the same number of rows. The
compiler emits the first; the model cannot express the second as a ratio.

## Grain-first aggregation

Every measure declares `grain` (for example `order_id`). The compiler:

1. aggregates the measure at that grain (plus the join keys it needs);
2. joins dimension tables;
3. re-aggregates only if the metric is additive.

That order is what prevents fan-out. A hand-written join from `orders` to
`order_items` repeats each order once per item:

```sql
-- 3.00x the truth, and no error
select sum(o.amount) from orders o join order_items i on i.order_id = o.order_id;
```

Measured on the benchmark fixture, the naive join is **3.00x** the compiled
result for every customer segment. The compiler never adds that join unless a
requested dimension needs it, and when it does, the measure is already
aggregated.

## Join paths and qualified columns

A dimension may live any number of relationships away. `joinPath(model, from, to)`
finds the shortest path breadth-first and returns oriented `JoinStep`s; a diamond
with two equally short paths is `AMBIGUOUS_JOIN` with every candidate path, and a
disconnected pair is `NO_JOIN_PATH`. Joining a dimension that needs two hops
(`orders → customers → regions`) shares the intermediate table with any other
dimension that needs it, and a query filter on a joined table turns that join and
the rest of its path into inner joins.

Columns of joined tables are exposed under a table prefix (`customers__region`), so
a remote dimension whose column name also exists on the fact table reads the remote
column. Without that rule `revenue by customer_region` would silently group by
`orders.region` — the fixture has both columns, and the execution test proves the two
answers differ.

## Nested metric references

`ratio` and `derived` may reference any metric kind, not only `simple`:

```ts
{ kind: 'ratio', name: 'aov_per_order', numerator: 'aov', denominator: 'orders' }
{ kind: 'derived', name: 'aov_plus_tax', expr: 'aov + tax' }
```

Each chain carries a scoped alias (`aov_per_order__n`, `aov_per_order__n__d`, …) so
two nested components cannot collide in a join. A cycle is refused with
`METRIC_CYCLE` and the closing path in `details.path`. `cumulative.input` stays a
simple metric: the running sum of an already divided ratio has no agreed meaning.

## Cumulative frames

`frame: 'unbounded'` renders `rows between unbounded preceding and current row` and
rejects a `window` (`BAD_WINDOW_SIZE`). `frame: 'trailing'` requires a positive
integer `window` (`MISSING_WINDOW_SIZE` / `BAD_WINDOW_SIZE`) and renders
`rows between window - 1 preceding and current row`.

## Offset metrics

An `offset` metric is the value of its input shifted along a time dimension that the query
selects. A negative offset reads earlier periods (`lag(x, n)`), a positive offset later ones
(`lead(x, n)`); other selected dimensions partition the window, so a monthly series per channel
only shifts within each channel:

```ts
{ kind: 'offset', name: 'revenue_prev', input: 'revenue', orderBy: 'month', offset: -1 }
{ kind: 'derived', name: 'revenue_growth', expr: '(revenue - revenue_prev) / revenue_prev' }
```

```sql
-- monthly growth: the ratio divides by nullif(..., 0) and the first month is NULL
SELECT month, (("__c0" - "__c1") / nullif("__c1", 0)) AS "revenue_growth" ...
```

The input must be a `simple` or `expression` metric (`METRIC_KIND_MISMATCH`), the query must
select `orderBy` (`MISSING_WINDOW_ORDER`), and the offset must be a non-zero integer
(`BAD_OFFSET`). Because the shift walks the selected rows in order, a missing period is
skipped rather than filled; use a `time_shift` metric when the question means the
calendar period itself.

## Time-shift metrics

A `time_shift` metric answers "the value one period earlier" calendar-exactly. It takes
the input metric, the time dimension to shift along and an integer amount of days,
weeks, months, quarters or years:

```ts
{ kind: 'time_shift', name: 'revenue_prev_month', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' }
```

The compiler builds the input pipeline, adds `INTERVAL 1 MONTH` to its time label in a
`derive` stage, renames the shifted label back, and left-joins the result onto the main
query's rows on the time dimension (and on any other selected dimensions). A period with
no input row is NULL — unlike `lag`, which reads whichever row happened to exist before:

```sql
-- "n9" AS (SELECT *, ("month" + INTERVAL 1 MONTH) AS "revenue_prev_month__shifted" FROM "n7")
-- "n11" AS (SELECT "n3".*, "n10"."revenue_prev_month" FROM "n3" LEFT JOIN "n10" ON "n3"."month" = "n10"."month")
```

The dimension must be a time dimension selected by the query, `amount` must be a positive
integer and `unit` one of `day`, `week`, `month`, `quarter`, `year`; anything else is
refused with `BAD_TIME_SHIFT`. Weeks render as `INTERVAL n * 7 DAY` and quarters as
`INTERVAL n * 3 MONTH`, so the shift is a calendar operation on the database side.

## Rank metrics

A `rank` metric orders the groups inside each partition and returns the rank as a value
you can select, order by or filter with `having`:

```ts
{ kind: 'rank', name: 'channel_rank', input: 'revenue', partitionBy: ['region'], direction: 'desc' }
// rank() over (partition by "region" order by "revenue" desc)
```

`fn` is `rank` (default), `dense_rank` or `row_number`; `direction` is `asc` or `desc`;
every `partitionBy` name must be a dimension the query selects, and `input` is any
metric. The rank is computed in a `window` stage over the input's rows and joined back on
the partition dimensions, so a query can ask for the top two channels per region:

```ts
compileQuery(
  {
    metrics: ['revenue', 'channel_rank'],
    dimensions: ['region', 'channel'],
    having: [{ metric: 'channel_rank', op: '<=', value: 2 }],
    orderBy: [{ field: 'region', direction: 'asc' }, { field: 'revenue', direction: 'desc' }],
  },
  model,
);
```

An unsupported function or direction, a non-positive input or an unselected partition
dimension fails with `BAD_RANK`.

## Derived dimensions

A dimension can be an expression over columns of its table instead of a single column.
`DerivedDimension` carries a closed expression grammar — columns, numbers, string
literals, `+ - * /`, `||`, parentheses and `case when <column> <op> <literal> then <expr>
... else <expr> end` — parsed by `parseDimensionExpr`:

```ts
{
  name: 'amount_band',
  table: 'orders',
  kind: 'categorical',
  expr: "case when amount >= 25 then 'high' when amount >= 15 then 'medium' else 'low' end",
}
```

The expression is rendered by `renderDimensionExpr` where the dimension is grouped and
in any query that groups by it; division renders as `(a / nullif(b, 0))`. Every column
referenced must exist and be readable (`UNKNOWN_COLUMN`, `MASKED_COLUMN`), and an
expression that does not parse is refused at model validation with
`BAD_DIMENSION_EXPRESSION`. The guide prints derived dimensions as `name = expr`, hides
any derived dimension that references a masked column and never exports one to Ossie.
`dimensionExpression(model, dimension)` returns the parsed AST and `dimensionColumns`
the columns it references.

## Query-time overrides for one metric

A query can tighten one selected measure metric without redefining the model. Two
optional fields carry the override:

```ts
compileQuery(
  {
    metrics: ['revenue', 'orders'],
    dimensions: ['region'],
    metricFilters: { revenue: [{ column: 'orders.channel', op: '=', value: 'web' }] },
    metricGrain: { revenue: ['order_id', 'channel'] },
  },
  model,
);
```

`metricFilters` maps a selected metric name (or alias) to predicates that are appended to
that metric's own `filter` inside its aggregate — the `FILTER (WHERE …)` clause — so other
metrics in the same query are untouched. `metricGrain` replaces the inner grain of one
selected additive metric, changing the subquery's `GROUP BY`; a metric whose grain is
masked fails with `MASKED_COLUMN`. A key that names an unselected metric fails with
`METRIC_OVERRIDE_NOT_SELECTED`, a metric kind that cannot take the override (a ratio, a
window metric, a second override on the same key) fails with `METRIC_OVERRIDE_UNSUPPORTED`,
and a malformed predicate fails with `BAD_PREDICATE`.

## Share metrics

A `share` metric is its input divided by that same input's total across every selected
dimension. Ask for the dimension that splits the share and the compiler emits the
whole-total denominator as a window, so the shares sum to one:

```ts
{ kind: 'share', name: 'payment_share', input: 'total_payments' }
```

```sql
-- SELECT method, ("payment_share__in" / nullif("payment_share__total", 0))
--   with sum("payment_share__in") over () AS "payment_share__total"
```

The input must be a `simple` or `expression` metric (`METRIC_KIND_MISMATCH`); the division
is guarded by `nullif(..., 0)`, so a share with no total is NULL rather than an error.
Selecting no dimension gives a single row whose share is one. The guide states the formula
and the rule: select the splitting dimension and never recompute the share from partial
sums.

## Semi-additive snapshots

A `semi_additive` simple metric must name a `timeDimension` — a time dimension on the
same table (`MISSING_TIME_DIMENSION` / `BAD_TIME_DIMENSION`). Its rule:

> Within one timestamp the metric aggregates with its own aggregation across entities.
> Across time the latest timestamp of each requested period wins; a coarser period or
> a query with no time dimension returns the last snapshot in it.

The compiler emits an aggregate per raw timestamp and requested dimension, a
`last_value(...) over (partition by ... order by ... rows between unbounded preceding
and unbounded following)` window, and a final `max(...)` restore per requested
dimension. `max` is exact because every row in a partition already carries the last
value. The fixture's `balances` table is the execution test: a monthly query returns
the last day's balance of each month, and a regional query returns the latest
snapshot per region.

## Expression measures

A row-level measure need not be a column. An `expression` metric states a `date_diff`
over two date columns of its own table and aggregates it row by row:

```ts
{
  kind: 'expression',
  name: 'average_resolution_days',
  table: 'tickets',
  aggregation: 'avg',
  expression: { kind: 'date_diff', unit: 'day', from: 'opened_date', to: 'closed_date' },
  grain: ['ticket_id'],
  additivity: 'non_additive',
}
// avg(date_diff('day', "opened_date", "closed_date"))
```

`unit` is `hour`, `day`, `month` or `year`; the value is `to - from`, negative when `to`
is before `from`. Both columns must exist on the metric's table and be `date`
(`UNKNOWN_COLUMN`, `MASKED_COLUMN`, `BAD_EXPRESSION`), so a measure cannot smuggle a
raw SQL string into the plan. Filters, dimensions, segments and grain-first aggregation
work exactly as they do for a `simple` metric — the row value is the only difference.

## Ordering and having

`orderBy` names a selected metric or dimension and optionally `asc` (default) or `desc`.
It is applied to the projected rows, before `limit`:

```ts
compileQuery(
  { metrics: ['net_revenue'], dimensions: ['channel'], orderBy: [{ field: 'net_revenue', direction: 'desc' }], limit: 2 },
  model,
);
// ... ORDER BY "net_revenue" DESC ... LIMIT 2
```

`having` filters the aggregated rows — unlike `filters`, which filters the reads before
aggregation. Each entry names one of the query's metrics with an operator (`=`, `!=`,
`>`, `>=`, `<`, `<=`) and a finite number:

```ts
compileQuery(
  { metrics: ['aov'], dimensions: ['segment'], having: [{ metric: 'aov', op: '>', value: 7 }] },
  model,
);
// ... WHERE "aov" > 7
```

Aliases resolve in both keys and `having` (`sales` → `revenue`), just like metric names
elsewhere. Ordering a row that was not selected, or naming an unknown field, is refused
with `ORDER_FIELD_NOT_SELECTED` / `UNKNOWN_ORDER_FIELD`; a `having` on an unselected
metric fails with `HAVING_METRIC_NOT_SELECTED`. With no `orderBy` and a `limit`, the
compiler keeps the deterministic default of ordering by every output column ascending.

## Query-time time grains

A time dimension carries a default grain (`day`, `week`, `month`, `quarter` or `year`) and a query may
override it without redefining the model:

```ts
compileQuery({ metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'quarter' } }, model);
// ... date_trunc('quarter', "order_date") ... GROUP BY 1
```

The override applies everywhere the dimension is used — grouping, cumulative partitions and
semi-additive snapshots. It must name a selected time dimension (`UNKNOWN_DIMENSION`,
`NOT_TIME_DIMENSION`, `TIME_GRAIN_NOT_SELECTED`) with a supported grain (`BAD_TIME_GRAIN`).

## Named segments

A model may declare `segments: SegmentDef[]` — named, reusable filters. A query selects them by
name and receives their predicates after its own filters:

```ts
const model = { ...base, segments: [{ name: 'web', predicates: [{ column: 'orders.channel', op: '=', value: 'web' }] }] };
compileQuery({ metrics: ['revenue'], dimensions: ['region'], segments: ['web'] }, model);
// ... FROM "orders" WHERE "channel" = 'web' GROUP BY "region"
```

An unknown name fails with `UNKNOWN_SEGMENT`. Because a segment is a predicate, a segment on a
related table pulls that table in through its join path (and joins as inner), and RLS applies as
usual.

## Filters on related tables

A filter whose column lives on another table follows the shortest join path from the base
table. A path of `many_to_one`/`one_to_one` steps joins that table with an inner join. A path
that crosses a one-to-many step becomes a **semi-join**: the base read gains an `EXISTS`
subquery correlated on the path, so the filter asks whether at least one related row matches
and can never multiply the measure. When the condition is a **comparison with an aggregate of
the related rows**, use an aggregate predicate instead:

```sql
-- select sum(order_total) from orders where exists (select 1 from payments ...)
SELECT sum("order_total") AS "total_revenue" FROM "orders"
WHERE EXISTS (SELECT 1 FROM "payments" WHERE "payments"."order_id" = "orders"."order_id" AND "payments"."method" = 'card')
```

The same rule applies to query filters, named segments and a metric's own `filter`. A predicate
on the metric's table stays a filtered aggregate (`FILTER (WHERE …)`); a predicate on a related
table joins it with an inner join when the path cannot multiply, or filters the base read with
an `EXISTS` when it would. A measure can therefore be constrained by the rows that exist in a
related table without the join ever inflating it:

```ts
// premium amount counts only policy amounts that have a premium row
{
  kind: 'simple',
  name: 'premiums',
  table: 'policy_amount',
  aggregation: 'sum',
  column: 'policy_amount',
  filter: [{ column: 'premium.policy_amount_identifier', op: 'is not null' }],
  grain: ['policy_amount_identifier'],
  additivity: 'additive',
}
```

A filter on a one-to-many table is an existence test, not a row join: `orders` filtered by
`payments.method = 'card'` counts each order once if it has at least one card payment.

An `aggregate` predicate compares a base column with an aggregate of the related rows. It is
evaluated once per base row as a correlated scalar subquery, so the related rows still never
multiply the measure:

```ts
{
  kind: 'aggregate', aggregation: 'sum', column: 'payments.amount',
  against: 'orders.order_total', op: '>', value: 0.01, absolute: true,
}
```

```sql
-- WHERE abs((SELECT sum("payments"."amount") FROM "payments"
--   WHERE "payments"."order_id" = "orders"."order_id") - "orders"."order_total") > 0.01
```

`absolute: true` compares the absolute difference; without it the signed difference is
compared. The aggregation is one of the seven stated above (`count_distinct` renders
`count(distinct x)`), the value must be a finite number, the two columns must live on
different tables, and the predicate applies to a read whose base table is its `against`
table — otherwise it is refused with `BAD_PREDICATE`. A base row with no related rows
aggregates to NULL and does not match; pair the predicate with `is not null` on the child key
when the question means "orders that have a related row". An unknown or masked column is
resolved first and refused with `UNKNOWN_COLUMN` or `MASKED_COLUMN`.

## Row-level security and masking

- `rls` predicates are injected into **every** read of the table, including the
  reads the compiler generates for joins. A contradictory query filter cannot
  escape them: it produces zero rows.
- Columns marked `masked` are absent from every read; referencing one in a
  metric, dimension or filter is a compile error (`MASKED_COLUMN`), not a null.

```ts
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';

compileQuery({ metrics: ['revenue'], dimensions: ['email'] }, model);
// Nl2ChartsError: column customers.email is masked  (details.code = 'MASKED_COLUMN')
```

## Errors you will actually see

| `details.code` | Meaning |
| --- | --- |
| `UNKNOWN_METRIC` | the metric does not exist; aliases are resolved first |
| `AMBIGUOUS_METRIC` | one alias is claimed by several metrics |
| `UNKNOWN_DIMENSION` | the dimension is not declared |
| `AMBIGUOUS_COLUMN` | an unqualified column exists in more than one table |
| `MASKED_COLUMN` | the column is not readable |
| `AMBIGUOUS_JOIN` | more than one relationship connects the tables; candidates are listed |
| `NO_JOIN_PATH` | no declared relationship connects the tables |
| `MISSING_WINDOW_ORDER` | a cumulative or offset metric was queried without its order dimension |
| `UNKNOWN_SEGMENT` | a selected segment is not declared by the model |
| `BAD_TIME_GRAIN` | a `timeGrain` value is not `day`, `week`, `month`, `quarter` or `year` |
| `BAD_WINDOW_SPEC` | a window function has the wrong argument shape, a lag/lead offset, or a malformed frame bound |
| `SET_OP_ARITY` | the two sides of a set operation have different column counts |
| `BAD_OSSIE_DOCUMENT` | an Ossie document has another version, not exactly one semantic model, a non-single-column relationship key, or a field expression that is not a column |
| `BAD_DIMENSION_EXPRESSION` | a derived dimension expression does not parse or fails validation |
| `BAD_TIME_SHIFT` | a `time_shift` metric has an unselected or non-time dimension, a non-positive amount, or an unknown unit |
| `BAD_RANK` | a `rank` metric has an unsupported function or direction, or a partition dimension the query did not select |
| `METRIC_OVERRIDE_NOT_SELECTED` | `metricFilters` or `metricGrain` names a metric the query did not select |
| `METRIC_OVERRIDE_UNSUPPORTED` | an override targets a metric kind that cannot take it, or overrides the same key twice |
| `UNSUPPORTED_OSSIE_METRIC` | an imported Ossie metric carries no `x-nl2charts-definition` payload |
| `NOT_TIME_DIMENSION` | a `timeGrain` override names a categorical dimension |
| `TIME_GRAIN_NOT_SELECTED` | a `timeGrain` override names a time dimension the query did not select |
| `NO_METRIC_REFS` | a derived expression references no metric |
| `METRIC_KIND_MISMATCH` | a cumulative metric's input is not simple, or an offset metric's input is neither simple nor expression |
| `BAD_OFFSET` | an offset metric's offset is zero or not an integer |
| `BAD_PREDICATE` | an aggregate predicate has a bad value, operator or aggregation, compares a table with itself, or sits on a read of another table |
| `METRIC_CYCLE` | metric definitions reference each other in a cycle; `details.path` closes it |
| `MISSING_WINDOW_SIZE` | a trailing cumulative metric has no `window` |
| `BAD_WINDOW_SIZE` | a window is not a positive integer, or an unbounded frame declares one |
| `MISSING_TIME_DIMENSION` | a semi-additive metric has no `timeDimension` |
| `BAD_TIME_DIMENSION` | `timeDimension` is not a time dimension on the metric's table |
| `UNKNOWN_ORDER_FIELD` | an `orderBy` field is neither a selected dimension nor a metric |
| `ORDER_FIELD_NOT_SELECTED` | an `orderBy` metric is not selected by the query |
| `BAD_ORDER_DIRECTION` | `orderBy` direction is not `asc` or `desc` |
| `HAVING_METRIC_NOT_SELECTED` | a `having` metric is not selected by the query |
| `BAD_HAVING_OP` | a `having` operator is outside `= != > >= < <=` |
| `BAD_HAVING_VALUE` | a `having` threshold is not a finite number |

Every code is a value in `details`, so a UI can branch without parsing messages.

## When there is no semantic model: a query intent

Everything above needs a `SemanticModel`: metrics, dimensions, declared joins. Most databases do not
have one, and the honest way to ask a model about such a database is with the schema card — which
means the model writes SQL text, and some of what comes back is wrong for reasons that have nothing
to do with the question: a join predicate in the `WHERE` clause of a `LEFT JOIN`, a literal in the
wrong case, `count(distinct x)` written as `count(x)`, a function the engine does not have.

`renderIntent` takes the other route for the same job. The model describes the query instead of
writing it, and this package renders the statement:

```ts
import { compileIntent, renderIntent } from '@agentix-e/nl2charts-core/semantic';

renderIntent({
  from: 'orders',
  alias: 'o',
  joins: [{ table: 'customers', alias: 'c', on: [{ left: 'o.customer_id', right: 'c.id' }] }],
  select: [{ expr: 'c.name', alias: 'name' }, { expr: 'count(*)', alias: 'n' }],
  where: [{ column: 'o.status', op: '=', value: "O'Brien" }],
  groupBy: ['c.name'],
  orderBy: [{ expr: 'n', direction: 'desc' }],
  limit: 10,
});
// SELECT c.name AS name, count(*) AS n FROM orders o INNER JOIN customers c ON o.customer_id = c.id
//   WHERE o.status = 'O''Brien' GROUP BY c.name ORDER BY n DESC LIMIT 10
```

The contract is one object with ten optional keys, and it is closed on purpose: `from` and `select`
are required, `joins`, `where`, `groupBy`, `having`, `orderBy`, `limit` and `distinct` are not.
Filters are `(column, op, value)` triples rather than SQL fragments, so a value is a *value* — a
string is quoted and its quotes doubled here, an integer stays an integer, `true` is `1` because that
is what SQLite stores. Expressions inside `select`, `orderBy` and `having` are strings, and they are
parsed rather than pasted: columns, numbers, `'string literals'`, `+ - * /` and `||`, comparisons,
`CASE WHEN … THEN … ELSE … END`, parentheses, and a named function set (`INTENT_FUNCTIONS`).

What it costs is expressiveness, and the cost is priced in names rather than exceptions:

```ts
const compiled = compileIntent(value);   // never throws
if (compiled.ok) await db.query(compiled.sql);
else console.warn(compiled.reason, compiled.detail);
// 'not-an-object' | 'unknown-key' | 'missing-from' | 'missing-select' | 'empty-select'
// 'bad-identifier' | 'unknown-identifier' | 'bad-operator' | 'missing-value'
// 'unexpected-value' | 'bad-value' | 'bad-limit' | 'bad-expression' | 'bad-join'
// 'bad-order' | 'bad-direction' | 'unsupported-function'
```

The split between those names is the useful part: `unsupported-function`, `bad-expression` and
`unknown-identifier` mean the vocabulary or the schema was not enough for the question, while
`unknown-key` and `missing-from` mean the reply did not follow the shape at all. They call for
opposite changes, so they are separate values rather than one `INVALID`.

Three behaviours are worth knowing before you build on it:

- **Names are checked, then quoted when the spelling needs it.** A name is a table or a column with at
  most one dot; it may not carry a control character, a semicolon or a comment marker. Everything else
  is allowed, and a name that is not a bare word is double-quoted on the way out — because real
  databases do not spell every column with word characters. BIRD's `california_schools` holds
  `County Name` and `Charter School (Y/N)`, and 4.6% of the columns in that dataset cannot be written
  as a bare word at all.
  Quoting is what makes the schema load-bearing: SQLite reads a double-quoted name that matches no
  column as a *string literal*, so `"County Nam" = 1` compares a column to a constant and returns a
  clean wrong answer instead of an error. Pass the columns you know and the compiler refuses the
  name instead:

  ```ts
  compileIntent(value, { columns: ['frpm.CDSCode', 'frpm.County Name'] });
  // { ok: false, reason: 'unknown-identifier', detail: 'query intent: column "frpm.County Nam" is not in the schema' }
  ```

  The list is matched without case and accepts both `table.column` and `column`. Without it, the
  renderer can still guarantee the *shape* of a statement and nothing about its meaning — a trade
  worth making explicit, which is why the harness always passes the card's columns.
- **An unknown key is refused, not ignored.** A dropped `having` is a silently different query, and a
  query that answers a slightly different question is the failure mode this renderer exists to
  remove.
- **The statement still goes through the guard** when it is executed by the runner. Rendering removes
  text defects; it does not make a statement read-only by itself.

## Interchange with Apache Ossie

`toOssie(model)` serialises a model as an Apache Ossie 0.1.1 document — the
`{ version, dialects, semantic_model }` envelope — and `fromOssie(document)`
imports one back. Standard fields carry what an Ossie consumer can read:
datasets, fields with quoted ANSI SQL column expressions, relationships (a
one-to-many declaration is emitted on the many side, as the spec requires), and
metrics whose `expression.dialects[]` holds an ANSI SQL formula rendered for
that metric kind. `rationale` becomes `description` and `aliases` become
`ai_context.synonyms`.

Ossie standardises definition, not evaluation. Grain, additivity, filters,
`timeDimension` and the exact metric definition travel in `x-nl2charts-*`
payloads inside `custom_extensions` (vendor `COMMON`, the only extension slot
the 0.1.1 schema allows). Masked columns — and dimensions over them — are never
exported.

`fromOssie` refuses instead of guessing:

| code | when |
| --- | --- |
| `BAD_OSSIE_DOCUMENT` | a version other than 0.1.1, not exactly one semantic model, a relationship whose keys are not single-column, or a field expression that is not a column reference |
| `UNSUPPORTED_OSSIE_METRIC` | a metric without the `x-nl2charts-definition` payload; an Ossie expression cannot recover grain, filter or additivity |
| `METRIC_CYCLE` / `BAD_EXPRESSION` | during export, a derived metric whose formula loops or does not parse |

A foreign document without extensions still imports its datasets, fields and
relationships: `dimension.is_time` becomes a time dimension, an absent column
type widens to `string`, and an absent relationship cardinality defaults to
`many_to_one` per the spec. Its metrics are refused with
`UNSUPPORTED_OSSIE_METRIC`, because a wrong grain is a silently wrong number.

## Determinism and limits

- A query with `limit` and no `orderBy` is compiled with an `ORDER BY` over all output
  columns before the cap, so the truncated set is reproducible; an explicit `orderBy`
  replaces that default and runs before the limit.
- The compiler is pure: no I/O, no clock, no random identifiers. The same model
  and query produce the same SQL.
- Generated SQL still goes through the statement guard when executed by the
  runner; the compiler does not bypass it.

## Current limits (v0.2.0)

- Dimensions may come from the metric's table or any shortest join path; a cycle in
  the relationship graph is never traversed. Joining two tables on a path that has no
  cardinality restriction can fan out only when a dimension table is on the many side
  of its relationship; declare grain-first metrics as `additive` or `non_additive`
  according to the definition.
- `ratio` and `derived` nest freely; `cumulative.input` must be a simple metric,
  `offset.input` and `share.input` a simple or expression metric, and `time_shift.input`
  and `rank.input` any metric.
- `semi_additive` requires its `timeDimension` on the metric's own table and as a single
  column, and its snapshot semantics assume rows are complete snapshots at each timestamp.
- `time_shift` joins on the selected time dimension and the other selected dimensions, so
  a query that selects no time dimension or no other dimension gets one row per period.
- One dialect is rendered (DuckDB). Other engines need a new visitor set over
  `SqlPlan`; the plan itself is dialect-neutral.
- Optimizations are read deduplication, projection collapse and limit merging.
  Join pruning is not needed yet because joins are only added when a dimension
  needs them — and that is checked by the 144-query equivalence benchmark.

## A guide for a language model

`renderSemanticGuide(model)` renders the model as deterministic English markdown —
tables without masked columns, relationships, dimensions with grains, metrics with
formulas, grain, additivity and rationale, and a short rules block. It is safe to
place in a prompt (`PromptOptions.knowledge`) or return from a tool: it contains no
data values, and the same model always renders the same bytes. The MCP server exposes
it through `describe_model` next to `query_metric` and `explain_metric`.

`renderSemanticGuide(model, { compact: true })` keeps every declaration name, formula,
segment and join path but drops scalar types, time/categorical suffixes, rationales and
the longer rule prose, and reduces the rules to five sentences. A compiler arm that pays
for its prompt per character can carry the same vocabulary in fewer tokens; the
benchmark runs it beside the full guide as the `compiler-compact` arm.

## Authoring a model from a brief

The compiler is deterministic, so a wrong number starts as a wrong definition. The
model-authoring harness (`eval/semantic-author.ts`, `pnpm bench:semantic-author`) asks a
model to author definitions from a business brief and then answers competency
questions with the authored model. The contract it checks is the one a reviewer would:

- **Reply shape.** One JSON object with `dimensions`, `metrics` and optional `segments`.
  A dimension is a column (`{ name, table, column, kind }`, `kind` is `categorical` or
  `time`; a `time` dimension must carry `grain` one of `day`, `week`, `month`, `quarter`
  or `year`) or a derived expression (`{ name, table, kind: 'categorical', expr }`). A
  metric is one of the ten kinds documented above with its required fields. An unusable
  shape (including a `time` dimension without a grain) is reported as `BAD_SHAPE`, and a
  reply with no JSON object as `NO_JSON` or `BAD_JSON`.
- **Expected kinds.** A brief that says "revenue divided by orders" should author a
  `ratio`, not an `expression` or a `simple` divide. The harness lists the accepted kind
  (or several kinds that mean the same thing, such as `conversion` and `ratio` for a
  completion rate) per metric and reports `KIND_MISMATCH` when the authored model chooses
  another one.
- **Invariants.** Every table and column an authored definition references must exist
  in the schema, masked columns (`customers.email`) may not be referenced by a
  dimension, metric or segment, every metric and dimension reference must resolve, and
  every expression must parse. Violations are named (`MASKED_COLUMN`, `UNKNOWN_TABLE`,
  `UNKNOWN_COLUMN`, `UNKNOWN_METRIC`, `UNKNOWN_DIMENSION`, `BAD_EXPRESSION`,
  `BAD_DIMENSION_EXPRESSION`), and a violated model does not reach the question arms —
  each treatment case fails with the violation text instead of compiling an unsafe
  query.
- **Refusal and clarification.** A brief that asks for a masked column or names a
  column the schema does not have is answered with `{"refuse": "<reason>"}`; a brief
  that is ambiguous or lacks the data a definition needs (for example "profit" with no
  cost column) is answered with `{"clarify": "<question>"}`. Guessing a definition
  fails the scenario even when the guess happens to compile.

A metric over a filtered aggregate returns a row for every group, with `NULL` where no
row matched the filter; a conversion metric with an empty predicate list counts every
row rather than rendering an empty `FILTER (WHERE )` clause.
