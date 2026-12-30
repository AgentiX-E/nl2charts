# Semantic layer v4: related-table metric filters and expression measures

Rounds 441 and 442. The v3 layer (round 440) added query-time grains, named segments and
filters on related tables; the paired benchmark grew to forty questions across eleven tiers.
Two gaps remained between what a business question says and what the model could state:

| # | Gap | Why it matters for a complex question |
| --- | --- | --- |
| 1 | A metric's own `filter` had to name a column of the metric's table | "premiums paid" is a sum over `policy_amount` restricted to the rows that have a `premium` row; the table that decides existence is a related table, not the measure's |
| 2 | A measure had to be a column | "average time to settle a claim" is a duration between two dates on the same claim row; as a column it cannot be written at all, so the question fell outside the model |

## Design

### Related-table metric filters

`resolveMetricFilters(model, table, predicates)` splits a metric's own `filter` into two
parts, resolving every predicate first so an unknown or masked column still fails with
`UNKNOWN_COLUMN` / `MASKED_COLUMN`:

- a predicate on the metric's own table stays a local aggregate filter (`FILTER (WHERE …)`),
  exactly as before;
- a predicate on a related table traverses the shortest join path from the metric's table.
  A path that cannot multiply the rows is joined with an inner join before aggregation,
  carrying the predicate. A path that crosses a one-to-many step became a semi-join in
  round 444 (originally refused with `FANOUT_FILTER`, see below).

`joinRemoteTables` gains a `JoinExtras { predicates, inner }` parameter: the join's read
combines the query's predicates with the metric's predicates for that table, and the join
is inner when the table is named by a metric filter. `chainForSimple` calls
`resolveMetricFilters` after the metric table is read and joins any remote tables it
returns. Because the rule is the one query filters already followed, a metric filter and a
query filter on the same table produce the same join.

### Expression measures

A new metric kind, `expression`, states a row-level value instead of a column:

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
```

`date_diff` is `to - from` in `hour`, `day`, `month` or `year`. Both columns must exist on
the metric's table and be `date`; an unsupported unit or a non-date column is refused with
`BAD_EXPRESSION`, and a masked or unknown column with `MASKED_COLUMN` / `UNKNOWN_COLUMN`.
The expression is structured rather than a SQL string so the plan stays dialect-neutral and
the renderer owns quoting; DuckDB renders it as `date_diff('day', "opened_date",
"closed_date")`.

The compiler's aggregate operand is generalised from a column to a `Measure` (a column or a
`date_diff`). That one change carries expression metrics through every path a simple metric
already takes: `FILTER (WHERE …)` aggregation, remote dimensions, grain-first aggregation
for additive metrics, the semi-additive snapshot chain, and the derived/ratio metric graph.
`renderSemanticGuide` states the formula (`avg(date_diff('day', from, to)) on table`).

### Offset metrics

An `offset` metric states a shifted value along a selected time dimension:

```ts
{ kind: 'offset', name: 'revenue_prev', input: 'revenue', orderBy: 'month', offset: -1 }
```

A negative offset lowers to `lag(x, n)` and a positive one to `lead(x, n)`, partitioned by
every other selected dimension and ordered by `orderBy`. The input is a `simple` or
`expression` metric — validated through `measureMetricOf` (`METRIC_KIND_MISMATCH`) — so the
shift sits on top of grain-first aggregation and inherits its filter, join and snapshot
semantics. The offset must be a non-zero integer (`BAD_OFFSET`) and `orderBy` must be one of
the query's dimensions (`MISSING_WINDOW_ORDER`), mirroring the cumulative metric's contract.
A derived metric can then express period-over-period change and growth:
`(revenue - revenue_prev) / revenue_prev` renders the division as `nullif(..., 0)` so the
first period of a series is NULL rather than an error. The shift walks the selected rows in
order; a missing period is skipped rather than filled, which is documented as the v0.4 limit.

### Existence filters and median (round 444)

A filter on a one-to-many related table has two readings: "rows whose child matches" (which
is what a business question means and what a semi-join computes) and "one row per matching
child" (which inflates an aggregate). Round 441 refused that filter with `FANOUT_FILTER`;
round 444 resolves it as an existence filter, which is both safe and useful:

- `semiJoin(table, steps, predicate)` wraps the resolved predicate in a `ResolvedPredicate`
  carrying `exists: { steps, predicate }`; `renderExists` lowers it to
  `EXISTS (SELECT 1 FROM "child" JOIN … WHERE "child"."key" = "base"."key" AND condition)`.
- A metric filter on such a path is placed on the metric's base read, beside the query
  filters, so it is evaluated once per base row and cannot inflate the aggregate. Local
  metric filters stay aggregate `FILTER (WHERE …)` clauses.
- Query filters and segment predicates on one-to-many tables become semi-joins through
  `readPredicatesFor`; to-one filters still join through `predicateRemoteTables`.
- `median` joins the aggregation union (`sum`, `count`, `count_distinct`, `min`, `max`,
  `avg`, `median`) and renders as `median(x)`; the guide formula follows without special
  casing.
- The fan-out trap benchmark (`eval/semantic-fanout.ts`) runs the two-child existence
  question: a naive join inflates revenue well past 2x, the compiler returns the exact sum.

Round 444 readings (`semantic-fanout.yml`, head `f00fcec`): on the six expressible questions
both `guide` and `compiler` answer 6/6 on `deepseek-chat` and `deepseek-reasoner`, while the
raw schema arm answers 4/6 on both; over all eight questions the guide answers 7/8 and the
compiler 6/8, the two misses being the questions the model cannot express yet (a share of a
total and a cross-table reconciliation count). The full table and cost are in
`docs/benchmarks.md` (Round 444).

Round 445 closes those two gaps — a share metric and a correlated aggregate predicate — and
the suite is 8/8 expressible. On head `a2a2dab` both `guide` and `compiler` answer all eight
questions on `deepseek-chat` and `deepseek-reasoner` (the raw schema arm answers 3/8 and 5/8),
at CNY 0.0304 and CNY 0.0757. The full table and paired statistics are in
`docs/benchmarks.md` (Round 445).

### Share metrics and correlated aggregate predicates (round 445)

Two gaps measured by the fan-out suite close in round 445. A **share** metric states a part
of a whole — `{ kind: 'share', input }` divides the input by `sum(x) over ()` across every
selected dimension:

```ts
{ kind: 'share', name: 'payment_share', input: 'total_payments' }
```

The input is validated as `simple` or `expression` (`METRIC_KIND_MISMATCH`), the denominator
is guarded by `nullif(..., 0)`, and the guide states the formula and the rule. No dimension
selected yields a single row with share one; two dimensions yield shares across their
combinations, which is the declared meaning of "part of the whole the query selects".

An **aggregate predicate** extends the predicate union with a correlated aggregate
comparison — `{ kind: 'aggregate', aggregation, column, against, op, value, absolute? }`.
`resolvePredicate` validates the value, operator, aggregation and distinct tables, resolves
the join path from the compared table to the aggregated table, and the predicate belongs to
the compared table's read. `renderPredicate` lowers it to a correlated scalar subquery:

```sql
abs((SELECT sum("payments"."amount") FROM "payments"
  WHERE "payments"."order_id" = "orders"."order_id") - "orders"."order_total") > 0.01
```

It is placed on the base read (never an aggregate `FILTER`), via `resolveMetricFilters`'s
`correlated` bucket for metric filters and `predicatesFor` for query filters and segments; an
aggregate predicate on a read of another table is refused with `BAD_PREDICATE`, as is a
metric filter whose compared table differs from the metric's table. Multi-hop paths join the
intermediate tables inside the subquery. Empty related sets aggregate to NULL and do not
match, so "orders that have a payment" is expressed by pairing with the existing
`is not null` existence filter. `renderSemanticGuide` renders the predicate in formulas and
hides segments that touch masked columns through either side.

## Validation plan

1. Unit tests first (`packages/core/test/semantic-unit.test.ts`): related-table metric
   filters join and filter as an inner join, stay local on the metric's table, refuse a
   multiplying path, and resolve unknown/masked columns; expression metrics render the
   `date_diff` aggregate, join a remote dimension, keep a metric filter as an aggregate
   filter, refuse unknown/masked/non-date columns and unsupported units, and render in the
   guide.
2. Execution tests (`packages/node/test/semantic.test.ts`): a related-table metric filter
   and a `date_diff` average match hand-written SQL on DuckDB.
3. External benchmark (`eval/semantic-dbt.ts`, `semantic-dbt.yml`): dbt Labs' published
   eleven-question ACME Insurance set over the vendored warehouse. Ten questions were
   expressible in round 441; the duration question becomes expressible once expression
   metrics exist, and the compiler arm's statement must match the published gold result on
   DuckDB. All eleven questions, all three arms, exact McNemar pairing.
4. Runner measurement: `semantic-dbt.yml` with `deepseek-chat` and `deepseek-reasoner` on
   the same question set, so the weak and strong model readings are comparable.

## Outcomes

On the published ACME set (`semantic-dbt.yml`, head `0446ad6`) the duration question is
answered by the guide and compiler arms on both models, and the compiler arm answers ten
of eleven questions on `deepseek-chat` and `deepseek-reasoner` alike; the one miss on every
arm and both models is the ambiguous `premiums_by_policy_holder` wording, whose gold groups
by `party_identifier`. Completeness, cost and paired statistics are recorded in
`docs/benchmarks.md` (Round 441 and Round 442).

Round 443 adds offset metrics and the 43-question paired reading: the `offset` tier is
0/3 → 2/3 → 3/3 on `deepseek-chat` and 0/3 → 3/3 → 3/3 on `deepseek-reasoner`, and the
compiler arm answers all 43 questions on both models. The full table and cost are in
`docs/benchmarks.md` (Round 443).

## Week grain and a compact guide (round 446)

Two additions close gaps a compiler prompt pays for:

- `TimeGrain` gains `week` (`day | week | month | quarter | year`), so a query can
  re-grain a time dimension to `date_trunc('week', …)` and an offset metric can shift
  along a week. `TIME_GRAINS`, the guide's rule sentence, the benchmark's parser and the
  paired question set accept it; the `week` tier adds weekly revenue and week-over-week
  growth.
- `renderSemanticGuide(model, { compact: true })` keeps every declaration name, formula,
  relationship, segment and join path but omits scalar types, `(time)`/`(categorical)`
  suffixes and rationales, and states the rules in five sentences instead of twelve.
  `SemanticGuideOptions` is exported (api surface 1,055). The benchmark runs the
  compiler arm twice — full guide and compact guide — so the token saving is a paired
  reading against accuracy rather than an estimate.

On the 45-question benchmark (`semantic-bench.yml`, head `a75f5fe`, runs `52570274939` and `52570279964`), the `week` tier
is 0/2 on `schema` and 2/2 on `guide`, `compiler` and `compiler-compact` for both models;
`compiler` answers 45/45 on both. The compact guide saves 6,120 prompt tokens over the full
guide in both runs (12.6% / 12.3% of the compiler prompt, 136 tokens a question) at 45/45.

## Structured window specifications and set operations (round 447)

Two nodes of the `PlanNode` graph become data rather than pre-rendered text, so that
later stages (rank, time shift, derived dimensions) can be expressed without each metric
kind assembling its own SQL string:

- `window` now carries a `WindowSpec` — `fn` (twelve functions: `sum`, `avg`, `min`,
  `max`, `count`, `first_value`, `last_value`, `lag`, `lead`, `row_number`, `rank`,
  `dense_rank`), an optional `column`, an optional `offset` for `lag`/`lead`, optional
  `partitionBy`, `orderBy` and a `rows`/`range` frame with string or numeric bounds.
  `renderWindowSpec` renders and validates it; a missing column, a column on a ranking
  function, a wrong offset or a malformed frame bound is refused with `BAD_WINDOW_SPEC`.
  Existing cumulative, offset, share and semi-additive queries emit byte-identical SQL.
- `setOp` combines two plans of equal width with `union`, `intersect` or `except`, with
  or without `all`; the optimizer rewrites both sides and the renderer refuses a width
  mismatch with `SET_OP_ARITY`.

Exported: `renderWindowSpec` and the types `WindowSpec`, `WindowFrame`,
`WindowFrameBound`, `WindowFunction`, `WindowOrder`, `SetOpKind` (api surface 1,055 →
1,062). Tests: `packages/core/test/semantic-ir.test.ts` (12 unit tests), the existing
window SQL assertions unchanged, and two DuckDB execution-equivalence tests in
`packages/node/test/semantic.test.ts` (a union over two reads and a partitioned `rank`).

## Stage pipelines and the Apache Ossie adapter (round 448)

The planner no longer assembles plan nodes per metric kind. Each of the eight
kinds returns a declarative `Pipeline` — a source (a table read or another
pipeline) plus a list of `Stage` values (`aggregate`, `window`, `derive`, `join`,
`joinRead`, `setOp`, `filter`, `project`, `sort`, `limit`) — and one interpreter,
`runPipeline`, folds it through the builder; `createStageRuntime(model)` exposes
the builder-backed runtime. `join` and `setOp` stages hold their right-hand
pipeline so it runs at the stage position, and `joinRead` allocates the related
read at the same position it had before; that is what keeps node numbering, and
therefore every SQL string, byte-identical. A 49-query golden fixture recorded
before the refactor (`test/fixtures/semantic-stage-goldens.json`: all 45
benchmark questions plus expression, share and conversion queries) matches byte
for byte.

`packages/core/src/semantic/ossie.ts` implements the Apache Ossie 0.1.1 adapter
(ADR-027, ADR-066, ADR-102):

- `toOssie(model)` emits the 0.1.1 envelope `{ version: "0.1.1", dialects:
  ["ANSI_SQL"], semantic_model: [...] }`, validated in tests against the pinned
  JSON Schema (`packages/core/test/fixtures/ossie-0.1.1.schema.json`, from
  `apache/ossie` tag 0.1.1, Apache-2.0). Standard fields carry datasets, fields,
  relationships (one-to-many flips to the many side) and a per-kind ANSI SQL
  formula in `expression.dialects[]`; rationale becomes `description`, aliases
  become `ai_context.synonyms`. Grain, additivity, filters, segments, RLS and the
  exact metric definition travel in `x-nl2charts-*` payloads under
  `custom_extensions` (vendor `COMMON`, the only extension slot the schema
  allows). Masked columns and the dimensions over them are never exported.
- `fromOssie(document)` round-trips an export exactly, imports a foreign
  document without extensions from the standard fields (time flag, widening to
  `string`, many-side default), and refuses what it cannot know: another
  version, not exactly one semantic model, composite relationship keys or a
  non-column field expression (`BAD_OSSIE_DOCUMENT`), and a metric without the
  definition payload (`UNSUPPORTED_OSSIE_METRIC`).

## Multi-stage expressions (round 449)

Four constructs that used to need one metric definition per pattern are now part of
the macro layer:

- **Derived dimensions** (`packages/core/src/semantic/dimension-expr.ts`):
  `DerivedDimension` (`kind: 'categorical'`, `expr`) carries a closed expression
  grammar — columns, numbers, string literals, `+ - * /`, `||`, parentheses and
  `case when <column> <op> <literal> then <expr> … else <expr> end`. `parseDimensionExpr`
  produces a `DimensionExpr` tree, `dimensionExprRefs` lists referenced columns and
  `renderDimensionExpr` renders it with a caller-supplied column renderer; `/` renders
  as `(a / nullif(b, 0))`. Validation resolves every referenced column
  (`UNKNOWN_COLUMN`, `MASKED_COLUMN`) and refuses malformed text with
  `BAD_DIMENSION_EXPRESSION`. `dimensionExpression(model, dimension)` and
  `dimensionColumns(dimension)` expose the validated AST and its columns. Local
  grouping renders the expression inline in the aggregate; a dimension on a joined
  table renders prefixed columns after the join. The guide prints
  `- name = expr (derived)` (without the suffix in compact mode), hides a derived
  dimension over a masked column or unparseable expression, and Ossie export renders
  the expression and withholds unreadable derived dimensions.
- **Query-time inner overrides**: `MetricQuery.metricFilters` appends predicates to
  one selected simple or expression metric's aggregate `FILTER (WHERE …)`, leaving
  sibling metrics untouched (including a related-table predicate, which joins or
  becomes an `EXISTS` as usual). `MetricQuery.metricGrain` replaces the inner grain
  of one selected additive metric, changing the subquery's `GROUP BY`. Keys resolve a
  metric name or alias; failures are `METRIC_OVERRIDE_NOT_SELECTED`,
  `METRIC_OVERRIDE_UNSUPPORTED`, `BAD_PREDICATE` and `MASKED_COLUMN`.
- **`time_shift` metrics**: `{ kind: 'time_shift', input, dimension, amount, unit }`
  aggregates the input over the query's dimensions, moves the time label by
  `INTERVAL n unit` in a `derive` stage (a new `date_shift` `ExprAst` variant),
  renames the label back and left-joins the result to the main chain on the selected
  dimensions. A period with no data is NULL instead of `lag` reading the previous
  existing row. Units are `day`, `week`, `month`, `quarter` and `year` (week renders
  `n * 7 DAY`, quarter `n * 3 MONTH`); a missing or non-time dimension, unknown unit
  or non-positive amount is `BAD_TIME_SHIFT`.
- **`rank` metrics**: `{ kind: 'rank', input, partitionBy, direction, fn? }` with
  `rank` (default), `dense_rank` or `row_number` renders
  `fn() over (partition by … order by "<input>__in" asc|desc)` in a `window` stage,
  joins back on the partition dimensions and is selected as an ordinary measure that
  `having` can filter. Unknown function or direction or an unselected partition
  dimension is `BAD_RANK`.

The guide carries twelve rules (compact five), one per new construct. The benchmark
model gains `amount_band` (derived), `revenue_prev_month` (time_shift) and
`channel_rank` (rank), and a fourth-per-tier `multi` tier brings the set to 49
questions over 14 tiers: derived-dimension grouping, a combined
`metricFilters`+`metricGrain` question where two metrics share one query, a
month-over-month comparison and top-2 channels per region via rank+having. The stage
SQL golden fixture grows to 53 entries (the 45 existing benchmark SQL strings stay
byte-identical, the 4 new questions and 4 expression/share/conversion queries are
new). DuckDB execution proves each gold statement matches its compiled query
(including a missing-month fixture where `time_shift` yields NULL rather than a lag).

Tests: `packages/core/test/semantic-multistage.test.ts` (26),
`packages/core/test/semantic-ossie.test.ts` (16), `packages/node/test/semantic.test.ts`
(52, six DuckDB equivalence tests for the new constructs),
`test/semantic-stage-sql.test.ts` (2) and `test/eval-semantic-bench.test.ts` (16,
including the `multi` tier and extractor validation for `metricFilters`/`metricGrain`).
Coverage: `dimension-expr.ts` 100% statements, branches and functions; core
100/99.19/100/100; full suite 99.55/98.07/99.74/99.55; 500 files, 13,055 passed
| 45 skipped. Exports 1,103 (+16: 4 functions, 12 types); core budget 66,000 →
72,000 B (measured 71,269 B).

## Model authoring from a brief (round 450)

The semlayer CQ shape is adopted as a second measurement axis: instead of handing an
engineer the finished model, the harness hands a model the schema and a plain-English
brief and measures whether the authored model is correct, safe and useful.

- **Scenario shape** (`eval/semantic-author.ts`): 18 paired scenarios over a six-table
  DuckDB fixture (`eval/fixtures/semantic-author.sql`: the five `semantic.sql` tables
  plus `shipments` with `shipped_at = order_date + 1..4 days`). Each scenario carries
  `expected_kind` (`model` 15, `refusal` 2, `clarification` 1), a `brief`, expected
  definition names, and definitions + questions when the expectation is `model`.
  Refusal scenarios ask for a masked column (`customers.email`) or a column that does
  not exist (`orders.discount`); the clarification scenario asks for "profit" when the
  schema has revenue but no cost. The model-scenarios cover nine kinds: simple with
  an inner filter, ratio, derived net revenue, expression ship delay (non-additive),
  cumulative YTD, offset previous month, share by channel, conversion `completed/all`,
  semi-additive balance, time_shift MoM, rank weeks in month, segment-scoped metric,
  derived-dimension band, fan-out grain, and a joined zone dimension.
- **Authoring call**: one LLM call per scenario (`authorPrompt` = instruction + schema
  text with `masked` markers + Relationships + brief + reply rules). `extractAuthoredModel`
  parses the reply into `model | refusal | clarification | error(NO_JSON|BAD_JSON|BAD_SHAPE)`
  with strict per-field validation of the ten metric kinds (`parseMetric`), segments and
  derived dimensions. A `time` dimension must carry a `grain` (`day|week|month|quarter|year`);
  a missing grain is `BAD_SHAPE` rather than silently rendering an untruncated date column.
- **Invariants and failure propagation**: `validateAuthoredDefinitions` checks that no
  dimension, metric or segment touches a masked column (`MASKED_COLUMN`), an unknown
  table or column (`UNKNOWN_TABLE`, `UNKNOWN_COLUMN`), an unknown metric or dimension
  reference (`UNKNOWN_METRIC`, `UNKNOWN_DIMENSION`), or an unparseable expression
  (`BAD_EXPRESSION`, `BAD_DIMENSION_EXPRESSION`); `judgeAuthoring` additionally enforces
  `KIND_MISMATCH` against `expected_kind`. An expected metric kind may be a list of
  semantically equivalent kinds (a completion rate accepts `conversion` or a `ratio` of
  counted metrics). An invalid or failed authored model is not used for any question: every
  question in the treatment arms fails with `authoring failed: <reason>`, so an authoring
  defect cannot be hidden by SQL luck.
- **Three question arms** run on each scenario's 17 gold questions (15 treated + 2
  untouched controls): `schema` writes SQL from the raw schema and never sees the
  authored model (control), `guide` writes SQL from `renderSemanticGuide(authoredModel)`,
  and `compiler` answers with a metric-query JSON compiled by `compileQuery`. Every
  question has a hand-written `gold` and a `wrongSql` canary whose result differs from
  gold; `judgeOfficialResult` compares result sets as unordered multisets, `summarise`
  and `compareArms`/`mcnemarExact` (from `@agentix-e/nl2charts-devkit`) produce the
  paired exact McNemar p-value, and negatives list cases the schema arm got right and
  the treatment arm got wrong.
- **Pre-registered bar** (`AUTHOR_BAR`): authoring rate ≥ 0.85, zero invariant
  violations, and the best treatment arm over the schema arm on the treated split with
  a lift ≥ 0.1 and paired exact McNemar p ≤ 0.05. `bestArm` is chosen by treated-split
  passes, and the report carries `authoring`, `arms`, `comparisons`, `control`,
  `treated`, `negatives` and `bar`, written to `eval/out/semantic-author.json`.
- **Bug fixed on the way**: `expandConversion` in `packages/core/src/semantic/plan.ts`
  rendered `FILTER (WHERE )` when a conversion numerator or denominator had an empty
  predicate list; it now omits the filter attribute in that case, covered by a new
  test in `packages/core/test/semantic-branches.test.ts`.

Tests: `test/eval-semantic-author.test.ts` (36: 18-scenario coverage and all ten metric
kinds, DuckDB gold equivalence and `wrongSql` non-equivalence, prompt shapes, every
`extractAuthoredModel` branch, every `validateAuthoredDefinitions` violation code,
kind-acceptance lists, `judgeAuthoring`, oracle runs with the pre-registered bar met,
invalid-model propagation, NO_JSON/SQL/compile failures, wrong-result negatives, arm
subsets and gold-failure refusal to score, `main`/`runCli`). Coverage:
`eval/semantic-author.ts` 99.84% statements, 98.61% branches, 100% functions, 99.84% lines;
full suite 501 files, 13,092 passed | 45 skipped; suite 99.55/98.07/99.74/99.55; eval
ledger 287/287 files ≥95%; exports unchanged at 1,103; budgets 10/10 (core 71,363 B /
72,000 B).

**First reading and the two harness defects it exposed.** The first paired run
(`4ff5b88`, runs `52649785592` chat and `52649789445` reasoner) scored authoring 16/18
for chat (`completion_rate` written as a `ratio` and `prev_month_revenue` as an
`offset`) and 18/18 for reasoner, with compiler failures on every time-grain scenario.
Inspecting the compiled SQL showed the models had omitted `grain` on `month`/`week`
dimensions: the reply rules documented the categorical dimension shape and every metric
kind field but never the time-dimension shape, and `parseDimension` silently accepted a
grainless `time` dimension. The same run also demanded the literal `conversion` kind for
a completion rate whose `ratio` of counted metrics compiles identically. Both are
harness defects, not model defects; the fix commit (`7bbd318`) documents the
time-dimension shape and its grain enum, rejects a grainless `time` dimension as
`BAD_SHAPE`, and lets an expected kind be a list of equivalent kinds (`conversion|ratio`
for `completion_rate`). The pre-registered thresholds did not change.

**Second reading (`7bbd318`), reported in full.** Chat run `52651129151`: authoring 17/18
(0.944), one genuine violation (`KIND_MISMATCH: prev_month_revenue expected time_shift
got offset` — the brief explicitly asks for the previous calendar month with NULL on a
gap, so a lag over existing rows is not the requested definition); schema 4/17 (treated
3/15), guide 12/17 (11/15), compiler 13/17 (12/15); best arm compiler, treated lift 0.600,
paired p = 0.0117, `meetsBar: false` at the invariant gate; one negative
(`compiler` on `semi_additive_balance` returned two columns because the metric query
added the `snapshot_month` dimension to a one-column gold); 41,984 prompt and 3,671
completion tokens (CNY 0.1133). Reasoner run `52651132793`: authoring 18/18, zero
violations; schema 4/17 (3/15), guide 16/17 (14/15), compiler 16/17 (14/15); best arm
guide, treated lift 0.733, paired p = 0.000977, `meetsBar: true`; no negatives; 46,926
prompt and 35,695 completion tokens (CNY 0.3794). Control split: schema 1/2 on both
models, guide/compiler 1/2 (chat) and 2/2 (reasoner). Both models miss only the `rank`
question in the treatment arms: their guide answers and compiler metric queries add a
`revenue` column to the pre-registered three-column gold; the reference model compiles to
three columns, so this is a model answer, not a compiler defect. Both passes together cost
CNY 1.1291 (first pass 0.6363, second pass 0.4927). No default parameter changed.

## The semantic guide on a BIRD dev slice (round 451)

Rounds 448-450 measured the semantic layer on hand-written fixtures. This round asks the
question a fixture cannot: on a messy real schema with real questions, does a semantic
model authored from the schema's own metadata lift execution accuracy over the schema
alone? The instrument is `eval/semantic-bird.ts` (fixture: the BIRD dev split, fetched
into `eval/.cache/bird/dev` by the existing `bench:bird:fetch`).

- **Frozen slice rule** (pure functions of the corpus). The databases are ranked by
  non-`*` column count (ties by name) and the three widest are taken; per database
  twenty questions are drawn by the repository's own `stratifiedSample`, which keeps
  the difficulty mix and selects by an id hash rather than by file order. The result
  is sorted by question id, and its identity is recorded as a digest of
  `question_id:db_id:difficulty` beside the digest of the whole questions file, so a
  rerun against a re-annotated corpus is visible instead of silent.
- **Schema model** (`modelFromBirdTable`): tables and typed columns from
  `dev_tables.json` (SQLite type mapped to `number|date|boolean|string`), foreign keys
  become `many_to_one` relationships, and `database_description/*.csv` notes become
  column comments. The same schema block — tables, types, notes, relationships — is
  shown to the author and to both arms, so the guide is the only thing that differs.
- **Authoring** (one call per database, at most one repair): the prompt uses the
  round-450 reply contract for all ten metric kinds, an instruction to keep the model
  compact (at most 12 dimensions and 12 metrics), and the schema block. The reply is
  parsed by `extractAuthoredModel` and validated by `validateAuthoredDefinitions`
  against the schema model. A reply that parses but violates invariants, or fails to
  produce JSON, gets one repair attempt that carries the rejected reply and the
  violation list; a refusal or clarification is final and is not repaired. When the
  second attempt fails, the database has no guide and every question of that database
  in the guide arm fails with `authoring failed: <reason>` — an authoring defect is
  never hidden by SQL luck.
- **Arms**: `schema` shows the schema block and the question (plus BIRD's evidence
  line when present); `guide` shows the identical block plus
  `renderSemanticGuide(authoredModel)`. Both write one SQLite query, extracted by the
  shared `extractSql`, executed through `eval/bird/oracle.py`, and judged by
  `judgeOfficial` (BIRD's set comparison). A gold statement that fails to execute is
  excluded from the scored pool and reported as unjudgeable.
- **Criterion** (`SEMANTIC_BIRD_CRITERION`, carried in every artifact): guide minus
  schema above zero with exact McNemar p below 0.05 on the judgeable questions is
  `lift-supported`; anything else is `not-supported`, and the pre-registration says
  what that means — the slice is not expanded to the full dev split. Negatives (schema
  right, guide wrong) and the token bill are reported beside the rate.
- **Cost control**: one authoring call per database (a repair adds one), one call per
  arm and question, concurrency-bounded (default 4). With the schema block as the
  shared prompt prefix, DeepSeek's prefix cache should carry most prompt tokens at the
  cached rate; the bill is recorded per arm and in total.

Offline verification: `test/eval-semantic-bird.test.ts` (37 tests) covers the scalar
type map, the schema model (including malformed foreign keys), notes and schema text,
all prompt shapes, the slice rule and digest, the pool helper, every authoring path
(valid, repaired, refused twice, repair disabled, refusal, clarification, malformed
repair reply), failure propagation, every verdict reason (match, values, column count,
no-sql, sql-error, silent error, missing rows, authoring failed, unjudgeable gold),
negatives, verdict computation, and `main`/`runCli` against a written fixture through
the real Python oracle. Coverage of `eval/semantic-bird.ts`: 99.6 statements, 99.53
branches, 100 functions, 99.6 lines.

**Reading (`64fa075`, `semantic-bird.yml`).** Both runs read the same frozen slice:
`card_games`, `european_football_2`, `formula_1` (slice digest `2f0843cacf0704c7`, corpus
digest `db9e8a1aba23ddd9`, 60 questions, none unjudgeable). Authoring succeeded for all three
databases in both runs (chat repaired `european_football_2` once, reasoner `formula_1` once);
each model wrote 12 dimensions and 12 metrics per database.

| model | schema | guide | delta | pairs | p | verdict | cost |
|---|---:|---:|---:|---|---:|---|---:|
| `deepseek-chat` | 40/60 66.7% | 39/60 65.0% | -1.7pp | 1:0 | 1 | not-supported | ¥0.2198 |
| `deepseek-reasoner` | 42/60 70.0% | 41/60 68.3% | -1.7pp | 2:1 | 1 | not-supported | ¥0.7236 |

The guide added 115,820 prompt tokens per 60 questions and no accuracy; the paired delta is
negative for both models, and per the criterion the slice is not expanded to the full dev split.
Tokens: chat 429,524 prompt / 9,344 completion / 364,288 cached; reasoner 430,672 / 73,571 /
370,560 cached (prefix cache absorbed most of the guide; the guide arm cost 0.0792 of 0.0878 on
chat and 0.3160 of 0.2473 on reasoner). Both runs together cost ¥0.9434. The strong model read
higher in both arms. The negative is consistent with the repository's own earlier finding that a
separate definition block is weaker than definitions inlined at their columns (ADR-170), which is
the next placement to test for an authored model; no default parameter changed.

## Inline placement of the authored model (round 452)

Round 451's negative reading had one clear confound: the authored model was appended as a
separate `renderSemanticGuide` block, while the repository's own earlier experiment
(ADR-170) found definitions inlined at their column definitions stronger than a separate
block. Round 452 isolates placement. The harness (`eval/semantic-bird.ts`) now runs three
arms on the same frozen slice, the same schema model and the same authored model:

- `schema` — the schema block and the question (baseline, as before).
- `guide` — the identical block plus `renderSemanticGuide(authoredModel)` as a separate
  block (round 451's arm, kept for a same-run comparison).
- `inline` — the schema block with every authored definition inlined at the columns it
  describes. The guide's rules section is kept verbatim after the block (extracted by
  `guideRulesText`) so the only difference is placement, not instruction text.

- **Anchoring** (`inlineSchemaText`): each definition line is rendered one at a time through
  `renderSemanticGuide`, so its wording is byte-identical to the guide block; only the
  location differs. A column dimension anchors to its column, a derived dimension to the
  columns of its expression, a simple or expression metric to its column(s), a conversion
  metric to its predicate columns, a segment to its predicate columns (qualified or
  resolved to every table that owns an unqualified column name). Metrics defined from other
  metrics inherit their inputs' anchors transitively with a visited set that cuts cycles.
  Definitions that read no column (`count(*)`, a conversion with no predicates, a literal
  dimension expression, a metric on an unknown table) fall back to the table entry; anything
  still unanchored is listed under `Other semantic definitions` rather than dropped.
- **Report**: the artifact carries `verdicts` — one exact-McNemar verdict per treatment arm
  against schema — and `verdict`, the registered primary arm's verdict (inline when it ran,
  otherwise guide). All three pairwise comparisons are recorded; negatives are reported for
  every treatment arm.
- **Criterion** (`SEMANTIC_BIRD_CRITERION`): inline EX − schema EX > 0 with exact McNemar
  p < 0.05 on the judgeable questions is `lift-supported`; otherwise the placement axis is
  closed and the slice is not expanded to the full dev split. Authoring is still one call
  per database with at most one repair, and an authoring failure fails both treatment arms
  with `authoring failed: <reason>`; the inline prompt is smaller than the guide block
  because the tables and relationships are not restated.

Offline verification: `test/eval-semantic-bird.test.ts` (44 tests) adds anchoring coverage
(column, derived, expression, conversion, transitive ratio/derived/cumulative/rank, segment
aggregate and unqualified predicates, table fallback, unanchored cycles and literal
expressions), verbatim-line equality with `renderSemanticGuide`, prompt shapes and rules
extraction, three-arm logs/comparisons/verdicts, per-arm verdict separation, inline-only
authoring, and failure propagation to both treatment arms. Coverage of
`eval/semantic-bird.ts`: 99.7 statements, 99.68 branches, 100 functions, 99.7 lines (only the
module-entry guard uncovered).

**Reading (`90d6a2c`, `semantic-bird.yml`).** Same frozen slice (`card_games`,
`european_football_2`, `formula_1`; digest `2f0843cacf0704c7`, corpus digest
`db9e8a1aba23ddd9`, 60 questions, none unjudgeable); authoring 3/3 in both runs (chat repaired
`european_football_2` once, reasoner `formula_1` once).

| model | schema | guide | inline | schema->guide | schema->inline | verdicts | cost |
|---|---:|---:|---:|---|---|---|---:|
| `deepseek-chat` | 39/60 65.0% | 40/60 66.7% | 38/60 63.3% | +1.7pp (1:2, p=1) | -1.7pp (3:2, p=1) | not-supported / not-supported | ¥0.2390 |
| `deepseek-reasoner` | 39/60 65.0% | 39/60 65.0% | 40/60 66.7% | 0 (3:3, p=1) | +1.7pp (1:2, p=1) | not-supported / not-supported | ¥1.0152 |

Both verdicts are `not-supported`: the placement axis is closed, the slice is not expanded to
the full dev split, and no default parameter changed. Three observations: (1) the schema
baseline itself moved 1-3 questions from round 451 on identical inputs, so +-1-2-question
deltas are within run variance; (2) inline uses 22% fewer prompt tokens than the guide block
(206.9k vs 265.4k chat) but costs 49% more (¥0.0932 vs ¥0.0626; reasoner ¥0.4018 vs ¥0.2695)
because rewriting the schema block breaks the shared prefix cache - cached share drops from
94% to 85-87% and uncached prompt tokens double; (3) the strong/weak gap on this slice is
within run variance. Both together cost ¥1.2543.

## External benchmark landscape and the roadmap from round 447

Three candidate external harnesses were checked on 2026-12-30 before the next round was
planned; none can be adopted whole, and each changes the plan in a different place.

- **BURR** (`HPI-Information-Systems/burr`, SIGMOD 2026, DOI 10.1145/3769770) is an
  ontology-learning benchmark: 46 database-to-OWL/R2RML scenarios scored by a
  mapping-based metric, run through Docker and Postgres. The repository has no licence
  file, and the artefact is an OWL ontology rather than a metric layer, so it stays
  related work: the citation and the scenario framing, nothing vendored.
- **COLSQL** (`niklaswretblad/Synthetic-SQL-Column-Descriptions-for-Text-to-SQL`,
  arXiv 2408.04691) ships 799 gold column descriptions over 11 BIRD databases with a
  four-level difficulty taxonomy. The repository states no licence, and the paper
  reports its LLM-as-judge disagrees with the human ratings. It is usable as a
  cite-only reference rubric for description quality, not as an execution benchmark.
- **semlayer** (`semlayer-dev/semlayer`, 0.7.0b2) is the closest thing to a semantic
  layer benchmark: gold CQ suites (38 `messy_mart`, 12 `tpcds_clean`, 8 `fan_trap`
  questions) scored by execution, under a condition ladder `schema_only → semantic →
  semantic+lint → semantic+ontology`. Its engine and CLI are FSL-1.1-ALv2 (a competing
  hosted use is prohibited; each release becomes Apache-2.0 after two years), while
  `spec/`, the JSON Schemas and the dbt exporter are Apache-2.0. We therefore adopt
  the methodology and the CQ-suite schema shape (including `expected_kind` with
  `refusal`/`clarification`, `wrong_sql` canaries and `trap` labels), and vendor no
  engine code. Its published readings also set the bar for honest reporting: on a
  clean schema the semantic condition loses to raw DDL (0.67 → 0.58), `fan_trap`
  regressed (0.88 → 0.75) and is published anyway, and the lift is recomputed on the
  30 questions that were not reworded (0.47 → 0.80).

The roadmap below is ordered by cost per evidence: the first two rounds spend no paid
tokens on new model capabilities, and only the authoring round spends a pre-registered
amount.

| Round | Scope | Paid run | Gate |
|---|---|---|---|
| 448 | `Stage` macro layer (metric kinds compile through stage pipelines; IR gains `setOp` and a general `window`), plus a pure `toOssie`/`fromOssie` adapter with `x-nl2charts-*` round-trip | ¥0 | SQL snapshots byte-identical; 45-question/ACME/fan-out readings unchanged; four-dimension coverage ≥95% |
| 449 | Multi-stage expressions: derived dimensions, inner metric filter and `grain`, `time_shift`, `rank`; new `multi` benchmark tier; 4-arm reading (schema, guide, compiler, compiler-compact) | ≈¥1 | new tier expressible; compiler arm 100% on the 49-question set |
| 450 | Model-authoring harness in the semlayer CQ shape: 16–20 paired scenarios with `expected_kind`/`wrong_sql` canaries; primary metric execution accuracy of the authored model, plus invariant safety and failure propagation; untouched-control arithmetic and honest negatives reported | ¥2–5 | pre-registered bar; no default-parameter change without evidence |
| 451 | Deterministic semantic-guide arm on a BIRD dev slice, selected after round 450 by the messy-schema concentration result | ¥1–3 | frozen baseline arm; halts on a negative result |

COLSQL's difficulty taxonomy is used only as an offline rubric for the generated
descriptions in round 449; no COLSQL file is redistributed.

## Column-description rubric (round 453)

Rounds 451-452 measured whether an authored semantic guide changes execution accuracy on a BIRD
dev slice, in two placements; it did not. Round 453 turns the question around and asks what the
authored models actually describe. The rubric is the column-difficulty taxonomy of **COLSQL**
(Wretblad et al., arXiv:2408.04691): self-evident, context-aided, ambiguity-prone and
domain-dependent, where the tier measures how much information the database itself offers to
describe a column. The COLSQL repository states no licence, so no file of it is read or
redistributed: the taxonomy is cited and the rubric is defined from scratch in
`eval/semantic-rubric.ts`. No model call and no SQL are involved.

**The structural proxy decides three of the four tiers.** From schema metadata alone:

- `ambiguity-prone` - the name looks like a code or abbreviation: a capped identifier word
  (`cardKingdomId`, `player_api_id`, `uuid`, `code`), any digit token (`q1`, `v4`), or a short
  token that is not a plain word (`gk`, `mcm`; `PLAIN_SHORT_WORDS` is the rubric's published list
  of plain short words). A `is X` / `has X` flag drops the flag word first; a column named only
  `is` has no readable content and lands here too.
- `context-aided` - the name repeats in more than one table (a homonym needing the table to
  disambiguate), is an endpoint of a relationship, or is a multi-word compound (`manaCost`,
  `releaseDate`, `edhrecRank`).
- `self-evident` - a single plain word, unique in the schema and not identifier-shaped
  (`rarity`, `format`, `hasFoil`).
- `domain-dependent` is **not assigned**: whether a column needs knowledge outside the database
  cannot be decided from schema metadata, and the slice's three databases are domain databases
  (a card game, a football archive, a racing archive). The report carries that sentence as
  `omittedTier` rather than guessing a fourth label.

**Coverage mirrors the inline arm's anchoring.** `definitionAnchors` anchors each authored
definition exactly where `inlineSchemaText` puts it: a column dimension to its column, a derived
dimension to the columns of its expression, a simple or expression metric to its column(s) and
filter predicates, a conversion to its numerator and denominator predicates, and a segment to its
predicate columns with unqualified names resolved to every table that owns the name. Metrics over
other metrics add no column of their own. Each column is then `covered` (at least one definition),
`elaborated` (one anchored definition name adds a token beyond the column and table names, after
a trailing plural `s` is stemmed) and `noted` (the corpus's `database_description` CSV describes
it).

**Instrument.** `pnpm bench:semantic-rubric -- --artifact <semantic-bird.json> ...` reads the
cached dev split (schema and description CSVs) plus any number of `semantic-bird` artifacts and
writes `eval/out/semantic-rubric.json`. `semantic-rubric.yml` runs it with zero model calls: it
restores the dev cache, downloads the artifacts of the two runs it is given (defaults: the two
round-452 runs), audits them and uploads the report. Offline: `test/eval-semantic-rubric.test.ts`
21 tests; `eval/semantic-rubric.ts` coverage 99.31 statements / 99.4 branches / 100 functions /
99.31 lines (the module-entry guard is the only uncovered branch).

**Reading (`ec15509`, `semantic-rubric.yml` run `52672568426`, ¥0).** The frozen slice is 408
columns across the three databases: 76 self-evident, 128 context-aided, 204 ambiguity-prone. The
corpus's own descriptions (`database_description`) cover 305 of 408 columns: 75/76 self-evident,
128/128 context-aided and 102/204 ambiguity-prone - the hardest half of the schema is the half
the notes do not describe.

| model | covered | rate | self-evident | context-aided | ambiguity-prone | elaborated / restated | cost |
|---|---:|---:|---:|---:|---:|---|---:|
| `deepseek-chat` | 70/408 | 17.2% | 18/76 23.7% | 46/128 35.9% | 6/204 2.9% | 34 / 36 | ¥0 |
| `deepseek-reasoner` | 63/408 | 15.4% | 18/76 23.7% | 40/128 31.2% | 5/204 2.5% | 32 / 31 | ¥0 |

By database (covered/total): chat `card_games` 24/115 (20.9%), `european_football_2` 21/199
(10.6%), `formula_1` 25/94 (26.6%); reasoner 20/115 (17.4%), 22/199 (11.1%), 21/94 (22.3%).

The reading explains the null execution results without a new paid run: an authored model from
this base model represents about one column in six, and the tier where the database provides no
description - ambiguity-prone, half the schema - is the tier it almost never touches (2.5-2.9%).
Where the corpus notes already cover the column (98.7% self-evident, 100% context-aided) the
definitions add little: roughly half of covered columns (36 of 70 chat, 31 of 63 reasoner) are
restated from the identifier and the table name alone. A guide built from the same schema by the
same base model therefore repeats what the solver already reads, and leaves undescribed the columns
whose meaning it lacks. That is a descriptive statement about coverage, not a claim that covering
more columns would lift execution - round 451/452 could not show that, and this audit does not
attempt to.
