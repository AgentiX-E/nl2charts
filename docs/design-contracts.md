# Design contracts and extension boundaries

This document records the *design contracts* that govern nl2charts and the two
extension surfaces planned around the shipped kernel. It is a high-level
architecture document: it explains what the contracts promise, what is shipped
today, and what is a blueprint whose proof lives outside this repository. It is
not a claim that every capability below is implemented here.

## Evidence contract

Every statement in this document and in the internal design plans is anchored to
one of three tiers, in descending authority:

| Tier | Meaning |
| --- | --- |
| **Measured** | Produced by a command run against *this* repository's source and build, reproducible here. |
| **Verified** | Confirmed from a first-party source (specification, official docs, paper, official repo) and cited. |
| **Recorded** | A reading produced in another environment (a proof-of-concept workspace), kept as method + criterion, not as this repository's result. |

Measured outranks Verified outranks Recorded. A capability that cannot reach at
least one tier is written as a step with a decidable acceptance command, never
as an accomplished fact. Both extension sections below were labelled
**blueprint (recorded)** while their only evidence came from a POC workspace
outside this repository. They are now labelled **shipped (measured here)**:
the code exists in this repository and every number attached to them was
produced by `pnpm gate:all` on this tree. The blueprint readings are kept where
they still say something the local measurement does not — a conformance suite
this repository does not run is still not run.

## Product definition

nl2charts is an *on-demand, composable, trusted chart kernel*: structured query
results are compiled into a deterministic chart IR, then a pure function
compiles the IR into a renderable chart configuration. The model's job stops at
posing the question, choosing controlled parameters, and editing a presentation
description — it never writes a data value. Three invariants run through the
whole design:

1. **Trusted** — numeric gates, server-side mark arbitration, four security
   gates, SSR structural acceptance and audit traces keep the model from
   writing a single number into a chart.
2. **Composable** — the core packages carry no UI-framework dependency; a
   presentation adapter plugs in as an optional peer without changing the core
   import graph.
3. **Verifiable** — "strongest" means reproducible, CI-able and third-party
   checkable, not an absolute score that needs fine-tuning.

## Shipped layering (measured here)

```
T0  contract     spec
T1  runtime      core      ai        node      chart
T2  access       mcp       studio
T3  development  devkit
T4  leaf         openui    otel
```

Eleven packages share one version. `spec` depends only on `zod`; `core` depends
only on `spec`; `ai` and `node` depend on `core`; `chart` is a pure function
library over `spec`; `mcp` and `studio` are entry points; `devkit` is
test-only; `openui` is a leaf that reads `spec`, `core` and `chart` and is read
by nothing; `otel` is a leaf that reads only `spec` and optional OpenTelemetry peer APIs and is
read by nothing. The forbidden edges (`spec → anything`, `core → node/ai/chart`,
`chart → core/ai/node/mcp`, production → `devkit`, `studio → core`,
anything → `openui`, anything → `otel`) are enforced by `tools/check-layering.mjs`, and the same
script's self-test mutates a manifest to prove each rule still fires. The devkit edge is checked at
the import site as well as in the manifests: no `packages/*/src` file may import the devkit (DEV1),
a package test that imports it must declare it in `devDependencies` (DEV2), and a root test or eval
file needs it in the root manifest (DEV3). The selector/judge parity test therefore lives at the
repository root (`test/ai-select-devkit-parity.test.ts`), not inside `packages/ai/test`, where an
undeclared import would only work through workspace hoisting. The
current build has 22 closed `series` types, 22 `MARKS`, 15 `LINT_RULES` and
contract version `3.0` — all readable from source.

`openui` sits at T4 rather than T2 because it is not an access path into the
kernel: it is a projection out of it, and a package that imported it would put a
UI host's vocabulary inside the kernel. The edge is measured, not asserted — the
layering gate fails the build if any of the ten other manifests gains a
dependency on it, and the adapter's own contract check fails if the marks it
groups stop matching the marks `chart` can draw.

## Extension contract A — graph-query input side (shipped, measured here)

Graph query (SPARQL / OWL / Cypher) is an *input-side* extension: it replaces the
generate-and-execute leg of the pipeline and reuses the same ChartIR compile and
render stack. Four capabilities define it:

| Capability | Promise |
| --- | --- |
| CAP-1 NL → graph query | Schema-driven generation; vocabulary comes only from the schema; failure is a named refusal. |
| CAP-2 Generic graph connection | A frozen port connects any RDF store or graph database; core carries no backend identifier. |
| CAP-3 Result-type-driven presentation | The *observed execution result*, not the generator's declared kind, chooses text or a real image. |
| CAP-4 Natural-language QA | A single `ask()` entry point chains generate → execute → classify → render with evidence and named error codes. |

"Support" is judged on five layers so coverage is never overstated: (A)
generation, (A′) registry extension, (B) local reference execution, (C)
delegated backend, (D) presentation. A local reference executor is a controlled
subset, not a full SPARQL 1.1 or openCypher dialect; anything outside the set is
named-refused, and production execution delegates to a backend that passes the
authoritative conformance suite.

Where each capability is shipped, in this repository:

| Capability | Module | What it is measured by |
| --- | --- | --- |
| CAP-1 generation | `packages/ai/src/graph-generate.ts` (the `ai/graph` subpath) | six Cypher rules and three SPARQL rules, vocabulary drawn only from the schema, a named refusal where no rule applies |
| CAP-2 connection | `packages/node/src/graph-engines.ts` (the `node/graph` subpath) and `packages/node/src/graph-remote.ts` (`node/graph-remote`) | SPARQL 1.1 over a triple store and Cypher over a property-graph store, both behind one `Engine`; Oxigraph and LadybugDB (`lbug`) are the shipped adapters for the embedded case, both **optional** dependencies and both `import()`-ed so neither reaches a browser bundle; `CypherDriver` makes the embedded binding injectable, and `sparqlHttpPort` / `cypherHttpPort` reach any server over HTTP with no driver at all |
| CAP-3 presentation | `packages/ai/src/graph-ask.ts`, `packages/spec/src/graph.ts` | the answer's kind is read from the observed envelope; `SERIES`/`GRAPH` render an image, the other four kinds a text card |
| CAP-4 QA | `packages/ai/src/graph-ask.ts` (`createGraphAsk`) and `packages/mcp/src/graph-tools.ts` (`ask_sparql`, `ask_cypher`) | one `ask()`, one answer shape; the tools are listed only for the languages a registered port actually speaks |
| identifiers | `packages/spec/src/graph.ts` | `quoteCypherIdentifier` — one function, called by the fixture loader and the generator, because a query is executable only if the table and the query were named the same way. Always quotes; refuses an empty name and a name containing a backtick, which the Cypher grammar cannot escape |
| delegation | `packages/ai/src/graph-llm.ts` (the `ai/graph` subpath) | a plan from any `LlmProvider`, checked before execution — one statement, read-only, a kind the classifier can observe — and priced: every answer carries `evidence.generation` (`source`, `promptTokens`, `completionTokens`). Default strategy is `llm-first`, because `rules-first` measured 7.00/20 against 16.67/20 on the corpus — and costs ¥0.0028 per correct answer against ¥0.0024 |
| empty-result turn | `packages/ai/src/graph-ask.ts` (`emptyRetry`), `packages/ai/src/empty.ts` | one more call when a statement ran and returned no rows: the model sees its own reply, the statement, and the four causes of an empty result (`diagnosed`), or only "write it again" (`blind`, the control). It can only fire on an answer the classifier had already refused, which is why it can be a default where a prompt sentence cannot — and it *is* the default since round 310, on a paired reading of 19.00 [19, 19] against 18.33 [18, 19] with the recovery landing on the one question no rewrite reaches; `evidence.retry` reports `{ fired, recovered }` on both answer forms, so a turn that did not recover is priced rather than invisible. The second turn is adopted when it returns rows, kept when it is also empty (both are wrong and the later one was written with the extra fact), and discarded when it does not run or never arrives, because a statement that ran is a better refusal than one that does not |
| benchmark | `eval/graph/` (two corpora + two fixtures + `run.ts`), `.github/workflows/graph-bench.yml` | two suites — twenty LDBC-shaped Cypher questions, twenty QALD-idiom SPARQL questions — each read by up to twelve arms (rules, rules-then-llm, llm-first with the full schema, the pruned one, relationships as patterns, a stated stored-direction, an asked-only projection, both sentences, repaired arrows, repaired arrows plus a trimmed projection, that plus value linking, and that plus one turn after an empty result — with a blind control for the turn) as execution agreement against the human query on one fixture per suite; `--suite` selects the language, and three arms are refused on the suite where they would be a second name for an arm that already exists — `llm-pruned` on Cypher (pruning is unsound there), `llm-pattern` on SPARQL (a predicate has no arrow), `llm-repair` on SPARQL (no `relationshipEnds` to repair against), `llm-trim` on SPARQL (a projection is a list of variables, not columns) — as are `llm-stated` and `llm-both`, whose sentence describes a relationship table; `--samples k` reports every repeat of a corpus, since the endpoint is not deterministic at temperature 0 |
| goldens | `packages/devkit/src/graph-golden.ts` | eleven cases with a canonical FNV-1a fingerprint, including two negative controls (an empty result and an out-of-domain question), one case per generator rule in both dialects, and `uncoveredRules`, which fails the build when a rule loses its last case |
| conformance | `packages/node/test/graph-conformance.test.ts` | 100 statements with a verdict each — 79 answers, 16 door refusals, 4 typed engine errors, 1 unsupported — run against the real engines, plus a sentinel read over both the default and the named graph that proves no refusal changed the store |

Four hundred and seventy-seven tests cover these modules (76 engine, 45 statement
guard, 11 conformance, 2 process-exit, 59 generator, 61 delegated generator, 20
pruning, 17 arrow repair, 52 `ask()`, 26 tool, 27 golden, 16 contract, 30
benchmark runner, 16 corpus, 16 SPARQL corpus and suite, 3 pruning against the
corpora), and every graph module is at 100% of all four coverage dimensions
except `graph-ask` (99.31% branches: one implicit v8 branch in a three-way node
count). The conformance table is the part that answers "is this a subset of
the dialect or a claim about it": 43 SPARQL forms and 36 Cypher forms answer, 16
are refused at the door, 4 raise a typed engine error and one is unsupported — and
no form in it is a blank.

The subpaths exist so a deployment that only writes SQL ships neither a parser nor
a driver: `spec` holds the contract, `node` holds the engines, `ai` holds
generation and orchestration, and no top-level package was added for graph query
at all.

The five-layer pipeline:

```
L0  natural-language question
L1  generate  → SparqlPlan / CypherPlan { query, intent, expectedKind, slots }
L2  execute   → port.query(plan.query) → normalized result envelope
L3  classify  → observed ResultKind + the rule id that decided it
L4  present   → router.render(kind, envelope) → text + optional SVG
L5  orchestrate → ask() → Answer { text, image?, status, errorCode, evidence }
```

`ResultKind` is a closed set: `BOOLEAN | GRAPH | SCALAR | SERIES | TABLE | EMPTY`.
`SERIES` and `GRAPH` render an image; `BOOLEAN / SCALAR / TABLE / EMPTY` render
a text card. Classification reads the envelope, not the declared kind — an
empty result behind a declared `TABLE` is a named refusal, never a fabricated
table. Rendering is deterministic: global instance ids are normalized and force
layouts are replaced by a deterministic circular/ polar layout, so the same
option renders to equal bytes twice.

### Four security gates (contract, and where each one runs)

1. **Boundary allow-list** — only `metric/dimensions/grain/range/filters` are
   accepted; `sql/url/raw/script` and any free-form statement field are refused.
2. **Lexical guard** — `inspectGraphStatement`, a token-level read-only check that
   runs *inside* `Engine.run`, so no caller can forget it. SPARQL write words
   (`INSERT/DELETE/CLEAR/DROP/CREATE/COPY/MOVE/ADD/LOAD`) and Cypher write words
   (`CREATE/MERGE/DELETE/DETACH/SET/REMOVE/DROP/CALL/FOREACH`) are refused with
   `NL2C_E_GUARD_REJECTED`, never rewritten. It reads token classes, not
   substrings: `ex:delete` is a prefixed name, `?add` is a variable, `n.set` is a
   property, and `/* */` is a comment only in Cypher. `;` at bracket depth zero
   splits statements, so each one is checked and a read cannot smuggle a write;
   `;` inside a group graph pattern is a predicate-object separator and is not a
   statement boundary. The guard is deliberately over-strict in one direction: it
   refuses `EXPLAIN`, `PROFILE` and `CALL`, which are read-only, because each can
   reach a planner or a procedure this port does not model.
3. **Execution constraints** — parameterized queries, a read-only account, a
   row cap and a timeout; backend failures map to a named code.
4. **Presentation numeric gate** — `numericPropNames` and `dataLiteralsIn` in
   `packages/openui/src/numeric-guard.ts` walk an acorn AST and reject numeric
   literals inside data-bearing component calls, so the model names data but
   cannot write it.

A lexical guard is not a semantic sandbox. An in-scope but over-privileged query
is stopped by the boundary gate, the read-only account, the row cap and the
timeout — never by trusting the guard alone.

## Extension contract B — optional presentation adapter (shipped, measured here)

`packages/openui` (`@agentix-e/nl2charts-openui`) is a leaf package and this
adapter: 14 modules, 81 main exports and a `/react` subpath. It is a *driven
adapter and anti-corruption layer*. It translates the presentation
port to and from host-protocol component props, tool specs, action specs and
structured error codes. It does not call a model, touch the DOM, render a
component, hold UI state or issue IO; the mark decision, the guard, semantic
compilation and provenance stay in `core`/`chart`.

The isolation property is measurable: a core-import-graph hash that covers only
core→core edges must be unchanged before and after adding the adapter, and no
core package may depend on the adapter. The adapter's direct dependencies are an
AST parser plus the three core packages; UI frameworks are optional peers, so a
non-React host does not install React. This keeps the extension a leaf that
cannot pull a UI runtime into a SQL-only user's install.

Measured here: the adapter is at 100% of all four coverage dimensions across 185
tests and 22,925 B gzip over both module formats, of which ~20 KB is acorn. That
trade is deliberate and priced: a presentation gate that cannot parse cannot
refuse, and a hand-written tokeniser standing between a model-written program and
a host's data would be the wrong place to save 20 KB. `markGroupsCoverChart()`
compares the groups `spec` freezes against the marks `chart` can draw in both
directions — a mark no group claims and a group claiming a mark nobody draws are
both failures, and a count alone would let two errors of opposite sign cancel.

## Verification method

Thirteen rules (V1–V13) bind every claim: no conclusion without an experiment;
record the A/A noise floor before judging an A/B; report effect size and CI, not
just p; reproduce across at least three independent runs; ignore row order and
duplicates but not column order; vendor self-reports are magnitude references
only; no byte snapshots for SSR (self-incrementing class names make them
useless); zero structural allowance but semantic over-reach refused at the
boundary; `all:true` four-dimension coverage with no mocks; mutation survivors
exempt only in writing; no skip / `continue-on-error`; fixtures decoupled from
readers; and anything not measurable locally is written as a gated criterion.

Five additional rulers: M1 iterative NL→chart/SQL correctness (Turn Pass,
TP@5, APR), M2 lint recall *and* false-positive rate together, M3 compiler
determinism plus non-lying alt text, M4 zero model round-trips on an interaction
path, M5 cost per successful episode. A result is called an improvement only
when the paired A/B confidence lower bound exceeds the A/A upper bound;
otherwise it is `no-measurable-difference`.

## Authoritative evaluations

| Area | Authoritative sets | Status in this repository |
| --- | --- | --- |
| Text2SQL | WikiSQL, Spider (EM/EX), BIRD (EX / R-VES) | Wired, numbers recorded in `docs/benchmarks.md` |
| Text2Viz | nvBench 2.0, Text2Vis, VisCodeBench, ChartQA/PlotQA/ChartX | Wired, numbers recorded |
| Generative UI | OpenUI Gen UI Bench, EvoGenUI-Bench | Blueprint; local harness recorded externally |
| Graph query | W3C SPARQL 1.1 conformance, Jena suite, RDF 1.1/SHACL/OWL 2, openCypher TCK, LDBC SNB, Graphalytics/GAP, QALD-9, LC-QuAD 1.0/2.0, CypherBench, SynthCypher, Spider4SSC | Blueprint; authoritative criteria only, no local harness here |

The graph-query criteria are exact and binary (e.g. QALD F1 and SPARQL semantic
equivalence by complexity tier; CypherBench `EX_CB`, executable rate and PSJS;
LDBC SNB per-query correctness with p99 within 1.5× of baseline; three semirings
`LOR_LAND / MIN_PLUS / PLUS_TIMES` with `MIN_PLUS` shortest path diffing to zero
against pointer-chasing BFS). They are production gates, not local claims.

## Competitor decisions

- **Flint (`flint-chart`)** — not adopted as a default dependency (recorded
  reading: a question-blind `recommendChartTypes` at 21.11% top-1 versus this
  project's question-aware `profile.ts` at 41.39% on the same 1,464 rows; a
  15.6 MB / 645-file tarball against a package that otherwise needs only
  `spec`). Four hard re-evaluation switches are recorded; none is currently
  met.
- **Data Formulator (DF2, arXiv:2408.16119)** — the upper-layer paradigm is
  studied; 24 structures/interaction contracts are slated for replication
  (field semantics, content-addressed recoverable context, branchable threads
  and recipes, style/data-encoding decoupling), 13 design shapes are borrowed,
  9 are deliberately not replicated. DF-specific chart types are not copied.

## The presentation decision, measured elsewhere

The adapter's claim — the server chooses the mark, and the question's words are what makes that
choice better than a profile alone — used to rest on 1,464 rows of this project's own corpus. As of
round 296 it is measured on **nvBench 2.0's dev split**: 750 questions, 92 tables, gold marks
authored elsewhere, no model called.

| arm | decides with | mark right |
|---|---|---|
| `adapter` | question, rows, row count | **86.3%** (647/750) |
| `noRows` | question, rows, no row count | 35.9% (269/750) |
| `blind` | rows and row count, no question | 25.9% (194/750) |

The middle row is the contract round 296 fixed. A `CompileChartRequest` carries `rows`, so
`compileChart` knows the count; `recommendChart`'s `rows` option is what turns a profile into a shape
with an `observations` field, and three admissions read it. **An adapter that drops a fact its caller
supplied is not a smaller decision, it is a different one**, and the difference is 43.2% of questions
answered "nothing can be drawn".

Round 297 closed the residue. The sixty questions still refused were all tables of entities, and the
condition refusing them — `countMeasure`'s `distinct < rows`, "a count of one each is a row of equal
bars" — was answering a question about taste that the corpus answers the other way sixty times. It was
also incoherent: the same table plus a two-valued `status` column was charted, so whether the product
could draw depended on an unrelated column repeating. The condition is now "an axis with two labels".
Priced on both corpora before it moved: nvBench 593 → 647 with refusals 60 → 0, own corpus 664 → 676
of 1,470 with declined 27 → 6. No question lost its hit in either.

Mark-only accuracy is a component metric: it is not comparable with the corpus's F1@3, which scores
fields, channels, aggregates and filters as well. The harness writes `eval/out/present-<split>.json`
with every case, and refuses to write at all when the adapter and the recommender disagree on a
single one.

### The axis, priced by the corpus rather than by intuition

`toChartIR` puts the first dimension of the result set on `x`. On a table whose first column is a key
with one value per row that column cannot be read as an axis, and round 297 left "prefer the widest
column with at most twelve values" as the next item, measured only by how often it would change the
answer: 126 of 265 bar questions on dev. Movement is not improvement. The corpus states the axis of
every gold chart, so the question is answerable without a model — `pnpm bench:present:axes`:

| rule | dev 750 | test 751 |
|---|---|---|
| first dimension (shipped) | **62.1%** (162/261) | **59.1%** (127/215) |
| widest column ≤ 12 values | 57.9% (151/261) | 53.5% (115/215) |
| the exchange it would make | **+27 / −38** | **+21 / −33** |

The denominator is the questions whose mark is already right, because an axis cannot rescue a chart
with the wrong mark. **Decision: the first dimension stays.** The item is closed by a measurement on
both splits rather than by the three sampled questions that made it look promising, and the reading
runs in `nvbench2-check` so a future rule change to the encoding has an instrument that can price it
at no cost.

### The linter's aggregation rule, restated on evidence

`measure-without-aggregate` fired for a bar whose measure had no aggregate. On Text2Vis that was
**786 of 1,969 charts (39.9%)**, and 770 of them were result sets that are already grouped: one row
per bar, nothing to fold, a warning that the query had forgotten a step it had taken. The rule now
tests the defect it is named after — two rows drawing in the same bar, on the same axis *and* the
same series — and the same corpus reads **16 (0.8%)**, all genuine overlaps. A rule whose premise is
a proxy for its subject is a rule that fires where the subject is absent.

### The channels, and the two readings a channel needs

The axis reading is conditional on the mark and blind to everything after the axis. `eval/present/
channels.ts` reads the rest — the ingredients (groupings and folded values) and, where a channel name
means the same thing on both sides, the channel a field was put on. It reports four conjunctions and
three channel rates per split, and the numbers that matter are the two that differ by a fold:
`columns 84.4%` against `values 73.0%` on dev, after the fold rule below closed most of the gap that
was 81.9% against 61.5% when the instrument first ran.

**Decision: two populations are counted, not scored.** A boxplot question is not read (the corpus names
observations, this product names their five numbers — the drawing agrees and the vocabulary does not),
and the pie is read on its ingredients but not by channel name (the corpus's `theta` is a slice's size,
this product's is its category). A reading that scored either would report a number about spelling, and
the next round would spend itself on a bug that is a convention. Both exclusions are printed as counts
beside the shares, so the denominator of every line is a number a reader can check.

**Decision: a count is anonymous on both sides.** The corpus writes all 1,477 of its dev counts with no
field, because a count is a fact about rows; this product names the column it happens to count beside.
Carrying that name into the comparison would report a hundred-percent miss on every count question in
the corpus, which is the same class of error as scoring a pie's `theta`.

**What the reading cannot decide on its own, and the rule that shipped.** Folding a measure the
question asked to aggregate was the largest single term left (234 of 563 dev questions), and the
decision is a contract rather than an inference: a chart that folds a table the query already folded is
a second opinion about the caller's arithmetic, and one that refuses a fold the question asked for is a
chart of rows where a total was requested. So the fold fires on three conditions, each of which is
checkable:

1. **The question has to ask.** `askedFold` reads `number of`, `how many`, `count`, `distribution`,
   `proportion`, `share`, `frequency`, `percentage`, `total`, `sum`, `average`, `mean` and their Chinese
   equivalents, and a question that names none of them keeps the rows exactly as they arrived. A rule
   that fired without the words would be the blanket rewrite the product does not do.
2. **The mark has to read a value a fold can summarise.** `bar`, `line`, `pie`, `funnel`, `heatmap`,
   `radar` and `parallel` do; a scatter's two axes are both measurements, a boxplot folds its own
   observations into five numbers, and a candlestick reads four numbers a row. Folding any of those
   would be folding a coordinate.
3. **A count must not count over a column that already counts.** `number_cities`, `num_of_shops`,
   `count`, `total_sales`, `qty` are the answer to `how many`; counting rows instead would draw 1 for
   every group. `sum` and `mean` need no such test — a total over one row is that row, and the numbers
   do not move.

What the rule deliberately does **not** do is refuse a count over a table that already holds one row per
group. The corpus draws those as a bar of 1s, and the alternative — a bar of the money column — answers a
question nobody asked. Refusing was tried: it cost 65 questions of the 170 the words license and bought
nothing the `COUNT_COLUMN` test does not already protect.

The fold is also where the data is folded: `toChartIR` writes one row per group, so the encoding's
`aggregate` and the rows it describes cannot disagree. The order stays the query's unless the question
ranked (`ranked` bars and pies) or the mark is a line over categories, where the measure is the only
order there is. Measured on the instrument: dev `values` 61.5% -> 73.0% and `ingredients` 23.6% -> 28.6%,
test 61.1% -> 75.0% and 23.6% -> 29.3%, with `columns` moving 81.9% -> 84.4% and 77.5% -> 79.7%.

### The second grouping, and the two pieces of evidence for it

The channel reading's next gap was not a wrong column but a missing one: 126 of 563 dev questions are
grouped by two columns by the corpus and by one here, and the second category was not dropped by a
mistake — the encoding had nowhere to put it. `bar` and `line` wrote an axis and a measure and stopped.

**Decision: the second category goes on `series`.** The channel already existed, the wide-table path
already produced it, both renderers already read it (ECharts emits one series per group with a
scrollable legend, matplotlib draws side-by-side bars or one line per group), and the linter already
treats it as the second half of a bar's position. `color` on a cartesian mark would have needed a new
compiler branch to mean the same thing, and two channels meaning one thing is a second place to read a
decision from. Vega-Lite — which the corpus follows — spells this channel `color`; the ingredients
reading is convention-free precisely so that this difference is a spelling and not a miss.

**Decision (reversed in round 305): the axis keeps the table's first column.** Measured both ways
before either shipped. Moving the axis to the category the question names gained 38 dev questions and
lost 45 — a `GROUP BY` writes its key first, and the corpus drew its charts from those queries, so the
column order *is* evidence and the sentence is a weaker witness than it looks. Three further rules
failed the same way (the widest column of at most twelve values, 57.9% against 62.1%; the first column
that is not a unique key, 16 against 22; a refusal to draw a chart of ones, 28 against 1), and the
fourth rejection closed with "a fifth rule is not written without a new kind of evidence". Round 305
found two, and the rule that came out of them reads **cartesian marks only, and only when the sentence
names exactly one column** — see *The axis reads the sentence, once* below. The sentence is still the
weaker witness wherever it names none or several, which is 206 of the 261 dev bar and line questions.

The second category has no ordering evidence (its place in the `SELECT` is arbitrary), so the sentence
is the only witness there is: naming it gained 25 and lost 0, the table's next column gained 52 and lost
12, and naming-first-then-falling-back is both at once (68 gained, 12 lost; test 68 and 15). The rule
is `namesColumn`, and it requires **every** word of the column's name to appear in the question, each
singularised (`countries` -> `country`, `orders` -> `order`). A partial match was rejected: it fires on
`payment_method_code` for any question about a payment, which is a rule about English rather than about
the table.

**Decision: the legend has its own cap, and it is not the pie's.** `maxSeries` defaults to 20 against
`maxSlices`' 12, because the two are different geometry — an angle the eye compares and a list it scans
— and the two curves were measured apart. On dev the series cap reads 45.6% at ten, 49.6% at sixteen,
49.9% at twenty, 49.9% at twenty-two, 49.6% at thirty and 49.7% unbounded; on test 47.9, 50.8, 50.8,
50.8, 50.5, 50.1. The plateau is 16–22 and the peak is 20, so the cap is chosen on dev at the middle of
a plateau rather than at the tip of a spike, and confirmed on test. `series-overflow` in the linter now
names the same number: a product that writes a chart and then warns about its own drawing has two
answers to one question.

**Two guards were priced and rejected**, and both looked more principled than the rule that shipped. A
colour whose cardinality equals the axis's looked like a duplicate column and cost 38 dev gains against
4 saved. A refusal to split a count by a column holding one value per row — a chart of ones — cost 28
dev gains against 1 saved, because the corpus draws those too. The first is recorded here so the next
round does not re-derive it; the second is a real product wart, kept because the alternative is a rule
that overrules the corpus on 28 questions to fix 1.

Measured on the instrument, zero model calls: dev `groupings` 39.8% -> 49.9% and `ingredients` 28.6% ->
38.4%, test 40.4% -> 50.8% and 29.3% -> 40.8%; `values`, `columns` and the three by-name channels do not
move, which is the reading saying that a series is a grouping and not a fold.

### The second category, in the marks that were not reading the question

The rule that decides a bar's series decides a heatmap's second lane and a pie's category, and it is
now one function (`secondCategoryOf`) rather than one per mark. Before it, both marks read the table's
shape and nothing else: a pie sliced the widest column that fitted its cap, a heatmap took the first
two categories the query wrote. Over `payment_method_code, customer_name`, "the distribution of
customer names" became a pie of payment methods; over `fault_log_entry_id, asset_id,
fault_description`, "faults by description" became a heatmap of entry against asset.

**The heatmap gains more than the pie, and the reason is structural.** A second lane has no
competition: its alternative is the table's next column, which is arbitrary, so the sentence is the
only evidence there is — 12 dev gains against none lost, 21 test against none. A pie's category
competes with the cap, and the cap is an admission condition rather than a preference: the widest
column that fits is what the mark is allowed to draw when no named column fits. Reading the question is
worth 8 dev gains against 1 lost and 3 against 2.

**The cap beats the name, priced.** A named category passed through uncapped reads +12 / -2 on dev and
+7 / -3 on test — four questions better on each split — and is refused. The cap's own doc says it is
the number of slices a pie may carry "before this layer stops calling it a pie"; a fifteen-slice pie is
exactly the chart it refuses to call one, and drawing it anyway to match the corpus on four questions
would make the constant a lie. The four questions are the price.

**The axis, for the fourth time.** "Skip the first column when it holds one value per row" is what the
corpus does — a key is never an axis — and it reads 16 gains against 22 losses on dev bars, 15 against
14 on test ones; on bars plus lines, 20 against 26 and 23 against 18. A split disagreement, like the
named axis (38/45), the cardinality guard (30/4 against a 68/12 rule) and the chart-of-ones guard
(-28/+1). The `GROUP BY` order is evidence even when the key it names is unique, and four priced rules
have now failed to overturn it. Recorded so a fifth is not written without a new kind of evidence.

**The census, and why it exists.** `bench:present:shapes` classifies each question by the sizes of the
two grouping sets, using the nearest gold on a miss. `gold2xours1` is a chart with nowhere to put its
second column; `gold1xours1` is a chart that chose a different one. Round 301 read 126 of the first as
the second and designed a rule for the wrong one of the two; the census is the line that separates
them, and it is printed in the workflow beside the number it explains.

Measured on the instrument, zero model calls: dev `groupings` 49.9% -> 53.3% and `ingredients` 38.4% ->
40.3%, test 50.8% -> 54.8% and 40.8% -> 44.6%, with `y` moving 71.6% -> 74.9% and 71.4% -> 77.5% —
the heatmap is a cartesian mark and its second lane is the by-name `y` channel. `x` and `color` do not
move: neither rule touches them.

### Naming a second grouping: two tiers, one order

The rule that chooses the second category is **the column the sentence names, else the table's next**,
and "names" is two questions asked in one order:

1. every word of the column's name, suffix included — `namesColumn`, unchanged since round 302;
2. every word once a trailing `id`, `code` or `name` is set aside — `mentionsColumn`.

A column's name carries the subject the sentence is about (`job_title`) and the schema's own word for
the column's shape (`code`), and an English question says the first and almost never the second. Of the
123 one-column misses in the corpus's 2x2 grouping cell, 109 were a second column the question never
named and a third of those were one suffix away.

**The order is the rule.** The tolerant question alone gains 27 dev questions and loses 15 — it answers
yes to both `customer_id` and `customer_name` for a question about the customer's name, and the earlier
column wins. Asked second, after the exact question has answered, it gains 26 and loses 1 (test: 25 and
2). This is not the partial match rejected in round 302: every non-suffix word is still required, so
"the total payments by region" names `payment_method_code` under neither question, and there is still
no synonym table — "nation" does not name `country`.

**The suffix list was priced as a set**, on both splits, groupings after the whole rule: `id`, `code`,
`name` reads dev 325 / test 323; `id`, `code` 322 / 321; adding `type` 322 / 320; adding `type`,
`description`, `desc`, `category` 323 / 319; `id` alone 314 / 314; `code` alone 310 / 307. The wider
lists lose because those words are substantive in a question. Three words, and a fourth has to be
priced before it joins.

Both predicates are exported, because an instrument that classifies a decision has to ask the same
question the decision asks — `eval/present/seconds.ts` reads every one-column miss in exactly these
tiers plus `undrawable` for a column no naming rule can reach.

**The census of the cell.** `bench:present:seconds` takes every miss whose grouping sets are the same
size and differ by one column (cell-agnostic: `gold1xours1`, `gold2xours2`, `gold3xours3`) and reads
the corpus's differing column in those tiers, then places our own differing column in the table. Dev's
first reading: 146 one column apart, `exact` 22, `suffix` 31, `unnamed` 93; ours was the table's first
column 69 times, second 53, third 4, later 20. Those counts say what the next rule cannot be: 53 of the
146 are columns the two questions *can* name and did not get, which is a question about the other
grouping or about the pie's cap; 93 need a dictionary of English, which this layer does not have.

Measured on the instrument, zero model calls: dev `groupings` 53.3% -> 57.7% and `ingredients` 40.3% ->
44.4%, test 54.8% -> 59.0% and 44.6% -> 48.6%, with `y` moving 74.9% -> 78.1% and 77.5% -> 78.9%.
`x`, `color`, `columns` and `values` do not move: a naming rule is a grouping rule.

### The axis reads the sentence, once

The axis is the column a cartesian mark (bar, line) runs along, and the rule that chooses it is:

> **when the question names exactly one category, that category is the axis; otherwise the table's
> first category is.**

The quantifier is the whole rule, and it is what four earlier attempts lacked. Each of those moved the
axis on *any* name match, and each lost more questions than it won: the named category (+38 / −45),
the widest column of at most twelve values (57.9% against 62.1%), the first column that is not a
unique key (+16 / −22), the chart of ones (+28 / −1). The argument that outlived all four is that a
`GROUP BY` writes its key first and the corpus drew its charts from those queries, so the column order
is evidence. It still is — on the 206 of 261 dev bar and line questions where the sentence does not
single out a column, the table's order decides.

Two new kinds of evidence, both from round 304, made a fifth rule possible:

1. **Naming has two tiers** (`namesColumn`, then `mentionsColumn`), so "the sentence names this column"
   no longer means "the sentence spells its schema suffix".
2. **The second-column census** says which *channel* a one-column miss got wrong, and in 25 of the 53
   nameable misses it was `x`.

| rule | dev 261 | test 218 |
|---|---|---|
| the table's first category (until round 304) | 162 (62.1%) | 130 (59.6%) |
| the named category, unqualified (round 302, rejected) | +38 / −45 | — |
| **the only named category, two tiers** | **184 (70.5%)** | **153 (70.2%)** |
| the only named category, strict tier alone | +18 / −0 | +20 / −1 |
| the only named category, on every mark | +23 / −2 | — |

The last row is why the rule is **cartesian only**: a heatmap's two lanes are one decision, and its
second lane already reads the question — moving both would put one column on both lanes.

The exchange the shipped rule makes is +23 / −1 on dev and +24 / −1 on test, across 55 and 66 flips. The
two losses are both a sentence that names a column without grouping by it — "the total number of
customers" (which reaches `customer_id` through the second tier and keeps the corpus's `id`), and
"colleges by nation", where the corpus's own gold lists `college_id` and the sentence's `nation` is the
column we move to. One question on each split, and the price of the five the strict tier would not
reach.

**What follows on the grouping set.** Moving the axis moves the second grouping with it, because the
second category is never the axis. The set readings move much less than the axis reading, and that is
the point of reading both: on most of the flips the gold groups by the same two columns and only the
channel assignment differs.

| reading | round 304 | now |
|---|---|---|
| `x` | 67.1% / 68.5% | **72.4% / 75.1%** |
| `groupings` | 57.7% / 59.0% | **58.3% / 59.8%** (+5 / −2, +4 / −0) |
| `ingredients` | 44.4% / 48.6% | **44.9% / 49.4%** |
| `y`, `color`, `columns`, `values` | — | unchanged |

**The instrument, corrected.** `bench:present:axes` used to read its population from the *candidate's*
vocabulary — columns typed nominal or ordinal — and so skipped every table whose categories are all
temporal, which is exactly a bar of years or a line over dates. Three test questions were dropped that
way, and the device could not see the axis it exists to price. The population is now "questions whose
mark matched and whose gold drew an axis" (261 dev, 218 test), the candidate falls back to the shipped
axis on a table it cannot speak about, and the shipped line is labelled `shipped` rather than
`shipped dims[0]`, which stopped being true this round.

### The pie's ceiling is a contract, and its price is a receipt

`maxSlices` is an admission condition: past twelve slices the drawing is not a pie, and the layer
slices the widest column that fits instead. Round 303 priced the one rule that would soften it — a
named category through the cap, +12 / −2 dev and +7 / −3 test — and refused it. What no reading said
until round 306 is what the constant costs on the corpus's own pies.

`pnpm bench:present:overflow` reads it in three numbers. The slice count comes from the **category**
channel (`color`), never from the aggregated `theta`: on one real question `theta` names a column of
842 values, and a receipt read off the measure is a receipt about the golden files. Then:

| reading | dev | test |
|---|---|---|
| gold arcs | 165 | 205 |
| wider than twelve slices | 45 (widest 842) | 57 (widest 4,989) |
| — a pie through a narrower column | 29 | 36 |
| — `bar` | 12 | 15 |
| — `boxplot` / `heatmap` | 4 / 0 | 4 / 2 |
| a cap of 18 over the split | +6 / −0 (p=3.1e-2) | +12 / −0 (p=4.9e-4) |

The middle row is the one a mark reading cannot state: 29 of the 45 capped dev questions are already
a pie, and the pie is of a *different, smaller* column than the corpus's. The mark matches; the chart
does not. That is why the grouping readings sit beside the mark reading rather than behind it.

The last row is the price of the constant: six dev questions and twelve test ones, every one
`bar`→`arc`, in exchange for a pie of up to eighteen slices. The cap stays, and the number it costs is
now printed beside it instead of being argued from a different population.

## The four fields, and the three ways a table can lie about one

`eval/benchmarks.ts` typed its rows as `'text2sql' | 'text2viz'`. That union is the set of fields the
coverage table can report, and for two rounds the two graph products — `ask_cypher`, `ask_sparql`,
both shipped behind MCP — had no row in it. The failure is worth naming precisely, because it is not
"a row was forgotten":

> **A field the type cannot name is a field the table cannot report as uncovered.**

The table's own checker asks "is every required row present" and "does every row resolve its number",
and both questions are unanswerable for a field that is not in the union: there is no required id to
miss and no row to fail. The gate was green throughout. `DOMAINS` is now a value, the union is
derived from it, and the print loop reads it, so adding a fifth field is one edit in a place the
compiler can point at.

Two further rules came out of writing those two rows, and both are about what a graph number is:

**An ablation is not a product number.** The graph arms are a factorial: `llm` turns the structural
rewrites off, `llm-repair` adds the arrow repair, `llm-trim` adds the projection trim, and the last
of those is what ships. Reporting `llm` at 16.67 as "the Cypher number" describes a system nobody
can install; reporting `llm-trim` at 20/20 without saying it is the shipped default hides that the
three arms differ by two deterministic rewrites and not by a prompt. A registry row carries the arm
that ships, and the ablation is named beside it.

**A rate and a pair answer different questions.** Two marginal intervals on twenty questions overlap
even when one arm is strictly better, because each is a statement about that arm against all possible
corpora. Two arms read the same twenty questions have a paired comparison instead — the flips are
counted question by question — and that is the test `--pair` runs, with `compareArms` and
`mcnemarExact` from `devkit` rather than a second implementation of either. The pooled p is printed
with the word *correlated*, because three reads of one corpus are three correlated observations and
not sixty independent ones.

**A board at 100% cannot rank.** Both graph corpora now read 20/20 on the shipped path
([83.9, 100] each, twenty questions). A saturated board does not say the system is done — it says the
board has stopped being able to distinguish anything, and every further rule change measured on it
is unfalsifiable. So the two registry rows are filed `instrumented` against the fields' own boards
(CypherBench, 2,348 test questions; Spider4SPARQL, 1,034) rather than `measured` against twenty
questions that everything passes, and the gap field says what loading those stores would cost.

## A relationship table belongs to the type, not to the pair

`CREATE REL TABLE` names one table, and the name is the relationship *type*. A store may declare
that type between several pairs of labels — `:WORKS_FOR` from a person and from an organisation,
`:bornIn` from an actor and from a director — and Cypher spells that as one statement with several
`FROM … TO …` clauses:

```cypher
CREATE REL TABLE bornIn(FROM Actor TO Country, FROM Director TO Country)
```

Three parts of the contract read this way and one did not. `GraphSchema.relationshipEnds` has always
been a list of `{type, from, to}`, because a type can have more than one; the prompt's DDL carried
one line per pair; the fixture loader emitted one `CREATE` per pair, so the second statement for one
type was refused by the engine then in use (Kùzu 0.11.3 — "Table bornIn already exists") and a legal
graph could not be loaded at all. That is fixed in `cypherSchema`, and the prompt now emits the same single statement, because a
prompt sentence that says two tables have one name is not true.

The companion rule: **relationship properties belong to the table, not to the pair.** Two edges of
one type that declare different property sets cannot be described in this grammar, and the loader
refuses them by name (`NL2C_E_INVALID_INPUT`) rather than writing the first set and dropping the
second. A silent column loss is worse than a refusal, because the fixture still answers.

## A value belongs to a column, and an incomplete scan is not evidence

The two structural rewrites read the schema; this one reads the data, and the rule that keeps it
honest is about what a store can be said to have answered.

`ValueOwners` carries two things, and it needs both:

```ts
interface ValueOwners {
  readonly at: ReadonlyMap<string, readonly ValueOwner[]>;  // value -> where it was found
  readonly capped: ReadonlySet<string>;                      // label.column pairs read in part
}
```

A map alone cannot tell a complete scan from a truncated one, and a rewrite resting on it would
infer "the store holds this value in exactly one place" from a column it never finished reading.
`capped` is therefore a refusal at the index level rather than a check where a constraint happens to
point: the second owner would be in the column nobody read, which no constraint mentions.

Three conditions, all required, before a constant moves — the column the statement named was read
whole, exactly one other column holds the value, and the rest of the statement still binds under the
new label (its columns and its relationships). Each one closes a distinct way to be wrong:

| condition | the failure it prevents |
|---|---|
| every column read whole | a unique owner inferred from a partial scan |
| exactly one other column | a name that is both an `Actor` and a `Director` resolved by list order |
| the statement still binds | an empty answer traded for a binder error |

The third is what separates a repair from a guess with good intentions: an edit that makes the
statement fail is worse for the reader than one that leaves it empty, because an empty answer is
still an answer.

**Presence is the switch.** `GraphLlmOptions.valueOwners` is optional and its presence enables the
rewrite; there is no separate boolean. A flag plus an index is two ways to configure one thing, and
every way they can disagree is silent — an index passed with the rewrite off, or a flag on with no
index, both report "nothing to relink", which reads exactly like a measured negative.

## Current status and gap

Measured in this repository: eleven packages; graph query shipped as subpaths of
`spec`, `node`, `ai`, `mcp` and `devkit`; the presentation adapter shipped as the
`openui` leaf and the `otel` observability adapter. Eleven of eleven packages pass the four-dimension coverage gate at
≥95%, the bundle budget gate, the layering gate, the export-drift gate and the
credential scan (`pnpm gate:all`).

What is still *not* here, and is therefore a gap rather than a claim: a local
explorer, an A06/A07 harness, and any conformance run against the W3C SPARQL 1.1
suite, the openCypher TCK, QALD or CypherBench. The engines are embedded
references over a fixture — measured, reproducible, and a controlled subset of
the dialects. A leaderboard number for Text2Cypher or Text2Sparql would need a
delegated backend that passes those suites, which is a separate, priced
decision. See the internal design and progress documents for the staged plan and
the gap analysis.
