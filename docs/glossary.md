# Glossary

**Abort signal** — A standard `AbortSignal` passed to a call so the caller can
cancel it. The runner also races the call against its own timeout, so a driver
that ignores the signal cannot hang the process.

**Additivity** — Whether a metric can be summed across a dimension without
double counting. `sum(x)` is additive, `avg(x)` and `count(distinct x)` are not.
Recorded explicitly in a semantic model; inferred only as a warning.

**Aggregate** — The function applied to a measure before it is charted
(`sum`, `mean`, `count`, `min`, `max`, `median`). Stored in the `ChartIR` so the
chart does not have to guess.

**Alt text** — The textual alternative for a chart. Required by lint before
rendering: a chart without it cannot be cited, searched or read aloud.

**Canonical value** — The runtime-independent form of a database value
(`bigint` → number or exact string, `DECIMAL` → exact string, `DATE` →
`YYYY-MM-DD`). Row hashes are computed on canonical values.

**Candidate** — A chart type that is structurally valid for a result set, with a
score and a reason. Enumeration proposes; linting and the caller decide.

**ChartIR** — The contract document describing a chart: mark, encoding, data,
title, alt text, theme, size. Versioned (`3.0`), validated with zod, published as
JSON Schema.

**Consumer** — Code that imports a package. Consumers must use symbol imports,
not `import * as`, to keep tree-shaking effective.

**Database examples (online synthetic examples)** — Question-SQL pairs *written by
the model for the database in front of it*, once per database and cached, then
carried in the prompt as worked examples. Distinct from retrieved examples, which
come from a corpus of other databases: a generated pair names values and joins
this schema actually has. `macsql-bird-os` is the one template that carries them.

**Procedure** — The *order of work* a prompt states before it asks for a statement:
decompose then answer, or plan (tables, operations, output columns) then answer.
A template prices a procedure; a rule added to a list prices a sentence. The
distinction matters because two prompts can have the same skeleton and differ by
more than any rule the skeleton can carry.

**Contract code** — A stable `NL2C_E_*` error code. Consumers branch on codes,
never on message text.

**Control (positive/negative)** — A predictor with a known score, used to prove a
benchmark can discriminate. Oracle = 100%, empty = 0%. A run with a broken
control is invalid.

**Core** — The package that executes SQL, guards statements, normalizes values
and negotiates routing. It contains no model calls and no `node:*` imports.

**Dialect** — The SQL flavour of an engine (`duckdb`, `postgres`, `sqlite`).
Carried on the engine and in span attributes.

**Dialect repair** — A rewrite that spells a statement the way a benchmark's own
parser reads it, applied *only* after that parser refused it (`<>` → `!=`,
`INNER JOIN` → `JOIN`, dropping an alias that repeats its table, dropping a
numeric cast over a bare column). It is not a cleaner: a statement the parser
accepted is never touched, so a repaired reading cannot be lower than the
reading it came from. On Spider's dev split the four repairs turn 37 of 45
refusals readable and 22 of them right — 59.77% → 61.90% at no model cost. A
rewrite that changes what the query selects is refused rather than applied:
`AND (a OR b)` parses once its parentheses are stripped and still answers the
wrong question, so it buys nothing for a meaning it changed.

**Engine** — The adapter that actually runs SQL. `core` defines the interface;
`node` implements it for native DuckDB. An engine is the only component that
touches a database.

**Decomposition** — A shape of generation in which the model writes the
sub-questions as working statements (`STEP 1: …`) and then composes them into
the answer, all in one reply and one call. Opt-in (`decompose`), and unlike a
*plan* it is not carried in from an earlier call: the benchmark measured a plan
carried in at −7.2pp, because it anchored the statement it was meant to prepare.
The answer is read from the last block, and `decomposedSteps` reports how many
steps the model actually wrote, so an ignored instruction is visible.

**Decoration tolerance** — What a reader accepts around a label without changing what it
infers from the reply. `**2**`, `2.`, `Option 2` and `Choice: 2.` all read as the second
candidate; `The answer is 2 because…` still reads as no answer at all. The tolerance exists
because a model nobody benchmarked decorates a label it was told to write, and requiring the
literal characters would have made "the reply could not be read" and "the reply was wrong"
the same number in a score.

**Format profile** — The four dimensions of a reply's *shape* — fenced, a bare choice, step
lines, named omissions — aggregated over a sample into `always` / `sometimes` / `never` per
dimension. Read by `replyShape`/`formatProfile` and carried per arm as `format` in every
artifact. It is the only instrument here that reads a reply before any result exists, so it
is the only one that can predict a collapse on an uncalibrated model instead of reporting it
as a lower score. Three replies are needed before any verdict, and a dimension must hold in
nine of ten to be called `always`.

**Empty-result turn** — One extra model call, made only when a statement the
engine accepted returned no rows. Separate from *repair*, which answers a
statement the engine refused: the two failures have different causes and
different costs. It is opt-in (`emptyRetry` plus an `execute` hook that returns a
row count), it never fires twice, and it reports `{ fired, recovered }` so the
call can be divided by what it bought. On BIRD the signal is exact rather than a
heuristic — no question in either split has an empty gold result — which is why
this turn is allowed while the row-and-column shape guard was rejected.

**Execution accuracy** — Benchmark metric: the predicted SQL's result set equals
the gold SQL's result set. Compared both exactly (row order matters) and
unordered. Both are reported; neither is "the" accuracy.

**Guard** — The lexical statement filter. Accepts `select`/`with`/`values`/
`explain`/`describe`/`summarize`, rejects banned keywords, file-reading
functions, multiple statements and `AT (VERSION)`. Rejects when unsure.

**Golden case** — A recorded expectation for a query: columns, row count and a
row-set hash. Used as a warehouse contract test.

**Lint rule** — One of twelve readability and correctness checks on a chart.
`error` blocks rendering; `warn` records a problem.

**Mark** — The chart type in a `ChartIR` (`bar`, `line`, `pie`, …). Closed list
of 22 ECharts series types at contract version 3.0.

**McNemar test** — A paired test for two classifiers on the same cases. Used for
ablations; with small samples the exact p-value is reported and the result is
called underpowered rather than significant.

**Partial coverage** — A paired criterion that credits an arm for each gold field it
grounded, instead of demanding it ground every field. BIRD gold SQL names SELECT and
JOIN columns that value retrieval never owns, so a full-coverage ruler forces both arms
to fail and returns a vacuous `p = 1`. The partial-coverage instrument pairs independent
arms at the **question** level (field-level pairing would be pseudoreplication) and
reports the minimum detectable effect beside p.

**MDE (minimum detectable effect)** — The smallest paired difference a design could
detect at the quoted power, reported beside every p. A non-significant result from an
underpowered design means "not resolved", not "no difference"; with zero discordant
pairs the interval uses the rule of three rather than claiming zero width.

**MCP** — Model Context Protocol. The `mcp` package exposes `run_sql` and
`engine_info` over newline-delimited JSON-RPC.

**Fold** — The aggregation a chart applies to its value channel, and the rows it writes: `count`
(how many rows a group holds), `sum` (their total) or `mean` (the total over how many of them are
numbers). `toChartIR` folds only when the question asks in its own words — `number of`, `how many`,
`count`, `distribution`, `proportion`, `share`, `frequency`, `percentage`, `total`, `sum`, `average`,
`mean`, and the Chinese equivalents — so a result set the caller's query already grouped is drawn
exactly as it arrived. The fold is written twice and the two cannot disagree: the encoding carries
`aggregate`, and the data carries one row per group. A count is of rows, and the one column it will not
count over is a column that already counts (`number_cities`, `num_of_shops`, `total_sales`), because
that column *is* the answer. A scatter, a boxplot and a candlestick never fold: their channels carry
coordinates and five-number summaries rather than a value a fold can summarise.

**Axis** — The category a cartesian mark runs along (its `x`): the column the question names **when it
names exactly one**, and the table's first category otherwise. The quantifier is the rule. Four rules
that moved the axis on any name match were priced and rejected (+38 / −45 for the named category, 57.9%
against 62.1% for the widest column of at most twelve values, +16 / −22 for the first non-unique
column, +28 / −1 for a refusal to draw a chart of ones) because a `GROUP BY` writes its key first and
the corpus drew its charts from those queries. The table's order still decides on 206 of the 261 dev
bar and line questions, where the sentence names no column or several; the rule applies to a bar and a
line only, because a heatmap's two lanes are one decision. A line keeps its ordered column as the axis
before it reads the sentence at all: the order to run along is not a column a question can trade away.
Measured on `bench:present:axes`: `x` 67.1% -> 72.4% on dev and 68.5% -> 75.1% on test (+23 / −1 and
+24 / −1). See **Series** for the channel that reads the *other* category.

**Series** — The second category a cartesian mark splits its rows by: one bar group or one line per
value of the column on the `series` channel. It is what a result set of `region, channel, revenue`
means, and drawing it without one puts two rows in the same bar — the collision the linter names. The
column is the one the question names (`namesColumn`, every word of the name, singularised), and
otherwise the table's next column — never the axis's own column, since a line whose axis and series
were one column would draw one line per label. Vega-Lite, which the corpus follows, spells this
channel `color`; this product keeps `color` for a heatmap's measure, so the two are one fact under two
names. A legend has its own cap (`maxSeries`, twenty) and it is not the pie's twelve.

**Structural suffix** — One of three words a column name ends in that say what the column *is* rather
than what it is about: `id`, `code`, `name`. A question spells the subject (`job_title`, `time_slot`)
and almost never the suffix, which is why `job_title_code` and `time_slot_id` were columns this product
could not name. The list is closed and was priced as a set on both splits: the three words read dev 325
/ test 323 groupings, `id` and `code` 322 / 321, adding `type` 322 / 320, and adding `type`,
`description`, `desc` and `category` 323 / 319 — the wider lists lose because those words are
substantive in a question. See **Mention**.

**Mention** — The second of the two questions the naming rule asks: does the sentence spell every word
of the column's name *after* a trailing structural suffix is set aside (`mentionsColumn`)? It is asked
only when **naming** (`namesColumn`, every word including the suffix) has answered no, and the order is
what makes it work: the tolerant question alone answers yes to `customer_id` and `customer_name` for a
question about the customer's name and lets the earlier column win (+27 / −15 on dev), while asking
exact first and tolerant second gains 26 and loses 1. It is not a partial match — every non-suffix
word is still required, so "the total payments by region" does not mention `payment_method_code` — and
it is not a dictionary: "nation" does not mention `country`.

**Pie cap** — The admission condition `maxSlices` (twelve) that decides whether a category may be
drawn as a pie at all. Past it the layer slices the widest column that fits instead, which on a table
with no second column means a bar: a pie of fifteen slices is not a chart this product draws, and the
cap is the contract rather than a preference. Its price is a receipt, not an argument: of nvBench 2.0's
165 dev arc golds, 45 are wider than twelve slices and the product answers 29 of them with a pie
through a *narrower* column, 12 with a bar and 4 with a boxplot; raising the cap to 18 buys +6 / −0 on
dev and +12 / −0 on test, all `bar`→`arc`, at the price of the unreadable pie (`bench:present:overflow`).
See **Narrowed pie**.

**Narrowed pie** — A capped question whose answer is still a pie, sliced by a column with fewer values
than the one the corpus drew. The mark matches and the content does not, which is why a mark reading
counts it as a success and why the grouping readings are reported beside the mark rather than after
it: 29 of the 45 capped dev questions are narrowed pies.

**Measure** — A quantitative field that is aggregated (revenue, quantity). In a
semantic model, a metric with an expression and a grain.

**Census (statement)** — The clause a wrong statement differs from the gold in *first*, over an
artifact's unpassed cases: the base tables, the `group by`, the aggregate calls, the window, the
select list, or the conditions (`bench:bird:census`). Three readings are reported because a case can
differ in several parts: a **union** (a case counted once per differing part), a **sole** count (the
cases where exactly one part differs — the population one mechanism can address alone), and a
**precedence partition** (`tables > grain > aggregate > window > projection > filter`) that gives
each case one bucket and sums to the population. Nothing is executed, so a **difference is not a
defect**: a join the engine eliminates lands in `tables` exactly like a loss. On the canonical dev
run the partition is 173 / 46 / 108 / 17 / 115 / 53 with 5 ties and 5 unmodelled out of 522.

**Choice (table)** — The table a wrong statement read *instead of* the one the gold reads, and how far
apart the two sit in the join graph the prompt itself is built from (`bench:bird:choice`). One
declared hop is a `neighbour`, one hop that only a shared column name implies is a `sibling`, two
declared hops is still a neighbour at distance two, and anything further is `distant`. The reading
also records where the displaced gold table sat in the card, before and after ordering the tables by
how many of the question's words each one can account for — the only prompt change that cannot move
the token bill. A case that displaced **no** gold table — it read every gold table and one more — is
`redundant`, not `distant`: a distance to an empty displaced set has no target. After that correction,
of 91 cases that read a table the gold does not, **32 are neighbours, 21 siblings, 0 distant and 38
redundant**; the displaced table's median position is **3 of 7**, and the reordering is a wash (27
promoted against 13 demoted at top-3), which is why presentation order was closed before a dispatch
was spent on it. A difference is not a defect: nothing here executes.

**Noise floor** — The measured spread of a corpus between two dispatches of the same arm, and the
only honest scale for a delta. Two runs of `macsql-prompt` over the same 1,532 dev questions changed
the verdict of **66** of them (4.31%), 37 one way and 29 the other, net 8 at exact McNemar p = 0.389 —
so one standard deviation of a paired net is `sqrt(66)/1,532 = 0.53pp` and an unpaired delta below
1.06pp is two draws of one arm. Every delta in this repository used to be quoted at the binomial
resolution of a single drawing (0.3pp), which is the noise of a corpus that does not vary; `NOISE_FLOORS`
in `eval/benchmarks.ts` is where the measured one lives, and the gate refuses a floor whose flips and
net cannot be a two-way split of the same cases. There are **two rows**, because a floor is a count on
a corpus and does not travel in points: Mini-Dev's 496 questions flip 24 of 496 (`macsql-prompt` and
`macsql-prompt#2`, two copies inside run `45971584162`), 4.84% and net +2 at p = 0.839, so its floor is
`2 × sqrt(24)/496 = 1.98pp`. A pair is either the same arm twice across two dispatches or two copies
inside one, and a row that claims both is refused.

**Reach** — Whether the card a question was sent printed the table its gold statement reads, and the
reason the word is not "recall". `bench:bird:reach` renders the card at one or more widths, reads the
tables and columns back out of the rendering rather than out of the schema, and counts the
(question, gold table) pairs the card did not print. On BIRD dev at the width every reading in this
file was taken at, **75 of 75 tables and 798 of 798 columns arrived and no pair was hidden** — so the
relation bucket of the failure census is a decision the model made with the table in front of it, not
a retrieval defect. At the builders' own default of 40 column lines the same measurement hides 22 of
the 75 tables and 695 pairs over 587 of the 1,532 questions, which is what the shipped prompt did
until `SqlRecipe.schemaLines` existed. A hidden table is not by itself a wrong answer (a statement can
answer through another relation and nothing here executes), and a visible table is not automatically
used.

**Normalization (question)** — Mapping synonyms and punctuation before matching
(`sales` → `revenue`, `per` → `by`). Its effect is measured, not assumed.

**PLT1–PLT7** — The seven platform-boundary assertions (no `node:` builtins, no
drivers, no type leaks, dependency direction, no orchestration in bindings,
symbol-based identity, no `ai` in `core`).

**Provenance** — Who wrote the SQL: `sql` (a human) or `nl` (a model). Attached
to every result for audit.

**Recall@k** — Benchmark metric for schema linking: the share of cases where
every expected column appears in the top *k*. The pipeline uses k = 3.

**Reciprocal Rank Fusion (RRF)** — Combining several ranked lists by summing
`1 / (60 + rank)`. Used to fuse the name, alias and value recallers.

**Reading ledger** — `eval/baseline/readings.json`: the discordant counts of every
declared arm pair in every run, and nothing else. The tables in
[benchmarks.md](benchmarks.md) are generated from it, so a cell and the pooled line under
it cannot disagree; a hand-typed number would be a second source of truth, which is what
drifted four times before the ledger existed. Every run also names the split it was read
on, and a table whose runs disagree about that is refused: a pool is only ever within one
population.

**Ladder** — The label a pair carries at every prefix of a view's readings, printed under the
generated table. It exists so that "the label settles and stays" is a derived fact rather than a
hand-typed table: the gate fails if any label leaves and returns. A pair's evidence accumulates,
so its label should move in one direction as readings arrive.

**Random effects (DerSimonian–Laird)** — The pool used when the readings of one pair
disagree by more than their own sampling error. The estimate is unchanged; τ² is the
between-reading variance estimated from the excess of Cochran's Q over its degrees of
freedom, and it widens the interval to include the disagreement. τ² is exactly zero unless
the heterogeneity test rejects, so the interval is widened exactly when the label says the
readings are not one number — `heterogeneous` or `sign-flip`.

**Verdict (pair)** — What a pooled pair's readings support, printed with the split it was
measured on because the same pair can read `established` on 496 questions and `none` on
1,532. `none`: the pool includes zero and no single reading cleared its own test.
`one-run-only`: a direction resting on one reading, or on a reading the pool did not keep.
`sign-flip`: readings that cleared their own tests in opposite directions — a reversal, not
a mere disagreement in sign. `heterogeneous`: the readings disagree about the size. Both of
the last two widen the interval. `established`: the pool clears zero and no reading cleared
its own test the other way.

**Refusal** — A 4xx the endpoint will repeat: a model name it does not serve, a key it
rejects, a field it will not accept. `NL2C_E_LLM_REJECTED`, as opposed to
`NL2C_E_LLM_UNAVAILABLE` for the failures worth retrying (network, 408, 429, 5xx). The two
were one code until a reasoning model's `temperature: 0` came back as 400 and read as "the
endpoint is unreachable". Carries the endpoint's own sentence in `details.detail`.

**Refused statement** — A case where the engine returned no rows at all, which is a
different failure from a statement that ran and answered wrongly. `bench:bird:refusals`
splits BIRD's refusals by the engine's own sentence and, for a name it could not
resolve, by where the name lives: `name-misqualified` (a table the statement reads
owns it, under another alias — re-qualifiable), `name-not-joined` (a table it does
not read owns it — a missing join, which no rewrite may add) and `name-nowhere`.
On the shipped arm's dev split the 28 refusals are 17, 4 and 0, and the two rules
reach three statements — **+0.20pp**, against +2.13pp for the same exercise on
Spider, because BIRD's judge executes and Spider's parses. **The worth of a
dialect repair is the judge's sensitivity to spelling.**

**Dropped candidate** — A candidate a case generated and lost before the judge saw it, kept
on the case as `dropped` with its `stage` (`llm` / `engine` / `unparsed`), the harness
`code`, the engine's `message` verbatim, the `sql` verbatim and the `source` that wrote it.
The statement is what a later turn would rewrite and the sentence is what the class is
decided by, so neither may be summarised. Distinct from **Refused statement**, which is a
whole case the engine would not run: a dropped candidate is a hole in a pool that still
answered, and on a voting arm it is the *only* place a refusal can appear.
`candidateRecord: 'kept'` at the top of the artifact is what separates "no candidate was
dropped" from "this artifact never looked".

**Shipped edit** — A rewrite the pipeline applies to a statement *after* the model has written
it, named in `SHIPPED_EDITS` (`packages/ai/src/edits.ts`) with its rule name, what it needs before it
can fire (`nothing`, `dialect`, `data`) and the reading that put it there. Three ship: the grounding
edit (`ground-shipped`, needs a column reader), the cap strip (`drop-unordered-limit`, needs nothing)
and the null-order guard (`null-order`, needs the caller's dialect). The list is the product's side of
a two-sided claim; the pricer's side is the rule table in `eval/bird/rewrite.ts`, where each row
carries an **adoption** verdict. `ledgerProblems` fails a run when the two disagree in either
direction — an edit the product applies and nothing priced is silent by construction, which is why the
check exists. Contrast **Recipe**, which names the *prompt*; the two files close the same seam one
step apart.

**Adoption verdict** — What a priced rule decided, as distinct from what it measured: `product` (the
pipeline applies it, and the ledger must list it), `refused` (priced, not adopted, with the reason —
the reason is required), `instrument` (not a candidate; it prices an implementation or a gate so
another row can be read). A ceiling carries `oracle` instead and can neither ship nor be refused. A
rule with no verdict is `unstated` and the report refuses it: before this field existed, "adopted" was
derived from `net > 0`, so a rule that won more than it lost counted into the union of what a pipeline
would recover — `drop-count-distinct` was that rule for two rounds, at 21 cases against the
pipeline's 11 on Mini-Dev.

**Replay provider** — A first-class LLM provider that returns recorded responses
by matching the prompt. Used in CI so the real pipeline runs deterministically.

**Runner** — The object that wraps an engine: guard, limit, timeout, normalize,
provenance, spans. Created with `createRunner({ engine })`.

**Schema card** — The compact textual schema given to a model: one line per
table, column names and types. No sample values unless explicitly added.

**Schema linking** — Selecting the tables and columns relevant to a question
before prompting. Three lexical recallers: name, alias, sample value. A fourth, opt-in path
injects externally recalled columns (e.g. the zero-LLM vector recaller) as `extraLinked`;
the lists are unioned by `table.column` with `mergeLinkedColumns`, never scored by summation.

**Recall-to-prompt seam** — The opt-in `extraLinked` input of `buildAskMessages` that lets a
harness recaller feed the same **Likely columns** hint the shipped arm renders. Absent or empty,
the prompt is byte-identical to the lexical-only one; `linking: false` still disables the hint.
It closes the experiment/product split so a measured recall combination can be priced on the
product prompt in an execution ablation, without changing any published number.

**Hint coverage (seam ceiling)** — Of the columns a gold SQL reads, the share that an arm's
**Likely columns** hint names. Unlike *prompt coverage*, which reads 100% on BIRD because the
schema card already shows every column, hint coverage measures the ranking signal the seam
actually changes. `bench:bird:recall-seam` computes it for the lexical and union arms with a
zero-LLM provider and a paired McNemar test; it is a free ceiling on whether an execution
dispatch is worth buying, not an accuracy claim.

**Span** — The legacy one-event-per-execution record delivered to `RunnerConfig.onSpan`.
A throwing hook cannot fail the query. For nested stage start/end events, LLM calls,
transport attempts and failure callbacks see `ObservabilityOptions` and the event entries
below.

**Observability event** — One member of the `ObservabilityEvent` union exported from
`spec`: a `StageEvent` (phase `start`/`end` for one of the 15 `EXECUTION_STAGES`), an
`LlmCallEvent` (one logical provider call with purpose, chars/images and reported usage)
or a `TransportEvent` (one HTTP attempt with `attempt`, `maxAttempts`, `retrying` and
`terminal`). Every event carries `traceId`, `spanId`, timing and scalar `attrs`; handlers
that throw are isolated.

**Stage event** — A `StageEvent` reports one stage starting and ending while a request
runs. Nested stages carry `parentSpanId` (for example a retried `execute` beneath its
`retry` span). A failed end carries `failureClass`, optional `errorCode` and a `terminal`
flag; `phase: 'end'` defaults `status` to `ok` when no result is supplied.

**LLM call event** — An `LlmCallEvent` emitted for one logical provider call beneath its
owning stage: `provider`, `model`, `purpose`, `chars`, `images`, optional reported `usage`
and `finishReason`, optional `errorCode` and `attempt`. Absent `usage` is an unmeasured
call, counted as `llm.unbilled`, never zero tokens.

**Transport event** — A `TransportEvent` emitted by `createHttpProvider` for each HTTP
attempt: `attempt`, `maxAttempts`, `httpStatus`, `errorCode`, `retrying` and `terminal`,
plus `attrs['nl2charts.transport.timedOut']` when the per-attempt deadline cut it. The
provider has no pipeline span, so transport events carry their own `traceId`.

**Failure event** — A `FailureEvent` derived from every error-ending `StageEvent` and
delivered to `onFailure`, carrying `stage`, `failureClass` (one of the 10 closed
`FAILURE_CLASSES`), optional `errorCode`, `attempt`, `durationMs` and `terminal`.
`terminal: false` marks an attempt a bounded repair/retry recovered from; `terminal: true`
marks the failure that ended the operation.

**Metrics collector** — `createMetricsCollector()` from `spec`: a passive folder of the
`ObservabilityEvent` stream. `onEvent` updates counters, `snapshot()` returns a fresh copy
(`events`, `traces`, per-stage counters/durations, LLM calls/tokens by purpose, transport
attempts/retries/statuses, failures by class/code/stage), and `reset()` starts a new
window.

**Truncated** — True when the engine returned more rows than the cap. Detected by
fetching `limit + 1` rows, not by a second count query.

**Turn temperature** — The sampling temperature one call is sent at, resolved once by
`turnTemperature`. `undefined` sends zero — the value every published reading was taken at —
and `null` sends no field at all, for an endpoint that refuses to be told. The distinction is
the whole function: `??` anywhere on that path collapses `null` into zero and the endpoint
that refused the field goes on refusing it.

**Value profiler** — The recaller that matches sample values from a column
(`north` → `region`). Worth 28pp of recall@3 on the benchmark fixture.

**DataflowPlan** — The semantic graph the compiler builds before SQL exists:
read, aggregate, join, compute, window, project, sort, limit. It is what
`explainQuery()` returns and what the optimizer rewrites.

**Fan-out** — Row multiplication caused by joining a one-to-many table before
aggregating. A hand-written join inflates revenue 3.00x on the benchmark fixture;
aggregating at the metric grain first prevents it.

**Grain** — The column(s) that make a row unique for a measure (`order_id` for an
order-level amount). Declared per metric and used as the aggregation key before
joins.

**Inner join on a filtered dimension** — When a query filters a dimension table,
the compiler joins it with `INNER JOIN` instead of `LEFT JOIN`, so filtered-out
rows do not survive as a `NULL` group.

**Masked column** — A column the compiler may not read at all. Referencing it in a
metric, dimension or filter fails with `MASKED_COLUMN` rather than returning null.

**Ratio metric** — A metric compiled as `sum(numerator) / sum(denominator)`, never
`avg(numerator/denominator)`; the two differ whenever group sizes differ.

**Row-level security (RLS)** — A predicate attached to a table and injected into
every read of that table, including reads generated for joins. A contradictory
query filter yields zero rows rather than escaping it.

**SqlPlan** — The lowered, dialect-neutral form: one CTE per dataflow node. A new
SQL dialect is a renderer over this plan, not a new compiler.

**Execution accuracy** — Whether a predicted query's result set equals the gold
result: same column count, same column order, same values; aliases are ignored.

**Repeat / majority** — Every live case is asked several times (default three)
and scored by majority. `temperature: 0` alone is not deterministic; the
artifact reports how many cases disagreed with themselves.

**Saturation** — A benchmark on which every arm scores near 100%, so it cannot
measure a module's contribution. The 210-question synthetic set is saturated for
`deepseek-chat`; external sets are required for headroom.

**Self-flip** — A case whose outcome differs across repeated identical calls. A
non-zero flip count invalidates single-run ablation claims.

**BIRD Mini-Dev** — An external text-to-SQL benchmark: 500 questions over 11
SQLite databases, with evidence hints and gold SQL written by its authors. Used
here so accuracy is not a property of our own fixtures.

**Duplicate credit** — Cases the official BIRD judge passes because it compares
`set()` and therefore collapses duplicate rows. Reported next to the strict
multiset score so the gap is visible.

**Execution accuracy** — A predicted query is correct when its result set equals
the gold result set: same column count, same column order, same values; row order
and aliases do not matter.

**Gold runnability** — The share of dataset gold statements that execute on the
engine under test. A gold statement that fails is excluded and counted; treating
it as a model error would understate every arm equally and hide the real problem.

**Gold replay** — Executing every human query of a published corpus against its own
data, and counting the rows it returns, before any model is called. It is the
instrument's self-test: a gold that will not parse means the corpus normaliser is
wrong, and a gold that returns nothing means the graph or the namespace is wrong.
`eval/text2sparql/run.ts` prints the three numbers (rows, empty, failed) and keeps
each failure with the parser's own sentence, because a gold fault and a model
mistake are indistinguishable once both are called "wrong".

**Reference row** — A published system's answers, re-scored with this repository's
own comparison, printed beside a board so the comparison can be checked against
the score its authors published. Spider4SPARQL ships the zero-shot GPT-3.5
predictions and the paper reports 8% execution accuracy; reproducing that number
is what makes a later row comparable, and failing to reproduce it means the
finding is the comparison rather than the model.

**Escaped local name** — A character written `\#`, `\/`, `\~` inside a SPARQL
prefixed name. It is `PN_LOCAL_ESC`: the escape exists because those characters
would otherwise end the name, and a bare `#` inside a prefixed name starts a
comment. Deleting the backslash — the obvious "repair" of a file exported from a
CSV — turns `:singer\#name` into the class `:singer` followed by a comment, which
is a different query and a parse error in the same step.

**Statement budget** — How long one statement may run before the harness stops it and counts the
pair `unread` rather than `wrong`. A published corpus is not ours to bound, and one of
Spider4SPARQL's questions cannot be answered in minutes: its gold query correlates a subquery to the
outer solution with `FILTER (?a in (?b))` inside `NOT EXISTS`, so the engine re-plans the inner join
once per outer row. `eval/text2sparql/isolate.ts` runs each graph in a worker thread — the only
place a synchronous WASM query can be stopped — and replaces it after a stop, which costs 150 ms
against a budget of seconds.

**Evidence (BIRD)** — A dataset-provided sentence that defines the business terms
a question uses, for example how a ratio is computed. An arm either includes it
or does not; that is the ablation.

**Structural semantics** — Grain, keys, join direction and column roles inferred
from names, declared types and foreign keys, with no human-written dictionary.
Rendered by `renderDefinitions()` and passed to the prompt as `definitions`. It
states what the schema licenses, not what a business owner meant.

**Base fingerprint** — A digest over the answers a base model gives to a fixed
probe set, asked twice at temperature zero. Its job is not to name the model but
to notice that the same name is now being served by different weights, which
neither `model` (what was asked for) nor `servedModels` (the name the endpoint
answered with) can see. Two draws are what separate a fingerprint from a sample:
if they disagree the endpoint is sampling an identical request, and the reading
says `stable: false` instead of pretending to be a fingerprint. Recorded per run
as `baseFingerprint`, pinned per split in `eval/baseline/bird.json`, checked by
`gate:bird`.

**Probe set** — The handful of fixed questions a base fingerprint is taken over,
and the digest of those questions themselves. It is hashed because editing a
question changes the model's digest for a reason that is not the model: a pin
taken over other questions is not a pin, so a run whose probe set moved fails the
gate and the pin has to move in the same commit.

**Coordinate (of an experiment)** — A fact that must be equal for a difference
between two runs to be about the thing they changed: split, corpus digest, model
asked for, model served, base fingerprint, harness settings, second model.
`bench:bird:compare` prints one line per coordinate and refuses to call two runs
the same experiment while any of them differs *or is not recorded* — the two are
different sentences, because "it changed" is a fact and "nobody looked" is not.

**Discordance (paired)** — The share of cases where exactly one of two arms is
right. Only those cases carry information about a paired difference, whose
standard error is `sqrt(π/n)`. A pair that agrees on every case has a plug-in
discordance of zero, which would claim the harness is exact; the report answers
`3/n` instead (the rule of three), because zero events do not bound a difference
at zero.

**Resolution (of a delta)** — The smallest difference a comparison could have
detected: `(1.96 + 0.8416)` standard errors at 80% power, computed from the
observed discordance. It is a property of the design rather than of the result,
so it is printed beside every p-value — a p-value answers whether a difference is
zero, never whether the run was able to see it. `casesForClaim` is the inverse
question: how many cases a given delta would need.

**Pre-registered margin** — The difference a caller says counts, stated before the
reading. It is not the same number as the Resolution and must not be finer than it:
a margin of 2.30pp applied to a 600-question sample resolves nothing at that width,
so the verdict names the binding number instead of taking the smaller one. The
margin is chosen; the resolution is measured.

**Dissenting candidate** — The one slot whose result differs from the others on a
question. A pool of draws from one prompt produces dissent that is nearly free of
information (the statements differ by wording), while a pool with a different model
in one slot produces dissent that is worth a ceiling: on `select-cross` the correct
answer was a lone dissenter on 20 of the 22 questions the second model added. A
three-way vote cannot take those questions, which is why conversion — not ceiling —
is the factor that decides a cross-model pool.

**Candidate independence** — Whether the prompts an arm declares are actually
distinct for a question. An arm that names three prompts and sends two identical
ones is not the arm its label says it is; the artifact counts those questions
(`mixedCandidatePrompts.degenerateIds`), and `pnpm bench:bird:strata` splits a
comparison on them, because a pooled delta across arms with different
independence mixes two comparisons in an unknown proportion.

**Selection loss** — The ceiling minus what the arm returned: the cases where some
candidate answered the question and the arm did not come back with it. It is the
whole room a better selector has, and it is bounded by the candidate set — an arm
that loses nothing cannot be improved by choosing better, and an arm that loses a
lot cannot be improved by generating more.

**Result-set key** — The canonical form of a result set: its column width plus the
order-free, duplicate-free set of its rows, so that two results share a key exactly
when the benchmark's judge calls them a match. `modal` counts keys, which means
agreement is a property of what the statements returned rather than of how they
were written — two different statements that produced one table are one opinion.
`resultKey` in the devkit is the authority; the library carries a mirror because a
production package may not depend on the devkit, and a test holds the mirror to
the authority over every value type a SQLite result can carry.

**Candidate record** — Per case, the candidate set with the judge's verdict on each
member, and which member the arm returned (`cases[].candidates`,
`cases[].winnerSource`). Without it a loss has a size but no address: "the selector
rejected the second model's statement" and "it took a different wrong statement
while a right one sat beside it" are the same two numbers.

**Selector judge** — The model asked which of an arm's candidates answers the
question. It never sees a label, so any preference it has for statements one model
wrote has to travel through *style* — which is why the same candidate set scores
25.6% on the second model's own statement under one judge and 68.2% under the
model that wrote it, and why canonicalising the candidate text is a lever rather
than a cosmetic change.

**Self-preference (of a judge)** — A judge's tendency to prefer text that resembles
its own generations. It is measured here rather than assumed: the same three
candidates, the same prompt, only the judge's identity changed, and that
candidate's conversion moved by 42.6pp. It is also *expensive*: the second model's
bias takes its own statement over two candidates that agree and are both right on
128 cases, where the first model's bias does so on 23. Closing the style channel
then showed that the bias is smaller than it looked: with the text normalised, the
weak judge's conversion of its own statement moved 65.0% → 67.4% while its
conversion of *another* source's statement moved 50.0% → 72.4%. What canonical text
fixed was comprehension, not allegiance.

**Position bias** — A judge's tendency to prefer the candidate it reads first,
independent of who wrote it. It was a confound before it was a finding:
`CROSS_SOURCES` always puts the second model's candidate first, so authorship and
position were perfectly correlated in every cross experiment and "it prefers its
own writing" and "it prefers candidate 1" predicted exactly the same number.
`select-cross-shuffled` separated them — the same three candidates permuted by
question id (`shuffleByCase`, FNV-1a over `id#slot`, then Fisher–Yates), one lever
from `select-cross`, zero extra calls — and run `40865112253` answered it: on the
1,129 cases carrying all three candidates, every source's selection rate collapses
with its slot (79.8% → 33.8% → 5.1% for `metadata+evidence`) while **each source's
own correctness does not move at all**. The judge reads the slot, not the author.

What it does *not* do is change the score. The same run's paired comparison is
−0.65pp at p = 0.19, because the candidates are redundant: only 3.7–4.6% of cases
have exactly one correct statement. Position is a lever on the selector and not on
accuracy, and the number that says so in advance is the *only-correct share*.

**Only-correct share** — The fraction of cases where exactly one candidate is
right. It is the ceiling on what any selector-side lever can win: if three quarters
of the questions have more than one correct statement, then choosing differently
changes almost nothing. Worth computing before proposing a change to candidate
order, prompt layout, or the judge, because it bounds the prize. In run
`40865112253` it was 3.7–4.6% per source, against 63.9–70.5% for "at least one
candidate correct" — which is why a 25pp shift in selection produced a 0.65pp shift
in accuracy.

**Slot stratum** — The set of cases in which the tracked candidate occupied one
particular index of the selector's list. A shuffled run produces two or three of
them, four hundred to a thousand cases each, and the point of stratifying is that
the *same* candidate's conversion rate can then be read at each position. The
reading is not a percentage: each stratum carries a Wilson interval and the two
extreme strata carry a Newcombe interval for their difference, and the verdict is
one of `separated` (the interval excludes zero), `overlapping` (this run does not
separate the slot from the author), or `single-slot` (the artifact cannot answer
the question, because an arm that never moves the statement gives one number for
both readings). The third case is why the comparison is a union type with no
`spreadPp` field rather than a struct of optionals: a `spreadPp: 0` would let "no
comparison was made" wear the clothes of "a zero was measured".

**Wilson interval** — The score interval for a binomial proportion, used instead
of `p ± 1.96·√(p(1−p)/n)` wherever a rate in this repository is quoted per stratum.
The reason is specific rather than stylistic: the strata are exactly where the
textbook (Wald) interval fails. A slot whose candidate was taken on all of its
cases, or on none, has an estimated variance of zero, so Wald reports a zero-width
interval and turns a small sample into a certainty. Wilson keeps a width there.
`Newcombe` is the matching construction for the *difference* of two proportions,
built from the two Wilson intervals rather than from the two point estimates.

**Candidate failure** — A candidate that never reached the selector's shortlist, counted by
mechanism instead of merged: `llm` (the endpoint did not answer), `engine` (the statement
was written and the database refused to run it), `unparsed` (the reply carried no usable
statement). Each arm also reports `candidateSurvival` per source, because *how many* were
lost and *whose* were lost are different findings — a second endpoint that refused its
candidate is a vendor problem, a prompt of ours that never parsed is ours. Only `llm` fails
a run: it measures the key. The other two measure the model, and an arm whose whole set was
refused is a 0% reading that the artifact has to be able to carry.

**Canonical candidate text** — The one form a statement takes before a selector
reads it: keyword and function names upper case, identifiers lower case, one space
between tokens, comments gone, `!=` written `<>`, a trailing semicolon dropped
(`eval/bird/canonical.ts`). It exists to close the only channel a judge can use to
recognise an author, and it is a *display* transformation: the winner is taken by
index from the untouched set, so what executes is still the statement the model
wrote. It is not a normal form for SQL — aliases are not renamed and literals are
copied byte for byte, because both would change answers.

**Load-bearing separator** — A space that is part of the statement rather than of
its layout, and that a canonicaliser therefore copies instead of normalising:
`x'41'` is a blob literal and `x '41'` is a name beside a string, `?1`/`:name`/
`@name`/`$name` are one bound parameter. It is the reason whitespace normalisation
is enumerated per token pair (`glued`) rather than applied everywhere.

**Visual baseline** — A committed fingerprint per series type: the element
skeleton and the count of drawn shapes, not the coordinates. It fails when a chart
stops drawing or changes shape and stays quiet when a label moves, because a
baseline that fails on float noise is one people regenerate without reading.

**Trace** — The ordered events of one query, sealed by hashing each event with the
previous one's hash. Replay re-derives the timeline without reading a clock, so a
trace that verifies is quotable and a trace that was edited says where.

**Semantic tool** — An MCP tool that takes a semantic model and a metric query
instead of SQL. It exists because `run_sql` moves the definition of a metric into
the caller's head, which is exactly where it gets forgotten.

**Mark contract** — What a chart type needs before it can be drawn: which
encoding channels it reads, how many numbers one row supplies, and whether it
needs geometry or a render function that a result set cannot contain.
`describeMark()` answers; `compileToECharts()` refuses rather than guesses.

**Connector** — The set of promises the library makes about an engine before a
query reaches it: quoting, row cap, whether `ATTACH` is available, and read-only.
Distinct from a driver, which needs a server; the promises are testable without
one.

**Portability census** — The share of a dataset's statements that also run on a
second engine, with the failure taxonomy. Not an accuracy number: it answers
"will this SQL run on my engine", which is the first question a deployment asks.

**Reference driver** — The engine implementation the benchmark's own judge uses
(Python `sqlite3` for BIRD). Benchmarks execute through it so the judge compares
tuples, including duplicate column names and duplicate rows.

**Strategy** — One of five fixed ways to run a question, priced in calls: `single-lean` (one call,
card without notes), `single-full` (one call, card with notes; the default), `repeat-3` (three
samples, decided by their result sets), `aimed-3` (three candidates from three angles, and the free
rule `shortest` chooses), `aimed-4` (the same three candidates, and the model chooses). A strategy
is a value, so it can be printed, pinned, diffed and rolled back. `aimed-3` and `aimed-4` differ by
one thing — who chooses — which is why they are the pair a selector reading is taken on.

**Free selector** — A rule that picks among candidates using only what the arm already computed:
`shortest` (fewest characters of SQL), `first` (the slot the prompt offered first), `modal` (the
result set most candidates agree on). It costs no call and cannot fail, since there is no reply to
parse. All three rank only the candidates that returned rows, and fall back to the whole set when
every candidate returned nothing — which is why a question whose answer really is empty still gets
an answer. The counterpart is the **paid selector**: a fourth call that shows the candidates to the
model and asks for an index.

**Cold start** — The cost of choosing a strategy from the first few questions a deployment sees
rather than from a benchmark. Measured as *regret*: what the best strategy would have earned on the
questions the calibration never saw, minus what the chosen one earned on them.

**Oracle, in a strategy comparison** — The accuracy of a router that picks the right strategy per
question. It is a ceiling, not a target: no single strategy can reach it, which is why the gap
between the oracle and the best fixed strategy is the size of the prize for routing rather than for
calibration.

**Leave-one-database-out** — A holdout that removes a whole database rather than a random slice of
questions. A random fold lets a rule recognise the corpus it was fitted on; leaving the database out
asks the question a deployment actually asks, which is whether a rule transfers to a schema it has
never seen.

**Router** — A rule that picks a strategy per question instead of once per deployment. In this engine
a router is only worth building if it picks **within one call**, because choosing a four-call
strategy is a purchase rather than a routing decision — and the measurement that would justify one
(`bench:bird:route`) says the disagreements it would have to read are a coin flip.

**Candidate pool** — Every statement an arm kept for one question, before the selector chose among
them. Its size and variety are the only things that can raise an arm's ceiling; the selector can
only decide how much of that ceiling is collected.

**Ceiling (of a pool)** — The share of questions on which at least one statement in the pool is
correct. An arm cannot score above its own ceiling, so the number is a bound rather than a result,
and `bench:bird:pool` prints it beside the score so the two are never read as one.

**Selection loss** — Ceiling minus score: the questions the pool answered and the selector did not
collect. On the dev split it is 4.69pp for three draws of one prompt and 1.50pp for three different
prompts, which is why the loss is read as a property of the pool's *variety* rather than of the
selector's prompt.

**Marginal candidate** — What one more generation call buys, measured as the questions it covers
that nothing already bought covers. A pool earns its call only if that number clears the split's
minimum detectable effect; on the dev split the best second pool buys 1.31pp against a 2.30pp line.

**Result fingerprint** — A sixteen-hex-character digest of `resultKey`, the canonical key of a
result set. Two candidates share a fingerprint exactly when the official judge calls their results a
match, because `judgeOfficial` compares two keys rather than re-deriving equality: a digest over a
second definition would make "the candidates agreed" a claim about the fingerprint's rule instead of
about the benchmark's.

**Selection rule** — A rule that picks one candidate out of the set the arm kept, priced without
running anything. `first` takes the earliest slot, `shortest` the fewest characters of SQL, `modal`
the result set the most candidates agree on; `model` is whatever the arm returned (the only one
that spends a call) and `oracle` any correct candidate, which is the ceiling rather than a rule.
`chooseCandidateByRule` runs the first three in a pipeline, `bench:bird:consensus` scores all five
from one artifact, and a test holds the two implementations to the same slot on the same rows.
All three free rules rank only the candidates that returned rows — see **Empty result**.

**Empty result** — A candidate whose statement ran and returned no rows. It is the only member of
a candidate set that can be ruled out without reading anything, because a result set with no rows
is equal to another empty result and to nothing else: for an empty candidate to be the answer, the
true answer would have to be empty, and no question in the dev artifacts has an empty answer.
**586 empty results across four arms and not one of them was right.** Excluding them lifts
`shortest` from 963 to 975 cases on 1,532 questions (63.64% against the selector's 62.79%) and from
384 to 391 on the 600-question strong artifact (65.17% against 62.00%, p = 0.0163) — the first
call-free rule that beats a paid selector by more than the split resolves. A candidate set where
every member is empty falls back to the whole set, so a question whose answer really is empty still
gets one. Do not confuse it with a **blank statement**, which is a text fact and is ranked last
rather than removed: nothing written and nothing returned are two different refusals.

**Value gap** — A literal a statement compares against a column, together with what that column
actually holds: the same value in another case (`case`), a longer value containing it (`partial`), or
nothing (`absent`). It is the repair target of the zero-row state, and the reason that state is worth
a call: **18 of the 19 dev questions whose whole candidate set returned nothing wrote a value the
database does not contain**, so the failure is a lookup and the fix is a lookup. Reading a gap costs
one query per literal and column and no model call — `probeValueGaps` is the reader. `partial` is
what the message to the model says, and it is deliberately wider than what an edit may act on: a
column that holds `Benalish Knight (Fellwar Stone)` is a useful thing to show a model and a dangerous
thing to substitute without one.

**Literal gap** — The same question asked for the budget rather than for a retry, and answered in
four kinds an edit can or cannot reach: `case`, `padding` (`40` against `0040`), `parenthetical`
(`High Schools` against `High Schools (Public)`), and `absent`. The difference from a **value gap**
is not the data but the licence: a `literal gap` may only name a replacement when the column holds
exactly one candidate, because its output is an edit rather than a hint. `bench:bird:literals`
produces it, and the reading it produced on the dev split is the reason the two are kept apart — of
seventy-six `filter-narrow` cases, sixteen carry a site an edit can explain, fourteen of those have
nothing but such sites, and **seven** are repaired. The other sixty-nine filter a column that has
never held the value, which is a schema-linking failure and not a spelling one.

**Grounded literal** — A literal whose case-only mismatch was settled by the lookup rather than by
the model: the column stores exactly one spelling that matches ignoring case, so the statement is
rewritten with that spelling and adopted if it returns rows. **No call is spent.** Two spellings, or
a second table that stores the literal as written, leave the substitution to the model, because a
guess dressed as a lookup is still a guess.

**Stored-value block** — The bracket a column carries on the schema card when an arm asks for one:
`name TEXT [pen|cup]`, the profiler's most frequent spellings for `samples: 'profile'`, or MAC-SQL's
six-value rule for `samples: 'example'`. It is the *unconditional* half of value grounding — the
`values` block is built from the literals the question names, this one is in front of the model
whether or not the question named anything — and it is the lever the `samples` family prices. On
Mini-Dev its cost is **+38.4% of the card** over every profiled column and **+1.4%** narrowed to the
columns the gold statement filters on, and it reaches 451 of 500 cases wide against 185 narrow. It
buys **+1.24pp** wide and **+0.72pp** narrow on the dev split, which is why the family closed and the
block is not a default.

**Unanimity** — The questions on which every candidate returned the same result, and therefore the
share of the corpus no selection rule can move: if the set agrees and is wrong, choosing cannot
help. It is the boundary between selection workmanship and generation work, and the column is
printed as *unmeasured* rather than zero on artifacts written before fingerprints existed.

**Agreement mark** — The one-based number of the earliest candidate that returned exactly the same
rows, attached to every later member of that group and to no other candidate. The relation is
`resultKey` equality, the judge's own, so a mark means the judge would call the two results a match.
Marks only point backwards, which makes them a partition: each group has one unmarked member and the
number of distinct results is the number of unmarked candidates plus those pointed at. The selector
is shown a mark as `same result as candidate 1` and is told, in one rule, that agreement is evidence
and not proof — the sentence the 2+1 pool turns on.

**Model capability** — What an endpoint does with a request, as a value: the family (`chat` or
`reasoning`), whether the sampling parameters are honoured, whether JSON mode is served, the cap on
the final answer in tokens, and whether the prompt may ask for reasoning before the answer. Derived
from the model name where the family is documented, and declarable through
`BIRD_SECOND_CAPABILITIES` (or the provider's own `capabilities` option) where it is not. A
capability is a protocol fact, never a quality claim: it says `deepseek-reasoner` discards
`temperature`, not that it answers better.

**Sampling omitted** — The parameters a request carried that the endpoint did not honour, counted
per call by the meter and per arm in the artifact (`samplingOmitted`). It exists because a
reasoning endpoint accepts `temperature` for compatibility and ignores it: the request succeeds, the
report prints "temperature 0", and nothing ran at zero. The count is the difference between a
sampling regime the pipeline chose and one it merely asked for.

**Judge format** — The instruction a selector is given, which is part of the judge rather than of
the caller. A chat judge is asked for the number and nothing else; a reasoning judge is asked to
think and to put the number alone on the final line, and its reply is read from that line only. The
two formats are selected by the endpoint's declared capability on an arm that opts in
(`judgeFormat: 'capability'`), so every published selector reading keeps the instruction it was
measured with and the format can be priced against the model it belongs to.

**Query intent** — A query written as data instead of as text: the tables, the join column pairs, the
filters as `(column, op, value)` triples, the grain, the order. `renderIntent`
(`@agentix-e/nl2charts-core/semantic`) turns one into a statement, which is the point — a join
predicate cannot land in the wrong clause, a literal cannot be left unquoted, a function the engine
does not have cannot be invented. The contract is closed: ten optional keys, one function set, and
every construct outside them is refused rather than approximated. Distinct from a `MetricQuery`,
which names metrics and dimensions of a registered semantic model; an intent names tables and columns
of a schema it was shown, which is the case where no model exists.

**Intent refusal** — The name a renderer gives a reply it would not turn into SQL, in place of an
exception: `no-object`, `not-json`, `unsupported-function`, `bad-identifier`, `unknown-identifier`,
`missing-from` and eleven more. The names split into two families that call for opposite fixes — a
reader failure means the format instruction was not followed, a grammar failure means the vocabulary
was too narrow — and the histogram of them over a split is the ordered list of what to add to the
grammar next. A name is a family rather than a construct, so the harness keeps the first few refusals
of each name with the compiler's sentence and the case they came from; that is what turns "five
`bad-expression`" into "the grammar has no `case`". A refusal is a reading, not a defect: only the
case where *nothing* renders is a wiring bug, which is the one state the harness refuses to publish.

**Identifier quoting** — How `renderIntent` writes a name: unchanged when it is a bare word, double
quoted with internal quotes doubled when it is not. The second form is not a nicety — a schema spells
columns `County Name` and `Charter School (Y/N)`, and 4.6% of the columns in BIRD's databases cannot
be written otherwise. Quoting is also why the renderer wants the schema: SQLite reads a double-quoted
name that matches no column as a *string literal*, so a misspelling compares a column to a constant
and returns a clean wrong answer. With `columns` passed, `compileIntent` refuses it as
`unknown-identifier` instead.

**Circuit breaker** — The failure-share verdict taken while a run is still spending calls. The guards
that read a finished table are correct and late: `glm-4.6` spent 496 calls to build a table whose
first sixty rows already said the endpoint was refusing four calls in five. `outageDecided(failures,
total)` seals the same verdict earlier — failures only accumulate, so once the count exceeds a tenth of
the *split* the finished table cannot come back under the threshold — and the pool it feeds stops
starting cases instead of throwing from a worker, because a thrown worker leaves the other pool slots
running and their rejections unhandled. The rule cannot refuse a run the table guard would have
accepted, which is the only property an early verdict has to keep.

**Probe wave** — How a preflight sends its calls: `BIRD_CONCURRENCY` at a time, the run's own number.
A rate limit is a function of simultaneous requests, so twelve calls one after another measure an
endpoint under a load the run never applies. `glm-4.6` passed twelve serial probes (median 7.1 s, none
refused) and then answered 429 to 416 of 496 calls at concurrency 8; the probes saw no failures because
at one call at a time there were none to see.

**Run budget** — The clock a run keeps on itself, per arm: `BIRD_RUN_BUDGET_MS`. A GitHub job cap
cannot report, and `42666720439` proved it — five hours on one arm, killed at `cancelled`, an artifact
of 2,083 bytes. The budget fires first and its message is the deliverable: cases finished, seconds a
case, the projection for the full split, and the `BIRD_LIMIT` that would have fitted. It throws rather
than publishing a partial table, because 137 of 496 cases is a different population and the same reason
stops the gate accepting one.

**Paired subset** — A smaller run read against a larger anchor on the questions both answered. The
sample is cut because a reasoning model costs 18 seconds a case and 496 of them is two and a half
hours; the cut does not cost the comparison, because the anchor already holds a verdict for every
question in the split. `crossPair` restricts both rates to the shared ids and tests the flips with
McNemar, so the questions' own difficulty cancels: at 150 questions near 0.58 with 20 flips the
interval is ±5.8pp, against ±11.2pp for the same two rates read side by side. Two artifacts' own
totals must never be compared directly — that was a difference between two populations.

**Capability declaration** — What an endpoint does with a request, stated rather than guessed:
`BIRD_CAPABILITIES` for the primary endpoint, `BIRD_SECOND_CAPABILITIES` for the second. The guess
from the model name matches only documented families (`reasoner`, `thinking`, `r1`, `qwq`, `magistral`,
`o1`-`o9`) because a wrong guess towards `chat` sends a parameter the endpoint ignores while a wrong
guess towards `reasoning` removes one it would have honoured. `glm-4.6` falls outside the pattern and
was therefore sent a chat request — temperature, a 4,096-token answer budget, no thinking switch — to
a model that deliberates; it answered in 8.5 seconds with nothing in it on fourteen of twenty-eight
cases. The artifact records the resolved row as `modelCapabilities`, so a difference between two runs
can be attributed to the request rather than to the model.

**Failure shape** — The tally the outage verdict prints beside its first message: `HTTP 400 × 13,
timeout × 2`. A verdict built from one message out of sixteen named the wrong fault on `42723786747` —
it said every failure was a timeout when two of twenty-eight cases had taken the full deadline. The
hint is chosen from the tally, so a 4xx sends the reader to the model name and the capability
declaration, a 429 to the concurrency, and only an all-timeout run to `BIRD_LLM_TIMEOUT_MS`.

**Serving deployment** — The name the endpoint puts in a response's `model` field, which is *not* the
alias that was requested. Both `deepseek-chat` and `deepseek-reasoner` came back as `deepseek-flash`
from this account, so a reader holding the artifact has the request (a declaration the harness owns)
and the serving name (a field the provider owns) and no way to derive which model answered.
`gate:bird` prints the mismatch rather than smoothing it — `the run asked for deepseek-reasoner and the
endpoint named deepseek-flash — only the second field answered` — and the only in-file evidence that
the alias changed anything is indirect: completion tokens per case went 55 → 594 across the two runs.
`modelCapabilities` records the half the harness owns; this field is the half it cannot, and both are
in the artifact so neither is mistaken for the other.

**Reasoning tokens** — The part of a completion bill an endpoint spent deliberating before it wrote
the answer, reported as `completion_tokens_details.reasoning_tokens` (OpenAI's spelling) or
`reasoning_tokens` (some gateways). Already inside `completion_tokens`, so the column decomposes the
bill rather than adding to it: 594 completion tokens can be 594 of SQL or 54 of SQL and 540 of
thinking, and a report that prints only the total cannot say which. It is the **only direct evidence
an artifact can hold that a request reached a model that thinks**, because the response's `model`
field names the serving deployment (`deepseek-flash` answered both aliases). Absent, never zero, on an
endpoint that reports no counter — `0` is reserved for an endpoint that said "I thought for nothing".

**Counterfactual graft** — The device `bench:bird:surplus` uses to split `filter-wide`: keep the
prediction's `from` and `join`, put the *gold's* `where` clause in place of its own, and run the
result. If the grafted statement matches, the filter was the whole defect (`predicate`); if it does
not, no edit to a condition reaches the case (`elsewhere`). The alternative — reading the text for a
one-to-many join over the declared keys — is wrong in both directions, because a `from a, b` fan-out
declares no key and a missing `distinct` is not structural at all. The graft asks the engine what the
case would be under the fix, which is the premise rather than a proxy for it. Its ceiling is stated
with the reading: replacing a whole clause is an oracle's edit, so `predicate` is what a
condition-coverage lever *could* reach and not what one would earn.

**Row-count failure** — The `filter-wide` rung of `values-gap`, and the largest of the 425 dev
arithmetic failures at 102 cases (24.0%). It is a shape and not a cause: a predicate that is too weak
and a `from` that multiplies rows produce the same symptom, and they need opposite fixes. On the dev
split's five arms, a gold-filter graft repairs 4–18 cases (6.2%–22.0% of the rung) while 31–39 remain
wrong with the gold's filter in place (52.5%–60.0%) — which is why this bucket's next lever is about
which rows the statement reads, not about which conditions it writes.

**Duplicates (official judge)** — A case the counterfactual only repairs under BIRD's official rule,
because that rule compares `set()` of the tuples and collapses repeated rows. A fan-out that returns
one row per order therefore *scores*: 13 of `names`' 82 `filter-wide` cases are this shape (15.9%).
The strict multiset rule (`judgeStrict`) is what separates them, and the class exists so the count is
not read as condition-coverage work: these cases need a `distinct` nobody wrote.

**Residue (`elsewhere`)** — The cases `bench:bird:surplus` leaves after replacing the prediction's
filter with the gold's and running it: 31 to 39 per dev arm, 52.5%–60.0% of the row-count rung. The
name is deliberate — it is what a measurement did not explain, not a category somebody chose.
`bench:bird:residue` splits it by the direction the read-set is wrong in, and the result is that two
thirds of it is rows *missing* rather than rows gained: siphoning `over` alone would have aimed a
grain lever at a sixth of the bucket.

**Row-set direction (`over` / `under` / `mixed`)** — Which side of a failed answer contains the
other. `over`: every gold row is present and more besides. `under`: the answer's rows are all there
and some are missing. `mixed`: neither contains the other, so the statement is built on a different
relation rather than a wider or narrower reading of the same one. Containment is decided through
`resultKey`, the devkit's canonical identity for a result set, by comparing the key of the
concatenation with the key of each side — so the normalisation is the judge's own and the comparison
is a set comparison, not a size comparison.

**Capped answer** — A statement that carries a top-level `limit` the gold does not have. It is the
only kind in the residue that names a *repair* rather than a symptom: strip the clause, run the
statement again, and if it matches the gold then the answer was right and only its length was wrong.
Eight to thirteen dev cases per arm are capped, and stripping repairs 5 to 8 — 0.33 to 0.52pp of the
split for a rule that needs no model, which is why it is priced before any prompt work. A `limit`
inside a subquery is not a cap: a top-N per group is part of the answer.

**Unfounded cap** — A top-level `limit` a statement cannot justify: its rows are not ordered, the
question names no rank, the cap is a plain positive integer, and there is no `offset` beside it.
An unordered relation has no first k rows, so such a cap selects an arbitrary subset of the rows the
question asked for and removing it cannot drop a row that was asked for. This is the rule the
pipeline ships (`stripUnfoundedCap`), and it is the only rewrite in the repository whose licence is
syntax rather than data: across four Mini-Dev arms it fires 49 times, repairs 11 and breaks none,
which is +0.20 to +0.81pp per arm and 0.00049 by a sign test on the 11-to-0 split. A `limit` inside
a subquery is not a cap — a top-N per group is part of the answer — and neither is `limit 0`, which
asks for a result's columns and none of its rows.

**Null-order guard** — The rewrite that puts an unknown value last in the sort key which decides a
`LIMIT`: `ORDER BY price ASC LIMIT 1` becomes `ORDER BY price IS NULL, price ASC LIMIT 1`. An
extreme over a column that is allowed to be empty is decided by where that emptiness sorts, and the
engines disagree — SQLite and MySQL sort NULL first ascending, PostgreSQL and DuckDB sort it last —
so the direction is a property of the dialect and not a constant. It fires only behind a row cap,
because without one the order changes nothing a judge can see; it declines on an aggregate key,
whose ties are load-bearing, and on a key the statement already guarded. On the dev artifact of run
`45866761911` it fires 61 times, repairs 3 and breaks none (Mini-Dev: 23 firings, 1 repair, 0
breaks). An engine the map does not name is **declined rather than assumed to be SQLite** — the
default that kept this rule out of the pipeline for two rounds, and the reason the MCP tool's DuckDB
runner gets the `desc` form and not the `asc` one.

**Domain reader** — The lookup the grounding rewrite needs: what does this column, in this statement,
store? `packages/ai/src/domain.ts` holds both layers — `createDomainReader(run)` answers for a table
and column with one `select distinct`, and `createGroundingReader(run)` resolves the statement's own
aliases first (`t1.status` is `orders.status` only because the statement said so). One implementation
serves the harness that priced the rule and the product that ships it, because a second one would
agree on the easy statements and disagree on the ones with a CTE or a quoted identifier. It draws
three states the harness used to collapse: `[]` is a column that stores nothing, `undefined` is a read
that failed, and a read the runner capped is `undefined` too — a truncated set may not be narrowed,
since finding one match in the first thousand values is how a substitution becomes a guess.

**Grounding (`grounding`)** — The field on an `ask_question` result that says what the value rewrite
did: `substitutions` (a literal rewritten to the spelling the column stores) and `refused` (a site the
data could not settle). The second number is what keeps the first honest — a rule that fires on
nothing because every read failed is otherwise indistinguishable from a database where every spelling
was already right. `readDomains: false` turns the rule off and the field disappears, which is the
control a deployment needs to measure its own corpus.

**Ceiling (oracle rule)** — A rule that reads the gold statement. It cannot ship, because a
deployment does not have the gold, but it bounds what an edit could ever be worth: if the ceiling is
small, no version of the rule is worth building. `oracle-drop-limit` is the ceiling for the cap edit
— remove the cap whenever the gold states none — and it fires 103 times across four Mini-Dev arms,
repairing 12 and breaking 23. The shipped rule fires 49 times, repairs 11 and breaks none. A ceiling
that knows more than a rule and does worse is the clearest evidence a rule can have that its
conditions are doing the work rather than getting in the way.

The ceilings are also the only instrument that can close a line of work, and they do it through their
**union** rather than through any row: `RewriteReport.ceiling` collects what every gold-reading
mechanism together repairs, and subtracts what ships. On the dev artifact behind the published
65.93%, three ceilings win 24, 22 and 2 cases — 48 rows — and their union is 41, with 26 of those
outside anything the product does. Against a 12.56pp gap to the leader that is the whole argument:
a perfect rewrite engine reaches 68.6%, and no amount of skill closes the rest.


**SQL-Like** — A statement read back into the labelled steps that produced it: `Intent`, `Tables`,
`Joins`, `Filters`, `Group`, `Having`, `Order`, `Limit`. The name and the idea are OpenSearch-SQL's,
which reports 69.3% on BIRD without training and credits the intermediate language, together with
`(question, reasoning, SQL)` few-shot, for part of its lead. Here it is read *backwards* from the
gold statement rather than generated forward by a model: free, unable to assert what the statement
does not say, and available for every training row. The reader refuses set operations, CTEs,
subqueries, window functions and anything not beginning with `SELECT`, because a wrong
decomposition is worse than none — it teaches the model a false plan in the position it trusts most.
`Joins` is where an equality between two column references goes whether it was written in `ON` or in
`WHERE`, which is the distinction models most often collapse.

**Recipe** — The prompt the product sends, named as one value: which skeleton, whether descriptions,
foreign keys or samples are printed, whether a column hint goes in front of the card, which dialects
the skeleton can state, and the reading that put the combination there. `resolveShipment` chooses one
by dialect; `SHIPPED_SQL` is the one the project scored highest per unit of cost. A recipe a caller
assembles by hand is a combination nobody measured, which is why the fields exist as an object rather
than as arguments at each call site.

**Rival (of a leaderboard)** — The competitor a coverage row is measured against, stored as data in
`eval/benchmarks.ts` rather than quoted in a sentence. Rule D58 says a published accuracy is only a
claim once four facts are written down: the split it was read on, the conditions that produced it
(hints, calls, training), the model its authors used, and whether the system can be run. A row with
no published comparison records `availability: none` and a null score — a finding about the field,
not an empty cell. `rivalProblems` refuses a row whose rival is still prose, a percentage out of
range, or a number filed under the wrong split (the DAIL-SQL test EM 66.5 was once printed as a dev
EM), so a gap can only be quoted with its coordinates attached.

**Instrumented (leaderboard row)** — One of the four coverage states in `eval/benchmarks.ts`, meaning
the metric and its harness exist in the repository but no dispatch has produced a number. It is a
different absence from `absent` ("never built") and from `measured` ("a number held here over the
leaderboard's own denominator"). VisCodeBench is instrumented: the LLM-independent half of the score
engine is ported and pinned to scipy oracle values, but the primary score is computed on the
Codabench server against private reference logs, so the repository can never hold it. The distinction
exists so a plan cannot promote a row to `measured` by spending money on a submission that only
produces a number on somebody else's machine.

**Displayed Data Similarity** — The primary VisCodeBench metric. It never compares pixels: a harness
monkey-patches matplotlib and records the coordinates each plotting call draws into a `series.jsonl`,
then compares two such logs with an optimal assignment. Before scoring, each axis is min-max
normalized to [0, 1] and each pie is divided by its total, so the metric is deliberately invariant to
a pure translation or proportional scaling — a translated line and a proportionally scaled pie both
score 1.0, and that is correct rather than a bug.

**Series log (`series.jsonl`)** — The compact log format upstream `t2v_eval` consumes: one JSON record
per plotting call with `axis_id`, `plot_func_id`, `plt_func` and a `data_series` array of coordinate
arrays. This repository generates real instances offline with `viscodebench_log_worker.py` (which
executes only the emitted marker region), parses them in `viscodebench-pilot.ts:parseSeriesLog`, and
pins the whole loop to authority values from upstream `calculate_similarity_score` in
`viscodebench-pilot-oracle.json` — no model, no network, no leaderboard number.

**Shipment gate** — The rule that promotes a recipe, in `packages/ai/src/shipment.ts`. It reads an
experiment as counts and a price, re-derives the effect and the price ratio, and applies three
declared numbers (`alpha`, `minDeltaPp`, `tokenTariff`). Its verdict is not advice: CI requires the
recipe the ledger folds to be the recipe the product ships, so a priced experiment cannot be applied
by hand and a recipe cannot be changed without one.

**Tariff (of a shipment)** — The points of accuracy a candidate must buy per 1× extra cost, five by
default. It is the exchange rate between the two columns of an accuracy table, and writing it as a
number is the point: "is +1.37pp worth 9.7× the tokens" is unanswerable as an argument and arithmetic
as a rule — 8.7× extra demands 43.5 points, which is why the thinking-mode cell is refused twice.

**Ledger (shipment)** — `eval/bird/shipment.json`: the chain of decisions about which prompt ships,
each recorded as two arms' counts and prices plus the cases they disagreed on. Deliberately holds no
p-value, no interval and no verdict — all three are functions of the counts, and a stored statistic is
a second source of truth.

**EmbeddingProvider** — The embedding-side twin of `LlmProvider`, defined in
`packages/ai/src/embedding.ts`. A caller injects one to turn text into vectors: `createHttpEmbeddingProvider`
speaks any OpenAI-compatible `/v1/embeddings` endpoint (base URL, key, model, dimensions), and
`createHashEmbeddingProvider` is the offline deterministic FNV-1a bag-of-words fallback that needs
no key. It exists because the repository could inject a chat provider but had no contract at all for
embeddings — the exact gap that kept OpenSearch-SQL's cell-and-column-name value index unreproducible.
A provider must return one vector per input text, in input order; it reorders by the endpoint's `index`
and refuses a short batch or a dimension mismatch rather than pairing vectors to texts by position.
A request above `batchSize` (default 64) is split into endpoint-sized calls, concatenated in input
order with usage summed — the 64-text ceiling Zhipu embedding-3 enforces with code 1214, which a
whole-profile value index reaches.

**Hashing embedding** — A deterministic bag-of-words vector: each token is hashed into one of `dimensions`
buckets with FNV-1a, the bucket counts are L2-normalised, and no model or network is involved. It is a
real, reproducible algorithm, not a stub — but it is lexical, not semantic, so shared tokens give a
higher cosine and nothing more is claimed for it. Its job here is to keep ordering, normalisation and
ranking testable offline and to give a no-key deployment a working provider.

**Semantic value retrieval** — Resolving a word in a question to a database column by embedding
both the question and the column's name and values and ranking by cosine distance, rather than by
an exact token (`values.ts`) or character-shingle (`askdata.ts`) match. The candidate mechanism in
`eval/bird/semantic-values.ts` is the first consumer of `EmbeddingProvider`; it is injectable,
offline-testable with the hashing provider, and refuses a query from a different model space. It is
a paired, priced candidate, not a shipped accuracy claim: `pairValueRetrieval` reports the fields
one retriever found and the other missed, which is the input a McNemar test needs before the arm is
promoted.

**Paired value-grounding pricing** — The question-level verdict on whether the fused value arm is
worth promoting into the shipped SQL recipe. `eval/bird/value-pricing.ts` runs the four value
instruments together: an arm either grounded every `table.column` the gold SQL needed on a question
or it did not, giving a 2×2 paired design whose discordant cells feed the audited two-sided
`mcnemarExact`. The **question** is the unit of the decision — field coverage and confirmed gain are
evidence for why the pair moved, never the price itself — and a question whose gold names no
resolvable field is excluded. A hash-provider run is a **harness proof**, NOT an accuracy claim; a
hosted-provider run prices prompt grounding, not execution accuracy. Promotion to `SHIPPED_SQL`
still requires a pre-registered threshold met in a real dispatch.

**Shipped lexical baseline** — The arm a paired reading must compare against. `shippedLexicalArm`
delegates to the product's own `findValues(buildValueIndex(profile), question)` — the same function
that builds the `values` block in the shipped prompt — so the price cannot be taken against a weaker
stand-in. A hand-written baseline that required the question to name both the column and the value
missed 228 of 253 grounded questions and inflated the fused arm's apparent gain.

**Hosted dispatch seam** — `providerFromEnv`, the one place a paired pricing run chooses its
embedding provider. With no `PRICING_EMBEDDING_*` variables it returns the deterministic hash
provider (a harness proof, no key); with a complete base URL and model it builds the OpenAI-compatible
HTTP provider from the Org-secret environment; with a partial configuration it throws rather than
silently downgrading to hash. The rule prevents a dispatch that lost one variable from quietly
pricing a straw man and reading it as a real price.

**Cost ceiling** — `enforceCostCeiling`, the guard that makes a hosted pricing dispatch
costable before it is sent. `projectedPricingYuan` multiplies a conservative per-case input-token
ceiling (4,000) by the question count and the cited per-million rate in `eval/price.ts`; a hosted
model with no price row or a projection above `VALUE_PRICING_ACCEPT_COST` is refused before the
first embed call. The local hash provider has no price and no ceiling, so a zero-cost harness proof
is never blocked. The number is a projection used to refuse, not the bill — the bill printed after
the run is the figure a reader quotes.

**Pairing evidence** — The field-level reading that turns a difference between two retrievers into
something auditable. `pairValueRetrieval` says which `table.column` fields one arm found and the
other missed; `classifyPair` crosses that pair with the gold fields the question's SQL actually
reads, splitting each side into *confirmed* (gold needed it) and *spurious* (gold did not). A gained
field that gold never needed is a false positive, and a lost field gold never needed is denoising —
neither belongs in a headline delta. `value-pair-harness.ts` keeps these six buckets, deduplicated
and stably sorted, and aggregates them with per-question coverage and a divide-by-zero guard. It is
a harness proof, not a price: the offline semantic arm is a lexical hash stand-in, so a positive
confirmed gain proves the apparatus runs, not that semantic retrieval beats exact retrieval. A
verdict needs the shipment gate on a real paired dispatch.

**Gold fields** — The `table.column` set a question's reference SQL actually reads, used as the
denominator for pairing evidence. `extractGoldFields` reads it from the SQL through `referencedFields`,
resolving both qualified `alias.column` pairs and bare quoted identifiers against the profile into one
canonical space. This matters because an approximate gold built from question words can report a
confident but false gain: on 60 cached BIRD dev questions, switching from approximate gold to SQL gold
flipped the offline lexical arm's `confirmedGain` from large positive to −42, showing the earlier number
was the gap between two approximations. Gold from the SQL is a deterministic, offline reading — it is
not itself a price or a model call; a priced verdict still needs a real paired dispatch. See the
[gold fields guide](guide/16-gold-fields.md).

**Fused value grounding** — One prompt block that merges the lexical value arm (a question word matched exactly to a stored cell) with the semantic value arm (a cosine-retrieved cell) under a single `table · column · value` identity. The exact arm wins provenance when both find a value; semantic rows are score-ordered and capped per column, so one column cannot fill the block. `renderFusedValues` emits the same heading-free `- t.c stores 'v'` lines as the shipped lexical renderer, which means the product's `PromptOptions.values` seam consumes either arm without a new prompt field. `buildFusedValueBlock` builds the semantic index from a profile through an injected `EmbeddingProvider`, so any vendor or user-defined provider can drive it. The module is wiring, not a measured gain: with a deterministic hash provider it proves the two arms reach one prompt seam, while a priced verdict still waits for a paired dispatch under the Org-secret workflow. See the [fused value grounding guide](guide/17-fused-value-grounding.md).

**Product recall seam** — The opt-in bridge that lets a shipped `createPipeline().ask` inject the same zero-LLM vector column recall the experiment arm measures. `resolveExtraLinked` is the single seam: absent a provider it returns `undefined` so `buildAskMessages` renders the byte-identical lexical prompt with no embed call, and present one it runs the shared `vectorLinkedColumns` over the shared `columnRecallText` index. `PipelineOptions.recallProvider` accepts any `EmbeddingProvider` (hash, hosted or user-defined) and `recallOptions` tunes `topK`/`threshold`; when `linking` is `false` the call is skipped so no vectors are paid for and discarded. The seam is wiring, not an accuracy result — it removes the drift between two renderers so a later Org-secret execution dispatch measures the mechanism, not a prompt difference. See the [product recall seam guide](guide/23-product-recall-seam.md).

**Execution recall arm** — The opt-in BIRD `Arm` lever that carries the r225–r227 zero-LLM recall seam into the one place that measures leaderboard accuracy: execution. `inline+evidence+recall` is byte-identical to its parent `inline+evidence` except that `recall: 'hash'` makes `recallProviderFor` hand `createPipeline` a deterministic offline `EmbeddingProvider`, so vector columns merge into the "Likely columns" hint through the same seam the product uses. One lever from the parent, zero embedding cost, reproducible prompt; the paired EX/R-VES and exact McNemar reading prices the guide-22 hint ceiling in execution terms. It is on demand, not in the routine chain, because it answers a question about a mechanism rather than about the shipped product. See the [execution recall arm guide](guide/24-recall-execution-arm.md).

**Post-hoc alignment replay** — An offline measurement of OpenSearch-SQL's deterministic consistency-alignment half (`alignSqlValues`) over predictions that were already generated and judged. `eval/bird/align-replay.ts` rewrites a case-mismatched SQL literal to the spelling the database actually stores, using a hash embedding and the database's own values, then re-judges before and after through the same injected Oracle. It changes no prompt, makes no model call and edits no dispatched SQL, so the reading costs ¥0 and is reproducible; the paired EX and exact McNemar say whether the rewrite helps rather than how often it fires. On the round-228 `inline+evidence` dev arm it gained 15 questions with zero losses (p=0.000061). The judge compares result *sets*, not ordered rows — BIRD's EX semantics — a distinction a first implementation missed by 70 questions. This is an instrument, not a shipped default. A round-230 audit corrected its framing: the case-fold rewrite already ships in the product as `groundLiterals` (the `inline+evidence+ground` arm), so these 15 are a re-measurement of an existing capability, not new headroom; the correct spelling was visible in the question in all 15 cases, so the once-proposed prospective arm was withdrawn before dispatch. See the [post-hoc alignment replay guide](guide/25-posthoc-alignment-replay.md).

**Condition-audit gate** — A pre-call predicate that decides which cases are worth a second look at a missing filter condition, scored by `eval/bird/condition-gate.ts` against three bars registered before the run (precision ≥ 0.50, recall ≥ 0.40, fires on ≤ 25% of the corpus). Its inputs are the question, the arm's statement and the schema only — `gateInputs` deliberately omits the gold label (`missing`, `stated`) so a gate cannot be fitted to the answer it is scored on. The tool is a *pricer*, not a dispatched audit: it reports whether any gate is worth buying before a call is spent. Its `worstFold` field is the smallest per-database precision among folds that actually fired, or `0` when none fired — a never-firing gate has no observation, and printing `100.0%` there beside a precision of `0.0%` was a round-231 reporting bug, now pinned by tests. Read with the gap analysis in [guide 26](guide/26-condition-audit-gate.md): the condition lever (`I-45`), the refiner and the value lever are all already priced, so the remaining SOTA gap is generation-side, not another unbuilt gate.

**OpenSearch-SQL source audit** — A line-by-line reading of the training-free BIRD leader `OpenSearch-AI/OpenSearch-SQL` at pinned commit `eaed67e84d8cdeb4187812a9c85528bb03914f7d` (MIT), recorded in [guide 27](guide/27-opensearch-source-audit.md). The five modules in its own README — preprocessing, extraction, generation, refinement, alignment — plus result-set voting were confirmed in source and each is already ported or priced here: self-taught CoT triples and SQL-Like (`sql-like.ts`), dynamic few-shot and the division rewrite (`template.ts`, `rewrite.ts`), execution correction (`macsql-prompt+repair`), the three alignment nodes (`groundLiterals`/`alignSqlValues`, `null-order`, `column-count`), and result-set voting (`majorityResult`, `judge.ts`, `consensus.ts`). The system stays deliberately *unpinned* in `pins.json`: a pin here promises a dispatch, not a citation, and `test/competitors-intake.test.ts` pins `released + no pin = a task` as the honest state — its 69.3% is a GPT-4o number and its HNSW value retrieval needs an embedding backend, so a same-endpoint run would not reproduce it. Reading the source removed the last "unexamined mechanism" excuse without moving a score: the remaining gap is generation-side, not an unread competitor file.

**Empty-render percentage** — The ratio columns in `describeRender` (`eval/text2vis/render.ts`) when a whole-corpus render scores no figure at all. `summarize(0, { jobs: [], refusals: [] }, [])` is a legitimate report — an empty corpus is admitted, not an error — so `report.scored === 0` is an observation of nothing, not a division by zero. Before round 233 the `share()` helper divided by that zero and printed `rendered 0/0 (NaN%)` beside `refusals 0 (NaN%)`, a non-numeric value where a reader expects a measurement. It now prints `0.00%` when the denominator is zero, while every non-empty report keeps its exact ratio (`rendered 1/4 (25.00%)` is still pinned by `test/text2vis-render.test.ts`). This is the same defect family as the round-231 condition-gate `worstFold` false-perfect: a reader-facing number that has to survive its own edge case. See [guide 28](guide/28-honest-empty-render-report.md), which also records a corpus claim — over-wide rows shifting columns — that was checked against the real 1,985-row `Text2Vis.csv` and found absent (0 short, 0 wide), so no speculative parser change or baseline re-pin was made.

**LIDA source audit** — A line-by-line reading of the training-free Text2Viz peer `microsoft/lida` at pinned commit `d892e20be0cf8263644f2575f097ccecebebf812` (MIT, 3,299 stars), recorded in [guide 29](guide/29-lida-source-audit.md). LIDA's pipeline is Summarizer → Goal Explorer → VisGenerator → Infographer. Its five notable mechanisms were each checked three ways — covered / priced-and-rejected / uncovered — with the bar for a work item being uncovered *and* offline-TDD-verifiable *and* zero-LLM *and* leaderboard-neutral or demonstrably scoring. The six-dimension vision evaluation is priced and rejected: `judge.ts` registers exactly two dimensions in one call, its typed two-score parse is stricter than LIDA's prompt-only `<5` gates, and adding dimensions needs a vision call and moves the judge means. Feedback-driven self-repair is a different mechanism from the local narrow-choice re-ask and is priced in `baseline.json`. The single-value reference line and the field semantic types are genuinely uncovered, but the first changes the rendered PNG (so it moves both judge means with no offline validation) and the second needs external geometry no corpus row labels. GoalExplorer, VizRecommender and Infographer start from a dataset and propose what to look at — a different product from a system that takes a user question. Reading the source removes the last "we have not read the Text2Viz leader" excuse without moving a score.

**Same-model competitor run** — A comparison in which a competitor's own pipeline runs on this runner, on the same questions and under the same model, and both pipelines' outputs are scored by this repository's instruments. Two training-free leaders are wired this way in [guide 30](guide/30-same-model-competitor-run.md). OpenSearch-SQL is pinned at `eaed67e8…` with a one-hunk adapter that moves only the endpoint, key and model name into the environment; the runner rebuilds `data_preprocess/dev.json` from our subset, builds the BGE value index with their own `make_emb.py`, and reads their `-vote.json` by question id. LIDA is pinned at `d892e20…` in a separate Text2Viz config (the BIRD `competitors.yml` scores statements with `oracle.py` and cannot read a chart): it is model-agnostic through `llmx`, so pointing it at DeepSeek is an environment configuration, not a source patch, and its matplotlib figures are graded by our own vision judge with the writer model separated from the reader model. The point of holding the model fixed is to remove the "their number used a stronger model" excuse: what remains is the pipeline. A pin in `pins.json` is a promise of a dispatch, not a citation, and the two paid stages run through GitHub Actions with org secrets — no key is in the repository.

**Small-database subset exclusion** — A pre-sample filter on the question file a competitor is given, exposed as `--exclude-dbs` / `BIRD_EXCLUDE_DBS` in `eval/competitors/subset.ts` and the `exclude_dbs` dispatch input of `competitors.yml`. A competitor whose retrieval index is built per database (OpenSearch-SQL's BGE `make_emb.py`) pays to encode every text column of every database the subset names; a subset naming one large database turned a 25-question reading into a ~2-hour index build (run `46262543033`). Excluding named databases *before* the stratified sample keeps both arms paired on one file and cuts the indexed data from ~1,281 MB to ~150 MB on Mini-Dev (346 questions over eight small databases). The default is empty, an exclusion that empties the split is refused, and the report prints the eligible pool it sampled from rather than the whole split — a rate is a claim about a corpus. It is a runner input shape, not an edit to the competitor's pipeline. See [guide 31](guide/31-dispatchable-small-db-subset.md).

**Partial render coverage** — A render artifact that draws a declared prefix of the corpus rather than every job it can produce, created by a competitor answering `--limit n` questions (LIDA on run `46276304476`: 93 figures + 7 failures over the first 100). The judge's `renderScope` tells this shape from a full-corpus render before any job is built: a full render keeps `rendered === jobs.length`, a partial one is accepted when `rendered + failed === limit` and the corpus is bounded to that prefix before `chartJobs` so the failure ids join on the rows actually drawn. A shape that is neither is refused — grading it would publish a mean over a population nobody can name. A suspected id-space mismatch behind the same failure was checked against the real corpus and disproved (the first 100 rows map to `0..99` with zero mismatches), which is why the fix is the row-set guard, not a renumbering. See [guide 31](guide/31-dispatchable-small-db-subset.md).

**End-of-line rewrite** — A config edit that matches a value only when it ends the line, and the trap that made OpenSearch-SQL answer one question against our 346 (run `46274770789`). The runner rewrote the pin's row range with `s/^end=1$/end=${N}/`, but the real `run/run_main.sh` line is `end=1  #结束行` — trailing spaces and a comment — so `$` matched nothing and the pipeline kept its default range of one. The rewrite now captures trailing whitespace instead of demanding end-of-line (`sed -E "s/^end=1([[:space:]]|$)/end=${N}\1/"`), with the post-edit guard checking the same shape. The lesson is about real files, not regex taste: an anchor is a claim about a file's exact bytes, and a substitution whose guard is checked against a hand-imagined line can pass review and fail after an hour of indexing. Tests run the runner's own `sed` against copies of the real line. See [guide 31](guide/31-dispatchable-small-db-subset.md).

**Single-arm reading** — A measurement of one pipeline with no paired counterpart in the same run. LIDA dispatch `46279240493` graded only LIDA's figures (`chart_correctness` 4.53/10, `readability` 8.05/10 over 94 graded rows of a declared first-100 prefix, `glm-4.6v`) — useful as a baseline, but not subtractable from our published floor: that floor was taken with a different instrument (`glm-4.5v`) over the full corpus, so a difference between them is a difference of rulers and row sets, not of pipelines. The workflow step that produced it was renamed from "Grade both arms" to "Grade the LIDA arm … (single arm)" and a test pins the wording. A real paired delta needs both arms rendered and graded by the same judge over the same rows. See [guide 31](guide/31-dispatchable-small-db-subset.md).

**Paired instrument alignment** — The three coordinates that must match before two arms' means may be subtracted: the grader model, its endpoint, and its decode mode. A judge artifact records these in `grader`; `check-text2vis-baseline.mjs:differentInstrument` compares them and treats a missing `thinking` field (endpoint decides) as different from an explicit `false`, because the same model in two decode modes is two rulers. Round 238 used this to dispatch our Text2Viz arm as a true pair to the LIDA single arm: same `glm-4.6v@zhipu`, `think=default` (unstated on both sides), same first-100 rows, ~¥0.30 of judge calls over a zero-call rule-based renderer. Two means from different instruments are two facts about two rulers, not a delta about the pipelines. See [guide 31](guide/31-dispatchable-small-db-subset.md).

**Paired delta** — The difference of two arms' scores on the *same* rows under the *same* grader and decode mode, with a significance test on the paired differences rather than on two independent means. Round 238 graded our rule-based renderer and LIDA's LLM generation on the same 94 questions with `glm-4.6v@zhipu` (`think=default` on both): chart_correctness 1.72 vs 4.53 (paired t on the 94 differences, |t|=5.41), correctness≥8 17.0% vs 44.7% (McNemar). A paired delta is the only subtraction that attributes a gap to the pipeline; subtracting means from different row sets or rulers (as the round-237 LIDA single arm against our `glm-4.5v` floor would) measures the sampling and the ruler instead.

**Optional chart advisor** — An opt-in model that names the mark a result set should draw, exposed as `createChartAdvisor(provider)` (`@agentix-e/nl2charts-ai`) passed to `assistedChartIR` (`@agentix-e/nl2charts-chart`). The table is drawn first by `toChartIR`; the advisor may only name a mark `admittedOptions` says this table can hold; a name it cannot hold is a recorded veto, optionally repaired by a second shorter question. With no advisor the call returns exactly `toChartIR`'s result. The default stays zero-model; the advisor is measured to raise top-1 mark choice from 45.17% (rule) to 58.57% (`deepseek-chat`, weak) / 59.52% (`deepseek-reasoner`, strong) on the 1,470-row Text2Vis split, the strong model ahead as the contract requires, at ¥0 on a warm cache. See [guide 32](guide/32-optional-chart-advisor.md).

**Experiment/product identity (chart choice)** — The three checks that make the best measured chart choice the one the product actually uses: `MARK_GLOSS` is byte-identical to the experimental prompt (pinned by `test/text2vis-ship.test.ts`); `artifactAdvisor`/`chartAdvisor` refuse a question that is not a recorded row (no silent one-row drift); and `shipReport`'s `assertShip` requires `decided === policy` row for row, so a shipped chart cannot disagree with the arbitration policy that priced the number. The honest boundary: the vision-judge correctness numbers describe the default zero-model render path, not the advisor path — the advisor's pixel-level correctness is not yet measured. See [guide 32](guide/32-optional-chart-advisor.md).

**Fail-fast adapter preflight** — A set of tiny real calls that prove a competitor adapter can address the configured model before an expensive run begins. `.github/competitors/opensearch-preflight.py` runs inside the OpenSearch-SQL runner before its 55-minute BGE value index: it checks that `model_chose` returns a real requester for the quote-wrapped engine string `run_main.sh` actually passes, that a single-choice call returns non-empty content (which validates the `/chat/completions` path, the `Bearer` key and the model coordinate together), and that a two-choice fan-out returns two choices (the scaled-down form of `candidate_generate`'s `n=21` vote). It exists because four dispatches (`46274770789`, `46458968758`, `46475719032`, `46520505751`) each spent that index only to die later — the last logged 346× `AttributeError: 'NoneType' object has no attribute 'get_ans'` — and every correction was read from a multi-megabyte job log. The preflight reads only environment variables, writes nothing, caches nothing, and fails closed with a named stage; a regression now costs seconds instead of an hour. The contract is pinned by `test/competitors-opensearch-llm.test.ts`, which runs the real patched `model.py` against a local HTTP server (real sockets, no stubbed `get_ans`): the same "CI green but never ran" failure a text-only patch check would miss is now impossible. See [guide 30](guide/30-same-model-competitor-run.md).

**Two-cutter pairing invariant** — A same-model competitor comparison is only a comparison if both arms answer the same questions, which for a database-filtered subset means the two question cutters must agree. `eval/competitors/subset.ts` cuts the competitor's file with `BIRD_EXCLUDE_DBS`; our own arm runs `pnpm bench:bird` (`eval/bird/run.ts`), which re-samples the split through `resolveSettings`. Round 242 found that `run.ts` read `BIRD_LIMIT` and `BIRD_DBS` but not `BIRD_EXCLUDE_DBS`, so an `--exclude-dbs` dispatch made ours answer all 498 questions while the coordinates named 346, and `score.ts` correctly refused the pair as `NOT COMPARABLE`. The fix makes `resolveSettings` trim and de-blank `BIRD_EXCLUDE_DBS` exactly as the cutter does; a real-data check confirms both sample the same ids (hash `753fe1ea7653e21c`). The first completed same-model reading of OpenSearch-SQL (`eaed67e8` on `deepseek-chat`) was recovered from run `46585379630`'s log (320 voted statements; the six-hour job cap left 26 questions unfinished) and is kept as `eval/baseline/opensearch-sql-minidev.json`: the competitor scores 67.05% EX and leads our `metadata+evidence` arm by 8.67pp (p=0.0004). Because `score.ts` defines delta as ours minus theirs, a negative delta means our arm is behind — a sign pinned by `test/opensearch-baseline.test.ts`. See [guide 31](guide/31-dispatchable-small-db-subset.md).

**Pre-dispatch alignment guard** — A check that runs in `competitors.yml` between declaring a run's coordinates and starting the competitor pipeline, refusing a dispatch whose two arms would score different question sets. `tools/check-competitor-alignment.mjs` hashes our arm's `cases[].id` from `bird-eval.json` and the coordinates' `questionIds`, compares them as sets, and exits 1 with both hashes named on a mismatch. It exists because round 242 found our runner ignored `BIRD_EXCLUDE_DBS` and scored 498 questions against a 346-question declaration — a `NOT COMPARABLE` discovered only at scoring time, after a 55-minute BGE index and a thousand model calls. The hash is a plain-Node reimplementation of `coordinates.ts:questionSetHash`; a test pins byte agreement on real and edge cases, so the guard cannot drift from the scorer it protects. See [guide 33](guide/33-alignment-guard-and-advisor-judge.md).

**Opt-in advisor judge** — A judge rendering path that scores the product's *advisor* chart form without making a model call: `render.ts:chartJobsWithAdvisor` threads a cached mark choice through the same compiler, and `--advisor <path>` loads a cached choices artifact whose entries are guarded to the corpus rows by question. It exists because the vision-judge correctness number described only the default rule-based renderer (`recommendChart` was hardcoded), while the product's measured-stronger form was an opt-in advisor the judge could not see. With no `--advisor` the render path is byte-for-byte the original, so historical floors and all nine leaderboards stay fixed; with it, the same judge grades the same rows under the same grader for zero tokens. A chosen mark the table cannot draw keeps the product's own IR — the same fallback `assistedChartIR` makes without a second model question. See [guide 33](guide/33-alignment-guard-and-advisor-judge.md).

**Mechanism decomposition** — An attribution of a measured gap to the coordinates that can actually carry it, written from the recorded cells rather than a guess. `tools/gap-mechanism.mjs` reads only the committed OpenSearch-SQL baseline: the 8.67pp same-model gap is the net of 50 competitor-only wins against 20 ours-only wins (30 net), the 26 questions unfinished at the job cap stay an unattributed lower bound, and since split, model, executor, judge and prompt are held fixed, generation/retrieval is the only differing coordinate. Per-question mechanism labels are deliberately not assigned — the artifact is aggregate, and naming them would require a new paid run or fabrication. See [guide 33](guide/33-alignment-guard-and-advisor-judge.md).

**Advisor-choices artifact** — A committed, top-level `{choices, provenance}` document that lets the vision judge score the product's opt-in chart-advisor form without a model call. `eval/baseline/text2vis-advisor-choices.json` holds one mark choice per scored row from the `deepseek-reasoner:mark` arm of the cached LLM reading; it is committed because the cache it came from (`eval/out/text2vis-llm.json`) is untracked and a runner would never check it out. `render.ts --advisor` reads its `choices` array, and `tools/check-text2vis-advisor.ts` refuses it before any paid call if its recorded roster no longer matches the corpus, its length differs, or a choice names a mark off the roster — because `choices[i]` is meaningless against any row order but the one it was taken over. See [guide 33](guide/33-alignment-guard-and-advisor-judge.md).

**Advisor judge dispatch** — A `text2vis-judge` run with `advisor=cached-reasoner` that grades the advisor form on the same rows and same instrument as the rule and LIDA arms (`glm-4.6v`, `think=default`, `limit=100`), turning the product's opt-in form from top-1 evidence into correctness-level evidence. Default `advisor=none` keeps the render command byte-identical, so the published floor and all nine leaderboards do not move; `purpose=iteration` declares the reading a paired delta, not a floor candidate. The judge's per-row call is the only spend (~¥0.30 for 100 rows), paid once and recorded as a baseline. See [guide 33](guide/33-alignment-guard-and-advisor-judge.md).

**Evidence tier** — The authority class of a statement: **Measured** (produced by a command run against this repository), **Verified** (confirmed from a first-party spec, paper or official repo), or **Recorded** (a reading produced in another workspace, kept as method + criterion). Measured outranks Verified outranks Recorded. A capability that reaches none of the three is written as a step with a decidable acceptance command, never as an accomplished fact. The graph-query and presentation-adapter sections of `docs/design-contracts.md` were labelled "blueprint (recorded)" while their only proof was a workspace outside this repository; they are now "shipped, measured here", and the readings that are still not local — a conformance suite this repository does not run — say so.

**ResultKind** — The closed set of result shapes a query can return: `BOOLEAN | GRAPH | SCALAR | SERIES | TABLE | EMPTY`. The kind is decided from the *observed result envelope*, not from the generator's declared `expectedKind`; a query that executes to zero rows is a named `NL2C_E_EMPTY_RESULT` refusal, never a fabricated table. `SERIES` and `GRAPH` render a real image; the other four render a text card. Two columns are a series by observation, so a `TABLE` needs three — which is why the generator's table rule requires two measures rather than one.

**CAP-1..CAP-4** — The four capabilities of the graph-query input-side extension: CAP-1 natural-language to graph-query generation (schema-driven, named refusals), CAP-2 generic graph connection and execution through a frozen port, CAP-3 result-type-driven presentation, CAP-4 single-`ask()` natural-language QA. "Support" is further judged on five layers — generation, registry extension, local reference execution, delegated backend, presentation — so a controlled-subset local executor is never confused with full SPARQL 1.1 / openCypher coverage. See `docs/design-contracts.md`.

**Driven adapter (presentation)** — An optional layer that translates a stable domain port to a host protocol without making domain decisions. The presentation adapter translates ChartIR/port values to component props, tool specs, action specs and structured error codes; it does not call a model, touch the DOM, render a component or issue IO. Mark arbitration, the guard, semantic compilation and provenance stay in `core`/`chart`. Isolation is measured by a core-import-graph hash that is unchanged when the leaf adapter is added. See `docs/design-contracts.md`.

**Envelope (`ResultEnvelope`)** — The one shape a result takes between an engine and the classifier: `{ form, columns, rows }`, with rows as tuples aligned to `columns`. A SQL engine, a SPARQL store and a Cypher database all project onto it (`envelopeOf` is that projection for the graph adapters), so the classifier has one input rather than three. An answer's evidence records the envelope's row count and whether it was capped.

**Semiring** — The algebra a graph traversal is evaluated over, fixed at three: `LOR_LAND` (reachability: logical-or over logical-and), `MIN_PLUS` (shortest path: min over plus) and `PLUS_TIMES` (weighted counts). They are frozen in `spec` as data, not chosen at run time, because a shortest path evaluated under the wrong semiring returns a plausible number instead of an error.

**Refuse, do not rewrite** — The rule the lexical gates follow: a statement the guard cannot classify as a read is refused with a named reason, never repaired into something the guard can accept. A rewriter turns a rejected attack into an accepted one and destroys the evidence that the input was hostile; a refusal keeps both the input and the reason. The graph guard's invariant is per statement, not per call — `SELECT …; SELECT …` writes nothing and is accepted, `MATCH …; CREATE …` is refused on its second statement — so a read cannot smuggle a write and the multi-result-set release path stays reachable. `inspectGraphStatement` is the graph-query instance; `DEFAULT_POLICY` is the SQL one.

**Token class (graph guard)** — What `inspectGraphStatement` classifies instead of matching substrings: `word`, `quoted` (a Cypher backtick identifier), `prefixed` (`ex:local`, `:local`), `variable` (`?x`, `$x`), `iri` (`<…>`), `string`, `number` and `punct`. A write word is only a write word when it is a `word` in statement position, which is why `ex:delete` (a prefixed name), `?add` (a variable), `n.set` (a property) and `` `DELETE` `` (a quoted identifier) are reads, while a bare `CREATE` is not. The same table explains why the guard needs a lexer rather than a regex: `;` splits statements only at bracket depth zero, because inside a group graph pattern it separates predicates. See [USAGE § 9](USAGE.md#9-graph-queries-sparql-and-cypher).

**Native result set** — The handle a driver returns for one query. In the Cypher adapter every one of them is `close()`d, including the results of `CREATE` statements and the discarded statements of a multi-statement query: an unreleased handle is freed twice at process exit and the process dies with SIGSEGV *after* the run has passed. `test/graph-engine-exit.test.ts` measures the exit code for exactly that reason.

**Conformance corpus** — The 100 statements in `packages/node/test/graph-conformance.test.ts` that turn "a supported subset of SPARQL and Cypher" from a sentence into a table: each one is executed against the real engines and carries what the pipeline promises for it — answers (79, with the row count the fixture produces), refused at the door (16, with the guard's reason), typed engine error (4, with the code) or unsupported (1, with the reason). A sentinel read at the end of each dialect proves that none of the refusals changed the store — over both the default graph and the named graph the fixture carries, because a sentinel that counts only one of them cannot see a write that landed in the other. A gate that is documented but never called passes a refusal test by making the refusal unreachable. See [USAGE § 9.1](USAGE.md#91-what-the-engines-execute-measured).

**Identifier quoting** — The rule that every word taken from a caller's schema becomes a backtick-quoted Cypher identifier (`quoteCypherIdentifier` in `packages/spec/src/graph.ts`), applied by both the generator that writes the query and the loader that writes the tables. It is one function in `spec` rather than one per package because a query is executable only if the table and the query were named the same way. Quoting is unconditional: a conditional rule needs a complete reserved-word list, and that list belongs to the engine version — `order` is an ordinary column name to every reader who is not a parser, and a parser exception in both embedded engines measured here (Kùzu 0.11.3 and LadybugDB 0.14.3). Two names are refused instead: an empty one, and one containing a backtick, which the Cypher grammar cannot escape.

**Rule coverage** — The property that every generator rule is asked by at least one golden case, and the gate that enforces it (`uncoveredRules` in `packages/devkit/src/graph-golden.ts`). It exists because the four coverage dimensions cannot express it: a rule is a predicate over questions, so a rule no question reaches runs zero times, and zero times is not a percentage — round 287 shipped a catch-all whose declaration disagreed with its own observation on every call it received while global coverage read 99.59% statements. Each case pins `expect.intent`; each reading records the intent the pipeline used; a disagreement is reported as *answered by a different rule* rather than as a pass, because a case that still matches status, kind, text and query after a rule reorder has stopped testing what it was written for.

**Triples envelope** — The second result shape: `ResultEnvelope.triples`, set by `envelopeOf` when a `CONSTRUCT` or `DESCRIBE` produced quads instead of a binding table. It is what makes `kind: 'GRAPH'` reachable — `classifyEnvelope` reads `triples` before it counts columns — and the text card counts the distinct subjects as nodes, because a graph that arrived as triples has no rows to count. An empty result is `[]` for a `SELECT` and for a `CONSTRUCT` alike, so the shape is decided by the statement's head word, never by the payload.

**Coverage domain** — The field a registry row belongs to: `text2sql`, `text2viz`, `text2cypher` or `text2sparql`, held as `DOMAINS` in `eval/benchmarks.ts` with the union derived from it. It is a synonym for "what the coverage table can report", which is why its two missing members were a defect and not a label: a field the union cannot name has no required id to miss and no row to fail, so `bench:coverage` reads green while the field is absent. The print order is the array's order.

**Shipped arm** — The bench arm whose options are the product's own defaults, as distinct from the ablation arms that turn one default off to price it. On the graph corpus the shipped arm is `llm-trim` for Cypher (arrow repair and projection trim both on) and `llm-pruned` for SPARQL (schema pruned to the question's vocabulary); `llm`, `llm-repair`, `llm-stated`, `llm-columns`, `llm-both` and `llm-pattern` are ablations and answer what a rewrite or a sentence is worth, never what the product scores. A registry row quotes the shipped arm, and the ablation beside it: a number from an ablation describes a system nobody can install.

**Saturated board** — A corpus every arm passes, so that no further change is falsifiable on it. Both graph boards read 20/20 on the shipped path — twenty questions each, 95% Wilson [83.9, 100] — which is a fact about the board's width rather than about the product being finished: the next measurement has to come from a corpus with questions this product gets wrong. A saturated board is filed `instrumented` against the field's own leaderboard, never `measured` against itself.

**Value linking** — Moving a constant in a Cypher statement to the label and column the store holds it under, when the statement named a column that cannot hold it. The third structural rewrite and the only one that reads the data rather than the schema: `Director` having a `fullName` column is in the schema, `'Mira Kestrel'` being a value in it is not. It requires three things and refuses otherwise — every column was read whole, exactly one other column holds the value, and the rest of the statement still binds under the new label. The arm that runs it is `llm-link`, defined as `llm-trim` plus this rewrite.

**Column-convention fit** — The third value rewrite, and the only one that can change *which entity a name refers to*: a literal the store holds nowhere, replaced by the only value its column holds one **content** word away. Words are compared as sets with stop words dropped and plurals folded, so `Award for Documentary` and `Award: Documentary` are one name in two styles; the word that differs must be justified — a word of the node's label (`FictionalUniverse` → `universe`, `River` → `river`) or a word at least two of the column's values carry and half of them do (`Genre` → `film`). It refuses a second candidate, a column read only in part, a negated constraint (`NOT x.p = 'v'`, where a miss returns every row) and any statement containing an optional match (where the row survives the miss); those two are the shapes in which an unmet constraint stops meaning "no rows", which is what makes the repair monotone over the arm it extends — it can only fire on a literal that had already emptied an answer. It costs no tokens: it edits a statement the arm already paid for, and the column index it needs is built once per store snapshot rather than once per question (`WeakMap`, so a rebuilt snapshot gets a rebuilt index). Switched on by `resolveValues`, measured by `llm-link-exemplar-mask-resolve` — the promoted arm plus this one rewrite. See [guide 64](guide/64-column-convention-fit.md).

**Capped column** — A column whose value scan hit its limit, named in `ValueOwners.capped`. Its silence is not evidence: "this value is not in `Actor.stageName`" is a claim about a column read to the end, and a capped column was not read to the end. **The refusal is scoped to the claim, not to the index** (round 326): the relink asks whether exactly one *other* column holds a value, which is answered by every column, so any capped column refuses it; the respell and the fit ask what *this* column holds, so only this column's coverage matters — and the respell's uniqueness is counted among the spellings this column holds. The first version refused the whole index, which was sound for the relink and silent for the other two: `fictional_character`'s `Character.name` holds 23,127 names, so the index was refused and no rewrite of any kind ran on that graph in any reading taken before round 326.

**Empty-result turn** — One more model call after a statement ran and returned no rows, on the graph path the `emptyRetry` option of `createGraphAsk`. It is a conversation, not a repair: the model sees its own reply, then the statement and the four causes of an empty result (a literal spelled differently from the store, a join whose keys do not compare, a condition stricter than the question, a group finer than the question asks). `diagnosed` names the causes and `blind` says only "write it again", so the pair separates what the feedback bought from a second attempt. Safe to enable — it is on by default since round 310 — in a way a prompt sentence is not: it can only fire on an answer the classifier had already refused, so no correct answer can reach it. `evidence.retry` reports whether it fired and whether it recovered, and a fired-but-not-recovered turn is what prices it.

**Aggregation scope** — Which entity a `WITH ... COUNT(...)` groups by. `WITH d, f, COUNT(DISTINCT c) WHERE n > 1` counts countries per film, so the filter can never pass on a question that asks about a director's films taken together. The schema cannot say which reading a question means and no rewrite can decide it, which is why the empty result — rather than a statement edit — is the signal that reaches the model.

**Replay** — Measuring a rewrite over the statements a paid run already produced, without a model call. A rewrite is a function from statement to statement and every artifact records the statement each case produced, so both versions can be executed against the same gold. Stronger than a fresh dispatch for this question rather than merely cheaper: a new dispatch is a new sample, so its difference from the old arm carries the endpoint's variance on top of the rewrite's effect, while a replay holds the model's output fixed and varies only the rewrite.

**Shipped recipe** — The arm the benchmark promoted, written where a caller can read it (`GRAPH_RECIPE` in `packages/ai/src/graph-recipe.ts`). It carries the thirteen options switches the arm resolves to plus the three coordinates that identify the prompt — the arm's name, how many worked examples it showed, and whether those examples were masked — and nothing else: the provider is the caller's, the examples come from the caller's corpus, and the store index is spelled in the library as passing `valueOwners` rather than as a boolean. Its job is to close a split: the gate decided what the *benchmark* ran, the library's defaults decided what the *product* ran, and the two were joined by a paragraph in a report. `test/graph-recipe-parity.test.ts` reads the ledger and requires the two to agree field by field, and `promote.ts --adopt` writes both, so a promotion is one command and a divergence is one red build. Its `emptyRetry` read `'off'` through round 328 — the pool reading that earned the default ran without the empty-result turn, and a recipe that switched it on would have shipped a combination nobody measured. Round 329 measured that combination (`llm-link-exemplar-mask-resolve-retry`, 80.88% against 79.22%) and the field moved to `'diagnosed'` by the same command. Round 364 measured the empty-answer arrow probe on top of it (`llm-link-exemplar-mask-resolve-retry-arrow`, 84.24% against 80.88%, 151 won and 72 lost, p = 1.31e-7) and the recipe gained `arrowProbe: true` the same way. Round 390 replayed the deterministic clause rewrites over the frozen statements and promoted `llm-link-exemplar-mask-resolve-retry-arrow-clauses` (85.90% against 84.24%, 44 won and 5 lost, net +39, p = 7.60e-9, zero additional tokens), adding `clauseNormaliser: true` the same way. Both fields are asker options: a caller must pass them to `createGraphAsk`, not only to the generator. See [guide 66](guide/66-shipping-the-measured-combination.md).

**Pre-flight probe** — One request, eight tokens, before a benchmark job pays for a corpus fetch and a graph load. It exists because round 327 learned the state of the endpoint at the expensive end: three concurrent wide-evidence jobs collapsed (78.69 → 55.74 → 0.82) and the serial retry answered nothing at all (1,098 of 366 questions `NL2C_E_LLM_UNAVAILABLE`), both refused by guards that fire at the end. The probe turns the same verdict into a failed step at minute one. It is a health check and not a reading: it records nothing, and it cannot promise the endpoint holds for the next hour — that is what the sample guard and the provider guard still do.

**Standard-error guard** — The rule that decides whether a promotion has *lost* anything, stated in standard errors rather than in percentage points (`GUARD_SIGMAS = 1.96` in `eval/graph/promote.ts`). A gate whose win bar is a material point of EX — 23 questions of 2,348, far outside the noise — cannot consistently refuse a 0.30pp loss, which on that denominator is 1.24σ and therefore invisible. The rule is symmetric on purpose: PSJS and executable are both guards, both answered at 95%, and a decline inside the noise is *printed* in the adoption sentence rather than ignored. It was written because the third column is measured on the **first pass's** statement, so an arm that adds a second turn has no channel to it — the gate was comparing a quantity the treatment could not change. See [guide 66](guide/66-shipping-the-measured-combination.md) and [benchmarks § round 329](benchmarks.md).

**Dialect quoting repair** — Rewriting a statement whose literals are escaped the way SQL escapes them (`'King''s Landing'`) into the escape this dialect defines (`'King\'s Landing'`), before any other rewrite reads a literal (`repairCypherQuoting` in `packages/ai/src/graph-repair.ts`). It is not an arm switch and has no control arm, because there is no arm under which the input is a statement: leaving it alone is a guaranteed engine error, and round 329 found eight of them among the eighteen refusals that decided a promotion. The scanner underneath it (`literalEnd`) reads a doubled quote as content only inside a literal that already has some, which is what keeps `['', '']` — two empty strings — from being joined into one value, and `literalValue` decodes both spellings so a column index can match a value that carries its own quote. The remaining gap is a value whose quote was never escaped at all (`'King's Landing'`): no scanner can tell where that literal ends, and it is recorded rather than guessed at.

**Rung** — One arm in `GRAPH_LADDER` (`eval/graph/ladder.ts`), i.e. one *code state* the pipeline passed through, ordered by construction rather than by score. The step between two rungs is computed by diffing `recipeOf`, so a step that changed three switches prints three switches (`llm` → `llm-link` reads `repair, trimIdentifiers, linkValues`) and cannot be attributed to the one mechanism its name mentions. A rung that read lower than the one below it stays where it is: the ladder prices mechanisms, and a mechanism that costs accuracy is a result, not an ordering mistake. See [guide 68](guide/68-what-each-mechanism-is-worth.md).

**Unpaired bound** — The `σ` column of the ladder: the two-proportion standard error with the pooled estimate, computed from the rates a pooled reading carries. It is an *upper* bound on the noise for two readings of the same questions, because it treats them as two independent samples; the readings are paired, and at 2,348 questions the difference is large — the empty-result turn is 1.42σ unpaired and p = 9.3 × 10⁻⁵ paired. It is printed anyway, and labelled, because the artifact holds rates and not per-question vectors: a paired test that the input cannot support is not a better number, it is an invented one.

**Paired count** — `{ against, won, lost }` on a ledger entry, or a list of them: how many questions the reading flipped, and in which direction, against the entry it names. It is a field rather than a sentence because a promotion is decided on it, and `merge.ts --against <dir> --against-name <entry>` produces it from two directories of shard artifacts — the same move `promote.ts --adopt` made for the default arm. The reference is by entry name, not by position, so a count cannot come to describe a different comparison when the ladder changes. **A count belongs to the artifact it was taken over, not to the arm**: round 330 read the same arm twice at the same EX and got 68/29 before the quoting repair and 60/21 after it, both +39 net, because eight questions flipped in each direction. That is why an entry can carry two counts — the step above it, and the re-read against the reading it replaced — and why the ladder prints the first in the step column and the second as a `re-read:` line.

**Additive paired counts** — the counts along a ladder add, because every rung is the same corpus, pass count and model. Round 330's artifact pairs against the rung below at 60/21 and, two rungs down against `pooled-mask-326`, at 106/21; the step it skips is 67/21, and `46 + 39 = 85 = 106 − 21` to the question. A ladder whose steps did not add would be separate comparisons sitting in one column rather than a decomposition.

**Host injection** — The protocol by which a generative-UI host hands `@agentix-e/nl2charts-openui` its own two factories (`defineComponent`, `createLibrary`) and receives the component table assembled into that host's library. It is named `host` (`HostLibraryInjection`, `createHostLibraryContract`, `hostAdapter`) because the module imports no framework; `react` / `createReactLibraryContract` remain as deprecated aliases of the *same* function object, so an existing React integration runs the same code. `hostAdapter(framework, injection)` records the host and branches on nothing, which is why a Vue, Svelte or Angular host needs no change here — only its own implementations of the five component specs.

**Cypher driver** — The two constructors (`Database`, `Connection`) and five methods an embedded openCypher binding exposes. It is the entire coupling between this repository and a graph engine: `createCypherEngine({ driver })` runs on any binding with that shape, and `loadCypherDriver(name)` loads one of the two names it knows (`ladybug` by default, `kuzu` for reproducing a measurement). The default is LadybugDB because Kùzu was archived in October 2025 after its company was acquired; an unmaintained native engine is a security decision, not a neutral one.

**Remote graph port** — A `GraphDbPort` or `OntologyDbPort` that speaks HTTP instead of opening a store: `cypherHttpPort` posts `{query}` to a Cypher endpoint (Neo4j's transactional shape or a plain `{columns, rows}`), `sparqlHttpPort` posts the statement with the SPARQL 1.1 Protocol's content types and reads the results format, N-Triples for `CONSTRUCT`/`DESCRIBE`. Both run the same read-only gate *before* building a request, so a refused statement produces zero traffic — a property the tests count rather than assert in prose.

**Optional driver** — A database binding declared under `optionalDependencies` and loaded with `import()` at first use. DuckDB, PostgreSQL, MySQL, Oxigraph and LadybugDB are all optional: installing `@agentix-e/nl2charts-node` installs none of them, importing it loads none of them, and a missing one refuses with `NL2C_E_ENGINE_UNAVAILABLE` and the package name to install. A product that hard-depends on five engines is a product whose install footprint decides which database you may use.

**Closed-form chart constraint** — A pure rewrite over a draft chart, its question and the field types that repairs a shape the model got wrong without another model call (`packages/chart/src/constraints.ts`). The registry `CHART_CONSTRAINTS` holds three: `count-group-color` adds a colour grouping column the question names and the bar-count chart left unused, `filter-literal-coercion` turns numeric strings inside a draft filter literal into numbers, and `mark-from-encoding` corrects a mark that contradicts the channel shape. `applyChartConstraints(chart, question, types, ids)` returns `{ chart, applied }` and reads no gold answer, so the same function scores the benchmark and ships in the product: `eval/nvbench2/constraints.ts` imports the registry rather than keeping a copy, and the shipped arm applies `SHIPPED_CHART_CONSTRAINTS = ['count-group-color']` after `withMirrors` on both the fresh and cached paths while the prompt and the answer store stay byte-identical. Round 391 confirmed it on four frozen nvBench 2.0 artifacts: +3.76pp on `deepseek-chat` dev, +2.70pp on `deepseek-reasoner` dev, +2.51pp on `deepseek-chat` test, +2.21pp on `deepseek-reasoner` test, every paired 95% CI above zero and the chart shape counts unchanged. See [benchmarks § round 391](benchmarks.md).

**Post-clause residual** — The failure census taken *after* a deterministic rewrite is promoted, rather than against the arm that preceded it. Round 391's `eval/graph/clause-residual.ts` (`pnpm bench:graph:clause-residual`) replays the promoted clause rewrites over the 2,348 frozen CypherBench statements and re-runs the `residualOf` census and candidate ceilings on what still fails: 331 failures with 217 structure, the largest open candidate at 7 net wins against the 24-win bar, so no arm is pre-registered. It labels closed levers (`statement-recovery` → `error-rewrite`, `question-conditioned-path-block` → `two-hop-path-block`) so the same rewrite cannot be dispatched twice, and reads frozen shards without a single model call. See [benchmarks § round 391](benchmarks.md).

**Residual bucket census** — A close reading of the questions a frozen arm still fails, assigning each failure to the chart face that differs from the nearest gold answer after normalisation (`mark`, `channel`, `field`, `aggregate`, `encoding-option`, `filter`, `other`, `unparseable`), so the next candidate can be aimed at the largest bucket instead of guessed. `eval/nvbench2/residual.ts` (`pnpm bench:nvbench2:residual`) runs it over the four frozen nvBench 2.0 artifacts after the shipped chart constraints: round 392 leaves 314/322/349/365 failures led by `field` (101–158) and `channel` (69–80), with `mark` and `filter` next. It also prices gold-free closed-form candidates on the same artifacts with a paired bootstrap and a shape check; no candidate in round 392 reaches the dev +2.0pp separated bar, so the verdict is `no-new-arm`. See [benchmarks § round 392](benchmarks.md).

**Closed-form headroom class** — An upper bound on how many residual failures one gold-free rewrite could fix, counted before any model is called, and flagged `closedForm = true` only when the edit follows from the statement, the question and the schema alone. `eval/graph/clause-headroom.ts` (`pnpm bench:graph:clause-headroom`) applies it to the 252 CypherBench statements that remain `structure` after the shipped clause normaliser: the closed-form classes (`order-limit-trim` 5, `variable-length-guard` 3, `aggregate-rewrite` 2) sit far below the 24-net-win bar, while the only classes above it (`with-grouping` 39, `direction-normalise` 41) need the gold grouping or are already a shipped rewrite. A round pre-registers a candidate only when exactly one closed-form class clears the bar. See [benchmarks § round 392](benchmarks.md).

**Field/channel decidability census** — A zero-call reading of the two largest Text2Viz residual buckets that asks whether a gold-free rule could decide the mismatch at all: for each `field` failure whether both columns exist in the schema and whether the question names them (`gold named only`, `pred named only`, `both`, `neither`), and for each `channel` failure which channel is missing or extra over the chart mark. `eval/nvbench2/field-channel.ts` (`pnpm bench:nvbench2:field-channel`) runs it over the four frozen nvBench 2.0 artifacts: the strict lexical ceiling is 1–10 questions per arm, so the three priced candidates (`rect-count-color-any`, `arc-drop-duplicate-theta`, `named-column-preference`) stay below the dev +2.0pp bar and the verdict is `no-new-arm`. See [benchmarks § round 393](benchmarks.md).

**Loss-risk-adjusted literal headroom** — The net upper bound of a gold-free literal rewrite, counted as questions the rewrite would repair minus *passing* questions whose statement the same rewrite would move away from the human query. `eval/graph/constant-headroom.ts` (`pnpm bench:graph:constant-headroom`) applies it to the 81 post-normaliser CypherBench `constant` failures across eight schema-grounded literal families (River/Lake/Ocean/Genre/FictionalUniverse/Industry/Country spellings and `.year` extraction): the best single family (`genre-film-suffix`) nets +13 against the 24-net-win bar and the union nets −32 because 79 passing questions would break; the verdict is `no-preregistration`. See [benchmarks § round 393](benchmarks.md).


**Mark/filter decidability census** — A zero-call reading of the two Text2Viz residual buckets after `field` and `channel`: for each `mark` failure whether the prediction is a bar, whether the mark is the only differing face, and whether the question names the gold mark at all; for each `filter` failure whether the filter is missing, extra, on another field, a different operator, a numeric-string literal or a genuinely different value. `eval/nvbench2/mark-filter.ts` (`pnpm bench:nvbench2:mark-filter`) runs it over the four frozen nvBench 2.0 artifacts: the mark is the only differing face in 2–7 questions per arm with 0–2 explicit mark words, and the five priced candidates peak at +0.39pp, below the dev +2.0pp bar, so the verdict is `no-new-arm`. See [benchmarks § round 394](benchmarks.md).

**Syntax loss-risk headroom** — A model-free, engine-free upper bound on a gold-free query rewrite: the failing statements it would touch minus the *equal* statements it would also touch, compared against the domain's net-win bar. `eval/text2sparql/structure.ts` (`pnpm bench:sparql:structure`) applies it to the 347 frozen Spider4SPARQL failures, all already mapped to the five closed replay levers: the structural axes for label completion, language tags and date filters are empty, and the three priced rewrites (`limit-from-superlative` −2, `drop-count-distinct` −33, `year-boundary-filter` 0) sit below the 11-net-win bar, so the verdict is `no-preregistration`. See [benchmarks § round 394](benchmarks.md).

**Tail residual ceiling** — The share of a split held by one residual bucket, which is the most F1@3 a candidate confined to that bucket can gain: `bucket / questions × 100` percentage points. `eval/nvbench2/tail-residual.ts` (`pnpm bench:nvbench2:tail-residual`) prints it for the last three Text2Viz residual faces (`aggregate`, `encoding-option`, `unparseable`) on the four frozen nvBench 2.0 artifacts. Every dev ceiling is 0.80–1.73pp, below the +2.0pp dev bar, so even an oracle confined to one tail bucket could not pre-register an arm; the four priced candidates peak at +0.11pp and the verdict is `no-new-arm`. The tool also separates `unparseable` into empty predictions and unusable golds and records the artifact's failed and truncated call counts: `reasoner-test` has 97 empty predictions from 67 failed calls and 30 truncations, which is an artifact-quality confound rather than a chart mechanism. See [benchmarks § round 395](benchmarks.md).

**Semantic residual structural agreement** — The share of failing statements whose structural feature vector (class assertions, aggregate, GROUP BY/ORDER BY/LIMIT, DISTINCT, FILTER, subquery, UNION, OPTIONAL, prefix, language tag, label, date function) is identical to their gold query. `eval/text2sparql/semantics.ts` (`pnpm bench:sparql:semantics`) computes it over the 347 frozen Spider4SPARQL failures: 171 (49.3%) are structurally identical to gold, so they are entity, join or literal-content errors no syntax rewrite can reach. The largest single-axis mismatch is `filter` on 36 questions, which would require synthesizing the filter value (not gold-free); the remaining axes are already closed levers. Verdict `no-mechanism`. The cross-check also fixed a detector bug: the `class-assertion` regex did not accept default-prefix `a :Class`, correcting round 394's feature count from 340/666 to 345/686 (axis 7/21 to 2/1) with all candidate prices and verdicts unchanged. See [benchmarks § round 395](benchmarks.md).

**Over-asked floor and ceiling** — What an nvBench 2.0 arm's mean becomes when its dropped rows are restored to the denominator: because the judge averages one bounded score per question, a reported mean over `scored` questions rescales to `reported × scored / asked` with dropped rows as zeros (floor) and to `(reported × scored + missing) / asked` if every dropped row had been a perfect answer (ceiling). `eval/nvbench2/reliability.ts` (`pnpm bench:nvbench2:reliability`) computes both for the four frozen artifacts. `reasoner-test` reports F1@3 33.50% over 684 scored of 751 asked (67 failed rows absent), which rescales to a 30.51% floor and a 39.43% ceiling; the other three arms are measurements with zero missing rows. A future artifact also carries `failureCodes` (the error code of each failed call, or `unknown`) beside `failed` so a floor can be attributed without re-running. Verdict `re-dispatch` names only the arm with missing rows. See [benchmarks § round 396](benchmarks.md).

**Per-attempt deadline** — One `AbortController` and one timer per HTTP attempt inside `createHttpProvider`, rather than one armed before the retry loop. A timeout is a transport fault of the current attempt: it is retried like a 429 on a fresh deadline, while the caller's own abort signal is final and never retried. `timeoutMs: 0` disables the deadline. Before this, the first 60-second deadline left the shared controller aborted, so every retry failed immediately and 67 slow reasoning calls became a floor in a published arm. See [benchmarks § round 396](benchmarks.md).

**Scoped re-ask** — The `--only` option of `eval/nvbench2/arm.ts` (and the `only` input of `nvbench2-arm.yml`): a comma-separated, 0-based list of question indices that asks only those rows instead of the split. The list is sorted, de-duplicated, refused on any token that is not a non-negative integer and refused when an index is not in the split; `pendingOf` prices only the scoped rows and the artifact records `only` beside `maxTokens`. It exists so a sparse hole in a frozen arm can be filled without buying the whole split again after the answer cache has expired. See [benchmarks § round 397](benchmarks.md).

**Artifact repair merge** — `eval/nvbench2/repair.ts` (`pnpm bench:nvbench2:repair`) merges a scoped patch artifact into a frozen base and rescours the full split: it requires the same instrument (model, split, k, ask, prompt version, rules), refuses a patch asked with constraints already applied, checks the base digest and row alignment, requires the patch scope to equal the base's empty rows, applies the shipped constraints once to every merged row and writes a complete artifact with 751-row `perQuestion` and `reading`. On `reasoner-test` it turns 97 re-asked rows into a 751/751 measurement at F1@3 36.54% (0 failed, 1 truncated). See [benchmarks § round 397](benchmarks.md).

**Corpus mirror fallback** — The fetch path of `eval/nvbench2/fetch.mjs`: each pinned artifact is downloaded from the jsDelivr CDN mirror and then from `raw.githubusercontent.com`, verifying byte count and sha256 per host and reporting every refusal when none serves the bytes. It was added after a dispatched arm failed with a 403 from jsDelivr for `database_csv.zip` before making any model call. See [benchmarks § round 397](benchmarks.md).

**Merged artifact cost** — The spend of both dispatches that produced a repaired nvBench 2.0 artifact: the frozen base's recorded cost plus the scoped patch's cost, summed per call and token, with `yuan` present only when at least one side priced its run. `eval/nvbench2/repair.ts` records the components as `repair.base.cost` and `repair.patch.cost`; on `reasoner-test` the merged cost is ¥14.184804 (base ¥11.834536 + patch ¥2.350268) over 848 calls. See [benchmarks § round 398](benchmarks.md).

**Post-repair residual census** — The zero-call residual bucket survey and candidate pricing re-run on the repaired four-arm nvBench 2.0 set after the scoped re-ask replaced `reasoner-test`'s floor with a 751/751 measurement: 314/322/349/323 failures, buckets led by `field` and `channel`, every survey verdict still `no-new-arm` because no candidate clears the dev +2.0pp bar. See [benchmarks § round 398](benchmarks.md).

**Seven-graph clause replay** — The complete `bench:graph:clause-replay` run over all seven CypherBench graphs on a `neo4j:5.26-community` store loaded through `eval/graph/load.ts`: 234 rewritten statements, 1,978 -> 2,017 (net +39, p = 7.597e-9), every per-graph count identical to round 390, feeding the post-clause residual sub-census (331 failures, open ceilings <= 7 against a 24-net-win bar, verdict `no-preregistration`). See [benchmarks § round 398](benchmarks.md).

**Embedding index identity** — Every explicit `index` in an OpenAI-compatible embeddings reply must be an integer in `0..expectedCount-1` with no duplicate, or `parseEmbeddingBody` rejects the batch; only a missing index is filled from record position. This prevents a malformed vendor reply from passing the count check and attaching a vector to a text it was never computed for. A declared `dimensions` option must also match the returned vector width. See [benchmarks § round 399](benchmarks.md).

**Zero-call failure-shape census** — The round-399 dissection of the shipped arms' failures without a model call: BIRD dev 522 failures split into values 265, row-count 121, empty 57, column-count 51 and error 28 (every deterministic rewrite below the 16-question bar, nine mechanisms inadmissible, no pre-registration); Spider4SPARQL 347 failing statements with all deterministic rules loss-making and `no-mechanism`; CypherBench seven-graph post-normaliser 331 failures with only non-closed-form classes above the 24-net-win bar. See [benchmarks § round 399](benchmarks.md).

**Usability parity protocol** — The cross-arm comparison contract in `eval/ux/parity.ts` (`pnpm bench:ux:parity`): six metrics (answer correctness, steps, tool calls, retries, failure paths, latency) with one definition each, a SHA-256 fingerprint of fixture SQL and question set plus dataset, model and turn budget, canonical arm receipts whose summary is recomputed and checked, and an offline scripted arm collected through the real MCP host at zero cost. An arm whose latency basis, fingerprint or probe set differs is `not-comparable`; with no external receipt the comparison is `not-comparable` with reason `reference-arm-absent`. See [benchmarks § round 400](benchmarks.md).

**Parity claim gate** — The rule that `compareArms` never asserts superiority: it returns deltas and an eligibility verdict (`runs-below-minimum` below three runs per arm, any dimension worse than the reference, or no metric strictly better), sets `eligible` true only when none of those apply, and keeps `claim: none` regardless so promotion to a public claim remains an explicit reviewed step. See [benchmarks § round 400](benchmarks.md).

**Card width sweep** — The zero-call scan in `eval/bird/card-sweep.ts` (`pnpm bench:bird:card-sweep`) of column-line budgets between the shipped 40 and the measured 400 over BIRD dev: per width it reports tables/columns printed, hidden gold tables and columns over questions, estimated card tokens and their share of the artifact's mean prompt, and the smallest safe width. On the canonical `macsql-prompt` artifact 160 lines is the first width hiding nothing, saving 31.66 tokens a question (0.86% of the prompt) against 400 lines. Round 406 corrected the bill arithmetic: the card precedes the question and sits inside the cached prefix, so the bill-bearing saving has a **floor of 0%** and an uncached **ceiling of 9.99%** (cached share 95.05%); the round-405 `card-lines-160` dispatch confirmed the floor (a 37-token prompt cut lost 48 cached tokens and raised bill-bearing by 12). The sweep is a pre-price that needs a paired accuracy run before any default could move. See [benchmarks § round 400](benchmarks.md) and [§ round 406](benchmarks.md).

**Live parity arm** — A canonical end-to-end arm receipt filed from `eval/ux/live.ts` output by `pnpm bench:ux:parity --from-live … --dataset … --max-turns …`: `armFromLiveReceipt` validates the live reading's instrument, dataset, model, question set and probes before copying its records, records `latencyBasis: end-to-end` at `runs: 1`, and `ux-live.yml` uploads the receipt as a `ux-parity-arm` artifact. On round 401 `ux-orders` read 11/12 correct (12 steps, 0 retries, median 2,260 ms, p95 3,746 ms) and `ux-tickets` 9/9 (10 steps, 1 retry, median 2,614 ms, p95 4,207 ms), both validated with `comparison: not-comparable (reference-arm-absent)` and `claim: none`. See [benchmarks § round 401](benchmarks.md).

**Card line lever** — The optional `cardLines` field on `Arm` in `eval/bird/run.ts`, which overrides the shipped 400-line schema card for that arm alone (absent leaves the prompt byte-identical). The pre-registered on-demand arm `card-lines-160` is one lever from `macsql-prompt`, set to the smallest width the round-400 sweep found hiding no gold table or column, with a non-inferiority accuracy bar (−1.0pp lower bound) and a strictly lower bill-bearing cost; its dry-run spend quote was ¥5.36 against the ¥10 budget; the owner approved the ceiling and round 405 dispatched it (run `50228891544`): 988/1,532 = 64.49% against 997/1,532 = 65.08%, −0.59pp (CI [−1.60, +0.43], p = 0.3135), bill-bearing 412 -> 424 (1.03x), so accuracy and cost bars failed and the lever retired into closed-levers with no second arm. See [benchmarks § round 401](benchmarks.md) and [§ round 405](benchmarks.md).

**Multi-run parity reading** — The fold of several single-run arm receipts of one arm into one reading by `aggregateArms` (`pnpm bench:ux:parity --from-arms a.json,b.json,c.json --dataset …`): every ledger metric carries its mean, min, max and population standard deviation across runs, the receipt refuses a folded receipt or a mixed fingerprint, and `compareMultiRun` applies the same `claim: none` gate with `runs-below-minimum` at three runs per arm. On round 402 the three-run `ux-orders` arm read accuracy 94.45% ± 3.93 (median latency 2,170.67 ms; p95 3,879 ms) and `ux-tickets` 96.30% ± 5.24 (median 2,389 ms; p95 4,835.67 ms), both `not-comparable (reference-arm-absent)`. See [benchmarks § round 402](benchmarks.md).

**DeepEye-SQL overlap** — A zero-call comparison (`pnpm bench:bird:deepeye`, `eval/bird/deepeye.ts`) that executes DeepEye-SQL's released BIRD dev predictions against the same SQLite oracle as this harness and joins them with the frozen `macsql-prompt` artifact. Round 402 measured 1,141/1,532 = 74.48% EX (claimed 74.5) against our frozen 997/1,532: 944 both correct, 197 DeepEye-only, 53 ours-only, 338 both wrong; 160 of the 197 wins (81.2%) are `predicate` or `table-set` grounding failures. See [benchmarks § round 402](benchmarks.md).

**Refusal judge replay** — The zero-call re-judge in `eval/ux/refusal-replay.ts` (`pnpm bench:ux:refusal-replay`) of frozen `ux-live` readings under a pre-registered candidate refusal predicate (`refusal-v2-candidate`), scoped to refusal-gold questions only and refused if any stored verdict no longer matches the v1 judge. On the six frozen readings it moved refusal correct 5 -> 6 and overall 60/63 (95.24%) -> 61/63 (96.83%) with one changed record, zero regressions and 98.41% agreement; stored verdicts and protocol version are unchanged. See [benchmarks § round 403](benchmarks.md).

**Grounding ceiling** — The zero-call pricing in `eval/bird/grounding-ceiling.ts` (`pnpm bench:bird:grounding-ceiling`) of single-call Text2SQL grounding mechanisms against the DeepEye overlap residual (160 of 197 DeepEye-only wins in `predicate`/`table-set`), mapping each mechanism to the closed-lever registry entry that owns its axis and refusing stale citations. On the round-402 artifact all six candidates are `inadmissible` (closed lever or multi-call blocker) and the decision is `no-new-arm`. See [benchmarks § round 403](benchmarks.md).

**Competitor axis audit** — A zero-call audit (`eval/bird/agentar.ts`, `eval/nvbench2/stepnvis.ts`) that records a competitor's published claim, call budget, training requirements and release status, maps each published ablation axis to the closed-lever registry, and returns `no-new-arm` when every axis is measured-closed or training-dependent. It refuses a lever citation the registry does not hold and never executes a competitor. See [benchmarks § round 404](benchmarks.md).

**Refusal judge adoption decision** — The owner-facing table (`readings/404/ux-refusal-v2-decision-404.json`) that compares keeping the v1 refusal judge (60/63 = 95.24%) with adopting `refusal-v2-candidate` (61/63 = 96.83%, one recovered record, zero regressions, protocol version bump). The default is `keep-v1`; adoption is never automatic. See [benchmarks § round 404](benchmarks.md).

**Card-lines-160 verdict** — The pre-registered verdict for the 160-line schema card, written as arithmetic in `eval/bird/card-verdict.ts` (`pnpm bench:bird:card-verdict --artifact … --baseline … --out …`). It reads the challenger artifact and the frozen incumbent artifact, refuses any unpaired id set, counts wins/losses, computes the paired 95% Wald interval and exact McNemar p, prices calls, prompt ratio, bill-bearing `(prompt − cached) + completion`, cached-share drop and the four failure-shape deltas, and returns `confirm` (action `second-confirming-dispatch`), `close` (action `close-lever`) or `unreadable` (action `fix-artifact`). On run `50228891544` it read close: −0.59pp with CI [−1.60, +0.43], p = 0.3135, bill-bearing 412 -> 424 (1.03x) and shape bar passed, retiring `card-lines-160` into closed-levers. See [benchmarks § round 405](benchmarks.md).

**Refusal judge v2** — The adopted refusal-only judge in `eval/ux/gold.ts`: four literal paraphrase classes (`numeric-absence`, `text-label`, `text-label-column`, `nothing-to-aggregate`) added on top of the v1 refusal phrases while still requiring the column to be named and still rejecting numeric claims and missing-column answers. `REFUSAL_JUDGE_VERSION` is `refusal-v2`, `judgeAnswerV1` preserves the archived v1 rule, and `PARITY_PROTOCOL_VERSION` is 2; `pnpm bench:ux:parity --from-live … --rejudge` migrates stored receipts and refuses a verdict matching neither judge. On the six frozen live readings it moved combined accuracy 60/63 (95.24%) -> 61/63 (96.83%), `ux-tickets` to 100% ± 0, with one changed record, zero regressions and `claim: none`. See [benchmarks § round 405](benchmarks.md).

**Documentation import check** — `test/docs-imports.test.ts`: reads the `exports` maps of every `packages/*/package.json`, resolves every `@agentix-e/…` import in `docs/USAGE.md`, `docs/architecture.md`, `docs/glossary.md`, `docs/guide/*.md` and `docs/runbooks/*.md` through the longest matching subpath, verifies each named import is exported by the mapped source file, and rejects the non-existent bare root package. Round 405 fixed five specifiers it caught (guides 13/14, 64, 70 and USAGE). See [benchmarks § round 405](benchmarks.md).

**Bill-bearing floor and ceiling** — The two bounds on what removing a token from a prompt can save in the freshness bill (`prompt - cached + completion`). A token inside the cached prefix is counted as cached, so cutting it leaves bill-bearing unchanged (floor 0%); only an uncached token lowers bill-bearing by its count (ceiling). `eval/bird/card-sweep.ts` reports both bounds (`shareOfBillBearingPercentFloor`, `shareOfBillBearingPercentCeiling`), `cachedSharePercent` and `cachedPrefixPresent`, and never publishes the ceiling as an expectation. See [benchmarks § round 406](benchmarks.md).

**Tail audit** — The zero-call instrument `eval/bird/tail.ts` (`pnpm bench:bird:tail --artifact … --arm macsql-prompt`) that cuts each template prompt into its cached prefix, live question, evidence, closing instruction, user lead and echoed user question, and allocates the artifact's metered miss over the uncached tail. On the shipped dev artifact (1,532 cases) the prefix is 94.32% of estimated prompt tokens and 95.05% of the prompt was cached; 53.34% of the 121.26 estimated tail tokens are fixed closing/lead text or the echoed question, worth at most 97.61 bill-bearing tokens a case (30.79% of 317) — a ceiling that needs a pre-registered paired run before any arm could test it. See [benchmarks § round 406](benchmarks.md).

**Protocol-version validation option** — `validateArmReading(raw, { protocolVersion })` and `validateMultiRunReading(raw, { protocolVersion })` in `eval/ux/parity.ts` re-validate an archived receipt under the protocol version it was written for (default: the current version). Comparisons still validate against the current version only, so v1 and v2 receipts cannot be mixed. Round 406 used it to audit 16 archived receipts and 6 live readings: all pass under their own version, all v1 receipts are refused by v2, all v1 live verdicts match `judgeAnswerV1` (63/63), and v2 differs on exactly `t09-average-priority`. See [benchmarks § round 406](benchmarks.md).

**Tail candidate arm** — An on-demand arm in `eval/bird/run.ts` that changes one lever on the
shipped prompt's billable tail and is priced without a call by `eval/bird/tail.ts`
(`TAIL_CANDIDATES`, `tailCandidateOf`, `verifyTailTransform`, `estimateTailCandidate`): the
candidate is rendered with `cacheIdMessages`, priced from its parent's metered ledger, and every
question's rendered prompt must match the declared transform byte for byte. Round 407 registers
`tail-user-lead` and `tail-closing-first` as one-lever arms on `macsql-prompt` (1,532/1,532
transforms verified each), with a non-inferiority accuracy bar, a strictly lower bill-bearing bar
and a ¥5.36 ceiling quote; neither is dispatched. See [benchmarks § round 407](benchmarks.md).

**Prompt tail options** — The opt-in `PromptOptions` fields `userLeadOnly` and `closingFirst`
(`packages/ai/src/pipeline.ts`, `template.ts`) that act on a template prompt's uncached tail:
`userLeadOnly` sends only the fixed user lead so the question is not repeated after the cached
prefix (requires a template prompt and `linking: false`), and `closingFirst` renders the closing
instruction before `【Question】` so the prefix cache serves it, keeping the same characters and
length. Absent, the request is byte-identical to the shipped prompt; either option without a
template throws. See [guide § natural language](guide/05-natural-language.md) and
[benchmarks § round 407](benchmarks.md).

**Paired verdict engine** — The shared arithmetic in `eval/bird/paired-verdict.ts` that turns two
artifacts into `confirm`, `close` or `unreadable`: pairs cases by question id and refuses an
unpaired set, computes the paired 95% interval and exact McNemar p, checks calls, prompt ratio
(with optional tokenisation slack), bill-bearing `(prompt − cached) + completion`, cached-share
drop and the four failure-shape deltas, and returns the per-bar detail. Both the card-width
verdict (`card-verdict.ts`) and the tail candidate verdict (`tail-verdict.ts`) supply only arm
names, lever and bars, so the two verdicts cannot drift. See [benchmarks § round 408](benchmarks.md).

**Tail candidate verdict** — The pre-registered verdict for the two billable-tail candidates,
written as arithmetic in `eval/bird/tail-verdict.ts`
(`pnpm bench:bird:tail-verdict --artifact … --baseline … --right tail-user-lead|tail-closing-first --out …`).
It uses the shared paired verdict engine with the round-407 bars (paired lower bound ≥ −1.0pp,
one call a case, prompt ≤ 1.00x with one token of tokenisation slack for `tail-closing-first`
and none for `tail-user-lead`, bill-bearing strictly < 1.00x, cached-share drop ≤ 0.5pp, each
failure shape ≤ 1.0pp) and returns `confirm` / `close` / `unreadable`. Tests exercise the
arithmetic on synthetic paired artifacts (`test/bird-tail-verdict.test.ts`) and keep the frozen
`card-lines-160` verdict equal to its recorded reading; neither candidate is dispatched. See
[benchmarks § round 408](benchmarks.md).

**Conditional combination gate** — The zero-call contract in `eval/bird/tail.ts`
(`TAIL_COMBINATION`, `tailCombinationGate`, `estimateTailCombination`, `verifyCombinedTransform`)
for the two-lever tail combination `tail-user-lead-closing-first` (`userLeadOnly` + `closingFirst`
on `macsql-prompt`). It is designed but `registered: false` and `dispatchable: false`: no arm
entry exists and `resolveArm` refuses it. The gate opens only after both single-lever candidates
confirmed twice; the ceiling is the sum of the two disjoint sections (87.05 bill tokens/case,
27.46% of 317), with an estimated bill band of 229.95 (moved closing cached) to 281.26 (not
cached), and 1,532/1,532 combined transforms verified. See [benchmarks § round 409](benchmarks.md).

**User lead ceiling** — The last fixed section of the billable tail: the user-turn lead
`Use the schema above.\n` (22 characters, 7 estimated tokens, identical on 1,532/1,532 shipped dev
questions) allocates 10.56 bill tokens a case (3.33% of 317). It cannot enter the shared prefix
cache because the user turn follows the per-question question, and dropping or shrinking it
changes the multi-provider chat contract; the round-409 audit records it as protocol-necessary
with no arm and no default change. See [benchmarks § round 409](benchmarks.md).

**Coverage reading tool** — `tools/coverage-reading.mjs`, the read-only builder and checker for a
round's coverage reading. It aggregates `main` from `coverage/coverage-summary.json` (package
entries only) and `eval` from `coverage-eval/coverage-summary.json` (eval entries only), records
`threshold: 95` and the source summary in each block, and refuses a summary or a reading that mixes
the two scopes, omits or lowers the threshold, or drifts from the measured counts. Percentages
truncate to two decimals like vitest. See [benchmarks § round 410](benchmarks.md).

**Pairwise reasoning contract** — The strong-model branch of `chooseCandidatePairwise` in
`packages/ai/src/select.ts`: when the provider declares `capabilities.thinksAloud`, it sends the
think-first instruction and reads the answer from the final non-empty line through the selector's
shared `parseReasonedChoice`; the default chat instruction and prompt stay byte-identical. Paired
with the custom-`EmbeddingProvider` count guard in `columnRecall.ts` (`embedding: provider returned
N vectors for M texts`), these were the two contract gaps closed by the round-410 audit. See
[benchmarks § round 410](benchmarks.md).

**Legacy coverage audit** — The read-only mode of `tools/coverage-reading.mjs`
(`--legacy-audit <path…>` / `auditLegacyReadings`) that runs the current checker against
pre-round-410 coverage readings and records what they lack without rewriting them. It reports
`missingThreshold` and `missingSource` per block, the `main-mirrors-eval` signature (the `main`
block's four percentages equal the file's own `eval` percentages, which identifies the
round-406–408 mix-up without historical summaries), and the checker's refusal problems. The
round-411 receipt (`readings/411/legacy-coverage-audit-411.json`) records 4 of 4 refused and 0
accepted. See [benchmarks § round 411](benchmarks.md).

**Provider-agnostic contract pin** — The round-411 tests that hold a hand-written
`LlmProvider` to the library's contract: `withCallCounter` preserves declared `capabilities` by
identity and omits the property when undeclared, `omitted()` counts dropped request parameters
per answer, and a provider with no capabilities and no usage completes a full `createPipeline`
run while being metered as one `unbilled` call rather than zero cost. See
[benchmarks § round 411](benchmarks.md).

**Shipment manifest** — `eval/shipment-manifest.json`, generated and checked by
`tools/shipment-manifest.ts`: the single record that names each of the four domains' shipped
combinations (`SHIPPED_SQL`, `GRAPH_RECIPE`, the `createGraphAsk` defaults, and
`SHIPPED_CHART_CONSTRAINTS`), the evidence ledger they come from, and the SHA-256 of each exact
product declaration literal and ledger. `--check` refuses any difference from a fresh rebuild and
any selection that disagrees with the product; see [benchmarks § round 412](benchmarks.md).

**Cost-normalized score** — The manifest's deterministic selection score,
`accuracyPercent / (costPerCase / costScale)`, where `costScale` is 1000 for tokens per case
(points per 1,000 bill tokens) and 1 for CNY per case (points per CNY). Comparable only inside
one domain on one denominator; a zero-cost arm records `normalizedScore: null` and
`zeroCost: true` instead of an infinite value. See [benchmarks § round 412](benchmarks.md).

**Literal digest contract** — The byte-level check that hashes the exact source slice of a shipped
declaration (`SHIPPED_SQL`, `GRAPH_RECIPE`, `SHIPPED_CHART_CONSTRAINTS`, the `createGraphAsk`
default lines) and compares it, and the evidence ledger hashes, against the stored manifest. A
source or ledger edit without regenerating the manifest makes `gate:shipment-manifest` fail and
names the differing path. See [benchmarks § round 412](benchmarks.md).

**Pre-arm register** — `eval/prearms/designs.json`, validated by `eval/prearms/register.ts`
(`tsx eval/prearms/register.ts --check`, wired into `gate:all`): the cross-domain record of
remaining training-free competitor mechanisms (DeepEye tool-chain revision, Agentar scaled
selection, CypherGuard grounding repair, SchemaForge counterfactual verifier, VisCoder
execution repair, Step-NL2VIS Step-DPO) with mapped closed levers, derived net-win bars,
zero-call ceilings, computed cost ceilings and zero approved or dispatched arms. The report's
decision is `no-dispatch`; see [benchmarks § round 413](benchmarks.md).

**Zero-call ceiling** — The largest reach or gain a candidate mechanism could deliver before any
model call, measured over a frozen failure census. In the pre-arm register it is either a net-win
count against the `ceil(n * minDeltaPp / 100)` bar or a pp gain against the bar; a below-bar
ceiling retires the candidate without spending, while a candidate with no ceiling yet stays
blocked. See [benchmarks § round 413](benchmarks.md).

**Candidate cost ceiling** — The projected CNY cost of a candidate paid arm recomputed from a
measured token basis (`billOf` on the price table) or a measured arm bill, scaled by the
candidate's call budget and the shared 1.5 safety multiple, then rounded up to the cent. The
pre-arm register refuses a candidate whose price model, call budget or denominator is malformed
or whose cost basis has no price row. See [benchmarks § round 413](benchmarks.md).

**Shipment anchor** — One domain's winning shipment reading rebuilt from its own manifest
candidate row: `correct / total` rounded to two decimals, the cost unit and value, and the
cost-normalized score `accuracyPercent / (costValue / costScale)`, with `null` for a zero-cost
winner. `loadShipmentAnchors` in `eval/prearms/register.ts` refuses any manifest field, gate,
winner or printed score that does not survive its own arithmetic; see
[benchmarks § round 414](benchmarks.md).

**Evidence digest pin** — The `evidenceSha256` map beside a pre-arm candidate's evidence list,
one lowercase 64-hex SHA-256 per cited repository file. Validation recomputes the digest from
bytes and refuses a missing, extra, malformed or drifted entry, so a silently edited evidence
file cannot leave a stale design passing the gate. See [benchmarks § round 414](benchmarks.md).

**Manifest denominator alignment** — The rule that a register bar may be equated to a shipment
manifest winner total only when both read the same ledger (BIRD 1,532, CypherBench 2,348,
Spider4SPARQL 1,034). The Text2Viz manifest anchors the 1,470-row Text2Vis baseline while the
register bar is nvBench 2.0 dev 750, so the two populations are never conflated. See
[benchmarks § round 414](benchmarks.md).

**Endpoint completion drift** — The change in completion-token usage of an unchanged prompt
against an unchanged model alias between two dates. The canonical `macsql-prompt` dev artifact
(run `44991167518`) reported completion 134 tokens a case, while the same prompt measured
229 / 228 on 2026-12-15 / 2026-12-16 under the same `deepseek-chat` alias served as
`deepseek-flash`; the three-probe base fingerprint (10 completion tokens) did not move. A cost
bar written against a frozen completion ledger therefore mixes the lever with drift, which is why
round 415 replayed both tail verdicts against a same-window baseline; see
[benchmarks § round 415](benchmarks.md).

**Retired tail lever** — One of `tail-user-lead` (`userLeadOnly`) or `tail-closing-first`
(`closingFirst`) after the round-415 owner-approved dispatch. Both returned `close` on the
pre-registered accuracy, cost and shape bars against both the canonical and the same-window
baseline and were retired into closed-levers with no second arm; see
[benchmarks § round 415](benchmarks.md).

**Baseline freshness gate** — The pre-bar checks in `eval/bird/paired-verdict.ts` that refuse to
price a challenger against a baseline from another window, another model or a drifted completion
ledger. `generatedAt` must sit within 14 days, `model` and `servedModels` must agree, and the
same-arm ledger `eval/baseline/bird-freshness.json` must not differ by more than 10 completion
tokens a case; failures return `unreadable` / `fix-artifact` with named problems
(`stale-baseline`, `stale-completion-baseline`, `model-mismatch`, `served-model-drift`). See
[benchmarks § round 416](benchmarks.md).

**Completion ledger drift** — A completion-token change of more than ten tokens a case between a
baseline artifact and the newest same-arm reading with identical prompt and cached tokens. The
gate names it `stale-completion-baseline` and asks for a same-window baseline instead of charging
the challenger for the endpoint's change. See [benchmarks § round 416](benchmarks.md).

**Freshness ledger ordering** — The rule that the newest same-arm reading is chosen by parsed
date, undated rows older than dated ones, with file order breaking ties. Both
`eval/bird/freshness.ts` and the `eval/bird/paired-verdict.ts` freshness gate apply it, so the
spend-basis check and a verdict can never name different "latest" readings. See
[benchmarks § round 417](benchmarks.md).

**Unknown-run baseline refusal** — The freshness-gate problem `freshness-baseline-run-unknown`
returned with `unreadable` / `fix-artifact` when a freshness ledger is supplied but the baseline
artifact carries no `provenance.run`; without a run the same-arm completion ledger cannot be
matched, so the pair is refused instead of skipping the check. See
[benchmarks § round 417](benchmarks.md).

**Freshness ledger identity** — The rule that a same-arm freshness ledger declaring a `model` or
`served` set must match the sorted model and served-model names on both artifacts; a different
name is `freshness-ledger-model-mismatch` / `freshness-ledger-served-mismatch`, a missing
artifact record is `…-unverified`, and a malformed value is `freshness-ledger-unreadable`. The
ledger audit also checks the spend row's `arm` and `served` fields against the ledger. See
[benchmarks § round 418](benchmarks.md).

**Duplicate ledger run** — The problem `freshness-ledger-duplicate-run` returned when a same-arm
ledger lists the same run id more than once (or the audit's `the freshness ledger names run …
more than once`). A duplicate row would let a lookup hide one completion count behind another,
so the ledger is refused before any drift or cost bar is read. See
[benchmarks § round 418](benchmarks.md).

**Ledger row validation** — The rule that a stored spend-ledger row is checked before pricing: a
non-object row, missing/non-finite/negative token counts, `cached > prompt`, non-integer or zero
`cases`, an empty `arm` or `run`, an undated `asOf`, or a malformed `served` list is refused as
`ledger-row-unreadable` with no projection. Without it a row missing `prompt` priced a dispatch at
`NaN` and `NaN > budget` passed silently. See [benchmarks § round 419](benchmarks.md).

**Decision record validation** — The rule that a shipment-ledger decision record is checked before
the fold: a non-object row, a missing `run`, a missing or non-string incumbent/challenger arm, or
missing `paired` counts is a named problem rather than a `TypeError` or an unattributed decision.
See [benchmarks § round 419](benchmarks.md).

**Arm-bound freshness ledger** — The rule that a same-arm freshness ledger must name the arm it
tracks (a non-empty string); a missing, numeric or empty `arm` is `freshness-ledger-unreadable:
ledger must name the arm it tracks`, and a different name is `freshness-ledger-arm-mismatch`,
both refused before any cost bar is read. See [benchmarks § round 419](benchmarks.md).

**Microglia bridge** — `createMicrogliaBridge()` in the host-side fixture
`test/fixtures/microglia/bridge.ts` (not exported by any published package): the connector a
host copies into its own repository to map the observability contract onto a memory flywheel's
lifecycle. One trace
opens one task; each generation attempt is one run; a failed repairable attempt closes with
`outcome(false, failureClass, …)`, a terminal failure abandons the task with
`reasonCode = failureClass`, and `record()` completes the accepted run and accepts the task.
`edit`/`rate`/`clarify`/`abstain`/`outcome` forward feedback to that accepted run, serialised
per trace and drained by `flush()`. It imports no microglia code, carries no SQL or chart
vocabulary and isolates every host callback. See
[the microglia connector guide](guide/78-microglia-connector.md).

**Microglia host** — The structural contract `MicrogliaHost` (`recall` and `openTask`) the
bridge calls. Any object satisfying it works, including the pre-release package linked from
source or the published `@agentix-e/microglia` facade once released; nl2charts never imports
the package and ships no connector that does. Domain scope comes from the host's `scopeOf`, not from nl2charts. See
[the microglia connector guide](guide/78-microglia-connector.md).

**Trace start hook** — `PipelineOptions.onTraceStart` receives `TraceStart`
(`traceId`, `question`, `schema`) once per `ask` after the trace opens and before the first
stage, so a connector can bind request context to the trace. It is a hook only: throwing is
isolated, and `AskResult.traceId` is present only when an observer allocated a trace. See
[the microglia connector guide](guide/78-microglia-connector.md).

**Repair failure hook** — `PipelineOptions.recallOnFailure` receives a `RepairFailure`
(`traceId`, `question`, `attempt`, `failureClass`, `errorCode?`, `diagnosis`, `sql`) on a
failed, repairable attempt before the next turn is assembled. A non-empty returned block is
appended to the repair user message under the diagnosis; `undefined`, empty or a throwing hook
leaves the message byte-identical. `PromptOptions.knowledge` is the static equivalent. See
[the microglia connector guide](guide/78-microglia-connector.md).
